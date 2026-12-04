/**
 * deploy/docker-compose.prod.yml — the production stack's contract
 * (sub-phase 1.8, owner decisions 42 to 46, docs/HANDOFF.md).
 *
 * Parsed, not grepped: every assertion reads the YAML Compose executes (merge
 * keys resolved, tests/helpers/compose-file.ts). What it holds:
 *   - every required secret is a `${VAR:?…}` guard, matching src/env.ts's
 *     production refusals, and no credential is written into the file;
 *   - each service is told only the variables it needs, and every name the
 *     app's processes receive is a variable src/env.ts declares;
 *   - only `app` and `collab` join the shared network; nothing publishes a port;
 *   - every service states a memory limit and a CPU cap, the long-running
 *     ones within the 6 GB budget (decisions 357 and 450), with Node's heap below its limit;
 *   - ClamAV (4.4a, decision 450) runs pinned by digest on the internal
 *     network with concurrent reload off and the ceiling's limits, and the
 *     app and worker share the staging volume and reach clamd by name;
 *   - the healthchecks probe what they claim (readyz, the worker heartbeat,
 *     the collaboration server's private port);
 *   - migrations run once, as the superuser, before app and worker, and
 *     Watchtower is scoped to this project.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    environmentOf,
    inlineSecrets,
    interpolatedVariables,
    labelsOf,
    loadCompose,
    networksOf,
    type ComposeService,
} from '../../helpers/compose-file';

const REPO = path.resolve(__dirname, '../../..');
const FILE = path.join(REPO, 'deploy/docker-compose.prod.yml');
const TEXT = fs.readFileSync(FILE, 'utf8');
const compose = loadCompose(FILE);
const svc = (name: string): ComposeService => {
    const s = compose.services[name];
    if (!s) throw new Error(`no service ${name}`);
    return s;
};
const LONG_RUNNING = ['postgres', 'pgbouncer', 'redis', 'app', 'worker', 'collab', 'clamav', 'watchtower'];
/** The Node services that run the app's code (its env, its secrets). */
const NODE_SERVICES = ['app', 'worker', 'collab'];

/** Megabytes from a Compose memory string (`1536m`, `1g`). */
function megabytes(value: string | undefined): number {
    const m = /^(\d+)([mg])$/i.exec(value ?? '');
    if (!m) throw new Error(`unreadable mem_limit ${value}`);
    return Number(m[1]) * (m[2]?.toLowerCase() === 'g' ? 1024 : 1);
}

/** The server variables src/env.ts declares (its `runtimeEnv` keys). */
function declaredServerVariables(): Set<string> {
    const src = fs.readFileSync(path.join(REPO, 'src/env.ts'), 'utf8');
    const runtime = src.slice(src.indexOf('runtimeEnv: {'));
    return new Set([...runtime.matchAll(/^\s+([A-Za-z_][A-Za-z0-9_]*): process\.env\./gm)].map((m) => m[1] as string));
}

describe('the stack', () => {
    it('is the `islestone` project with exactly its nine services, each named islestone-<service>', () => {
        expect(compose.name).toBe('islestone');
        expect(Object.keys(compose.services).sort()).toEqual(
            ['app', 'clamav', 'collab', 'migrate', 'pgbouncer', 'postgres', 'redis', 'watchtower', 'worker'].sort(),
        );
        for (const [name, def] of Object.entries(compose.services)) {
            expect({ name, container: def.container_name }).toEqual({ name, container: `islestone-${name}` });
        }
    });

    it('pins every third-party image to a version, and runs its own from GHCR', () => {
        for (const name of ['postgres', 'pgbouncer', 'redis', 'watchtower']) {
            expect(svc(name).image).toMatch(/:[^:]*\d+\.\d+/);
            expect(svc(name).image).not.toMatch(/:latest$/);
        }
        // Islestone's Postgres image (2.7f, decision 146): a version tag, never
        // a moving one; tests/guards/postgres-image-pinning.test.ts holds the
        // tag to the Dockerfile and the digest rule.
        expect(svc('postgres').image).toMatch(/^ghcr\.io\/rodnapamet\/islestone-postgres:[0-9][^:@]*(@sha256:[0-9a-f]{64})?$/);
        // `:latest` unless ISLESTONE_IMAGE_TAG pins a build (the rollback lever).
        expect(svc('app').image).toBe('ghcr.io/rodnapamet/islestone:${ISLESTONE_IMAGE_TAG:-latest}');
        expect(svc('worker').image).toBe('ghcr.io/rodnapamet/islestone-worker:${ISLESTONE_IMAGE_TAG:-latest}');
        expect(svc('migrate').image).toBe(svc('worker').image);
        // The collaboration server runs from the worker image (decision 357): no third image.
        expect(svc('collab').image).toBe(svc('worker').image);
    });
});

describe('secrets', () => {
    it('writes no credential into the file', () => {
        expect(inlineSecrets(compose)).toEqual([]);
    });

    it('guards every production secret src/env.ts refuses to start without', () => {
        const vars = interpolatedVariables(TEXT);
        for (const name of [
            'POSTGRES_PASSWORD',
            'APP_DB_PASSWORD',
            'REDIS_PASSWORD',
            'AUTH_SECRET',
            'DATA_ENCRYPTION_KEY',
            'LOOKUP_HASH_KEY',
            'DERIVED_SUBKEY_KEY',
            'RATE_LIMIT_MODE',
        ]) {
            expect({ name, required: vars.get(name)?.required }).toEqual({ name, required: true });
        }
        // Optional means an EMPTY default, which src/env.ts reads as unset.
        expect(vars.get('UPSTASH_REDIS_REST_URL')?.required).toBe(false);
        expect(vars.get('UPSTASH_REDIS_REST_TOKEN')?.required).toBe(false);
    });

    it('gives the app, the worker and the collaboration server an authenticated REDIS_URL, the runtime role and every refused-without key', () => {
        for (const name of NODE_SERVICES) {
            const env = environmentOf(svc(name));
            expect(env.REDIS_URL).toMatch(/^redis:\/\/:\$\{REDIS_PASSWORD:\?[^}]+\}@islestone-redis:6379$/);
            expect(env.DATABASE_URL).toMatch(/^postgresql:\/\/islestone_app:\$\{APP_DB_PASSWORD:\?[^}]+\}@islestone-pgbouncer:5432\/islestone$/);
            for (const key of ['AUTH_SECRET', 'DATA_ENCRYPTION_KEY', 'RATE_LIMIT_MODE', 'LOOKUP_HASH_KEY', 'DERIVED_SUBKEY_KEY']) {
                expect(env[key]).toMatch(new RegExp(`^\\$\\{${key}:\\?`));
            }
            expect(env.NODE_ENV).toBe('production');
        }
    });

    it('never hands the superuser password to the app, the worker or PgBouncer', () => {
        for (const [name, def] of Object.entries(compose.services)) {
            const mentions = Object.values(environmentOf(def)).some((v) => v.includes('POSTGRES_PASSWORD'));
            expect({ name, mentions }).toEqual({ name, mentions: ['postgres', 'migrate'].includes(name) });
        }
        expect(environmentOf(svc('pgbouncer')).DB_USER).toBe('islestone_app');
    });

    it('never sets a test switch or turns validation or rate limits off', () => {
        const forbidden = ['AUTH_TEST_MODE', 'NEXT_TEST_MODE', 'E2E_TODAY', 'SKIP_ENV_VALIDATION', 'RATE_LIMIT_ENABLED', 'NEXT_PUBLIC_TEST_MODE'];
        for (const [name, def] of Object.entries(compose.services)) {
            const set = Object.keys(environmentOf(def)).filter((key) => forbidden.includes(key));
            expect({ name, set }).toEqual({ name, set: [] });
        }
        const example = fs.readFileSync(path.join(REPO, 'deploy/.env.prod.example'), 'utf8');
        for (const key of forbidden) expect(example).not.toMatch(new RegExp(`^${key}=`, 'm'));
    });

    it('reads no env_file: each service names its variables', () => {
        for (const [name, def] of Object.entries(compose.services)) {
            expect({ name, env_file: def.env_file }).toEqual({ name, env_file: undefined });
        }
    });

    it('tells the app, the worker and the collaboration server only variables src/env.ts declares', () => {
        const declared = declaredServerVariables();
        expect(declared.has('DATABASE_URL')).toBe(true);
        for (const name of NODE_SERVICES) {
            const unknown = Object.keys(environmentOf(svc(name))).filter(
                (key) => !declared.has(key) && !['NODE_OPTIONS', 'NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_COLLAB_URL'].includes(key),
            );
            expect({ name, unknown }).toEqual({ name, unknown: [] });
        }
    });

    it('lists exactly the interpolated names in deploy/.env.prod.example, plus the scripts\' own', () => {
        const example = fs.readFileSync(path.join(REPO, 'deploy/.env.prod.example'), 'utf8');
        const names = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]).sort();
        // Read by deploy/backup.sh from .env.prod, never by Compose.
        const scriptOnly = ['BACKUP_GCS_BUCKET'];
        expect(names).toEqual([...interpolatedVariables(TEXT).keys(), ...scriptOnly].sort());
        expect(TEXT).not.toContain('BACKUP_GCS_BUCKET');
    });

    it('states RATE_LIMIT_MODE=memory for production, with the reason (owner decision 50)', () => {
        const example = fs.readFileSync(path.join(REPO, 'deploy/.env.prod.example'), 'utf8');
        expect(example).toMatch(/^RATE_LIMIT_MODE=memory$/m);
        expect(example).toMatch(/single app\n# container/);
    });
});

describe('networks', () => {
    it('puts only app and collab on the shared Caddy network, and every service on islestone_internal', () => {
        for (const [name, def] of Object.entries(compose.services)) {
            const nets = networksOf(def).sort();
            expect({ name, nets }).toEqual({
                name,
                nets: name === 'app' || name === 'collab' ? ['agrent_internal', 'islestone_internal'] : ['islestone_internal'],
            });
        }
        expect(compose.networks?.agrent_internal).toEqual({ external: true });
        expect(compose.networks?.islestone_internal?.name).toBe('islestone_internal');
        // Not `internal: true`: the worker sends mail and Watchtower pulls images.
        expect(compose.networks?.islestone_internal?.internal).toBeUndefined();
    });

    it('publishes no port: Caddy reaches the app over the shared network', () => {
        for (const [name, def] of Object.entries(compose.services)) {
            expect({ name, ports: def.ports }).toEqual({ name, ports: undefined });
        }
    });
});

describe('resources', () => {
    it('gives every service a memory limit and a CPU cap', () => {
        for (const [name, def] of Object.entries(compose.services)) {
            expect({ name, mem: megabytes(def.mem_limit) > 0, cpus: Number(def.cpus) > 0 }).toEqual({ name, mem: true, cpus: true });
        }
    });

    it('keeps the long-running services within 6 GB of the shared VM (decisions 357 and 450)', () => {
        const total = LONG_RUNNING.reduce((sum, name) => sum + megabytes(svc(name).mem_limit), 0);
        expect(total).toBeLessThanOrEqual(6144);
        expect(megabytes(svc('clamav').mem_limit)).toBe(1536);
        expect(megabytes(svc('collab').mem_limit)).toBe(384);
    });

    it("states Node's heap ceiling below each Node service's limit", () => {
        for (const name of NODE_SERVICES) {
            const heap = Number(/--max-old-space-size=(\d+)/.exec(environmentOf(svc(name)).NODE_OPTIONS ?? '')?.[1]);
            const limit = megabytes(svc(name).mem_limit);
            expect(heap).toBeGreaterThan(0);
            expect(limit - heap).toBeGreaterThanOrEqual(128);
        }
    });
});

describe('health', () => {
    const test = (name: string) => {
        const t = svc(name).healthcheck?.test;
        return Array.isArray(t) ? t.join(' ') : (t ?? '');
    };

    it('probes the app through /api/readyz, the worker through its heartbeat, the stores natively', () => {
        expect(test('app')).toContain('http://127.0.0.1:3000/api/readyz');
        expect(test('worker')).toBe('CMD node dist/worker-healthcheck.mjs');
        expect(test('collab')).toContain('http://127.0.0.1:1235/healthz');
        expect(test('postgres')).toContain('pg_isready');
        expect(test('pgbouncer')).toContain('pg_isready');
        expect(test('redis')).toContain('redis-cli ping');
        expect(svc('migrate').healthcheck?.disable).toBe(true);
    });

    it('runs Redis with a password and noeviction, the password kept off its command line', () => {
        const command = ([] as string[]).concat(svc('redis').command ?? []).join(' ');
        expect(command).toMatch(/--maxmemory-policy noeviction/);
        expect(command).toMatch(/requirepass %s/);
        expect(command).not.toMatch(/--requirepass/);
        expect(environmentOf(svc('redis')).REDIS_PASSWORD).toMatch(/^\$\{REDIS_PASSWORD:\?/);
    });
});

describe('the collaboration server (4.1b)', () => {
    it('starts dist/collab.mjs after its migrations, and stores and closes within its grace period', () => {
        expect(svc('collab').command).toEqual(['/bin/sh', '-c', 'node scripts/wait-for-migrations.mjs && exec node dist/collab.mjs']);
        expect(svc('collab').stop_grace_period).toBe('20s');
        const env = environmentOf(svc('collab'));
        expect(env.COLLAB_PORT).toBe('1234');
        expect(env.COLLAB_INTERNAL_PORT).toBe('1235');
        // The app reaches the private port by the container's name (decision 361).
        expect(environmentOf(svc('app')).COLLAB_INTERNAL_URL).toBe('http://islestone-collab:1235');
        expect(environmentOf(svc('app')).NEXT_PUBLIC_COLLAB_URL).toBe('wss://islestone.cloud/collab');
    });
});

describe('files and the file check (4.4a)', () => {
    it('runs ClamAV pinned by index digest, internal only, with concurrent reload off and the per-file ceiling as its limits (decision 450)', () => {
        const clamav = svc('clamav');
        expect(clamav.image).toMatch(/^clamav\/clamav:1\.4\.\d+@sha256:[0-9a-f]{64}$/);
        expect(environmentOf(clamav)).toMatchObject({
            CLAMD_CONF_ConcurrentDatabaseReload: 'no',
            CLAMD_CONF_StreamMaxLength: '100M',
            CLAMD_CONF_MaxFileSize: '100M',
            CLAMD_CONF_MaxScanSize: '400M',
            CLAMD_CONF_AlertExceedsMax: 'yes',
            CLAMD_CONF_AlertEncrypted: 'yes',
        });
        expect(clamav.volumes).toEqual(['clamav-db:/var/lib/clamav']);
        const t = clamav.healthcheck?.test;
        expect(Array.isArray(t) ? t.join(' ') : t).toBe('CMD clamdcheck.sh');
        expect(clamav.healthcheck?.start_period).toBe('180s');
    });

    it('gives the app and the worker the staging volume, clamd by name and the store optional', () => {
        for (const name of ['app', 'worker']) {
            expect(svc(name).volumes).toContain('uploads:/var/lib/islestone/uploads');
            const env = environmentOf(svc(name));
            expect(env.FILE_UPLOAD_STAGING_PATH).toBe('/var/lib/islestone/uploads');
            expect(env.CLAMAV_HOST).toBe('islestone-clamav:3310');
            // No store until the operator names one; never a test scanner.
            expect(env.STORAGE_PROVIDER).toBe('${STORAGE_PROVIDER:-}');
            expect(env.FILE_CHECK_FAKE_SCANNER).toBeUndefined();
            expect(env.FILE_STORAGE_LOCAL_IN_PRODUCTION).toBeUndefined();
        }
        expect(environmentOf(svc('worker')).FILE_CHECK_CONCURRENCY).toBe('2');
        const vars = interpolatedVariables(TEXT);
        for (const name of ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) {
            expect({ name, required: vars.get(name)?.required }).toEqual({ name, required: false });
        }
        expect(compose.volumes).toHaveProperty('uploads');
        expect(compose.volumes).toHaveProperty('clamav-db');
    });
});

describe('migrations and rollout', () => {
    it('migrates once, as the superuser, directly, before app and worker start', () => {
        const migrate = svc('migrate');
        expect(migrate.command).toEqual(['node_modules/.bin/prisma', 'migrate', 'deploy']);
        expect(migrate.restart).toBe('no');
        expect(environmentOf(migrate).DIRECT_DATABASE_URL).toMatch(/^postgresql:\/\/islestone:\$\{POSTGRES_PASSWORD:\?[^}]+\}@islestone-postgres:5432\/islestone$/);
        for (const name of NODE_SERVICES) {
            const deps = svc(name).depends_on as Record<string, { condition?: string }>;
            expect(deps.migrate?.condition).toBe('service_completed_successfully');
            expect(deps.pgbouncer?.condition).toBe('service_healthy');
            expect(deps.redis?.condition).toBe('service_healthy');
        }
    });

    it('creates the runtime role on a fresh volume, after app_user', () => {
        const volumes = svc('postgres').volumes ?? [];
        expect(volumes).toContain('./init-roles.sh:/docker-entrypoint-initdb.d/01-init-roles.sh:ro');
        expect(volumes).toContain('./init-runtime-role.sh:/docker-entrypoint-initdb.d/02-runtime-role.sh:ro');
    });

    it('lets Watchtower roll app, worker, collab and migrate, scoped to islestone, and nothing stateful', () => {
        for (const name of ['app', 'worker', 'collab', 'migrate']) {
            expect(labelsOf(svc(name))).toMatchObject({
                'com.centurylinklabs.watchtower.enable': 'true',
                'com.centurylinklabs.watchtower.scope': 'islestone',
            });
        }
        for (const name of NODE_SERVICES) {
            expect(labelsOf(svc(name))['com.centurylinklabs.watchtower.depends-on']).toBe('islestone-migrate');
        }
        for (const name of ['postgres', 'pgbouncer', 'redis', 'clamav', 'watchtower']) {
            expect(labelsOf(svc(name))['com.centurylinklabs.watchtower.enable']).toBe('false');
        }
        expect(environmentOf(svc('watchtower'))).toMatchObject({
            WATCHTOWER_SCOPE: 'islestone',
            WATCHTOWER_LABEL_ENABLE: 'true',
            WATCHTOWER_INCLUDE_STOPPED: 'true',
            WATCHTOWER_REVIVE_STOPPED: 'true',
        });
    });

    it('keeps no registry credentials on the VM: the GHCR packages are public (owner decision 49)', () => {
        for (const [name, def] of Object.entries(compose.services)) {
            const creds = (def.volumes ?? []).filter((v) => /\.docker\/config\.json|config\.json:/.test(v));
            expect({ name, creds }).toEqual({ name, creds: [] });
        }
        expect(Object.keys(environmentOf(svc('watchtower'))).filter((k) => /REPO_(USER|PASS)|REGISTRY/.test(k))).toEqual([]);
    });

    it('runs the app, worker, collab and migrate without privileges they never use', () => {
        for (const name of ['app', 'worker', 'collab', 'migrate']) {
            const def = svc(name);
            expect(def.user).toBeUndefined(); // the image's non-root `node`
            expect(def.cap_drop).toEqual(['ALL']);
            expect(def.security_opt).toContain('no-new-privileges:true');
        }
    });
});
