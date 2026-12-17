/**
 * The public API's shape (sub-phase 5.2a; owner decisions 642 and 644; the
 * map's rules 4 and 5; ADR 0020):
 *
 *   - every file under `src/app/api/v1/` is a `V1_ROUTES` row and every row
 *     has its file, exporting exactly the row's method through
 *     `withApiKey('<the row's scope>', …)`, the scope written literally;
 *   - no v1 file reads a session, a tenant slug or the internal gate;
 *   - the committed OpenAPI document is a fresh build, byte for byte, and a
 *     build is deterministic;
 *   - the document names no internal identifier (`tenantId`, `stateId`,
 *     `workspaceId`, a key's hash) and every operation names its scope.
 */
import fs from 'node:fs';
import path from 'node:path';

import { OPENAPI_V1_PATH, buildOpenApiV1, renderOpenApiV1 } from '../../../scripts/openapi-v1';
import { V1_ROUTES, isIdempotent, routeFileOf } from '@/lib/api/v1/routes';
import { API_KEY_SCOPES } from '@/lib/api-keys/scopes';

import { REPO_ROOT, gitFiles } from '../../helpers/git-files';
import { codeOf } from '../../helpers/source-blocks';

const V1_DIR = 'src/app/api/v1/';
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

describe('V1_ROUTES and the files under src/app/api/v1/', () => {
    const files = gitFiles(REPO_ROOT).filter((f) => f.startsWith(V1_DIR) && f.endsWith('/route.ts'));

    it('finds the population (an empty one would pass every check below)', () => {
        expect(files.length).toBe(26);
        expect(V1_ROUTES.length).toBe(33);
        expect(V1_ROUTES.filter((r) => r.method === 'GET').length).toBe(16);
    });

    it('every write row names its request (but DELETE and restore), and only writes name one', () => {
        for (const row of V1_ROUTES) {
            const takesBody = row.method === 'POST' || row.method === 'PUT' || row.method === 'PATCH';
            const bodiless = row.operationId === 'restoreWorkItem';
            expect({ op: row.operationId, request: Boolean(row.request) }).toEqual({ op: row.operationId, request: takesBody && !bodiless });
        }
    });

    it('only POST rows are idempotent, and every write row takes a write scope', () => {
        for (const row of V1_ROUTES) {
            expect({ op: row.operationId, idempotent: isIdempotent(row) }).toEqual({ op: row.operationId, idempotent: row.method === 'POST' });
            if (row.method !== 'GET') expect(['work_items:write', 'comments:write', 'work_items:delete']).toContain(row.scope);
        }
    });

    it('every row has its file, and every file is a row', () => {
        const rowFiles = [...new Set(V1_ROUTES.map((r) => routeFileOf(r.path)))].sort();
        expect(rowFiles).toEqual([...files].sort());
    });

    it('each file exports exactly its rows\' methods, each through withApiKey with the row\'s scope, literally', () => {
        for (const file of files) {
            const src = codeOf(read(file));
            const rows = V1_ROUTES.filter((r) => routeFileOf(r.path) === file);
            const exported = [...src.matchAll(/export\s+(?:const|async\s+function|function)\s+(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b/g)].map((m) => m[1]).sort();
            expect({ file, exported }).toEqual({ file, exported: rows.map((r) => r.method).sort() });
            for (const row of rows) {
                const m = new RegExp(`export const ${row.method} = withApiKey(?:<[^>]*>)?\\(\\s*'([^']+)'`).exec(src);
                expect({ file, method: row.method, scope: m?.[1] ?? null }).toEqual({ file, method: row.method, scope: row.scope });
            }
        }
    });

    it('a row names a scope of the closed list, or any', () => {
        for (const row of V1_ROUTES) expect([...API_KEY_SCOPES, 'any']).toContain(row.scope);
    });

    it('no v1 file reads a session, the internal context or the internal gate', () => {
        const banned = [/getTenantCtx\b/, /getSession\b/, /requirePermission\b/, /next-auth/, /tenantSlug/, /from '@\/lib\/prisma'/];
        const hits = files.flatMap((f) => banned.filter((re) => re.test(codeOf(read(f)))).map((re) => `${f}: ${re}`));
        expect(hits).toEqual([]);
    });

    it('operation ids are unique', () => {
        const ids = V1_ROUTES.map((r) => r.operationId);
        expect(new Set(ids).size).toBe(ids.length);
    });
});

describe('the OpenAPI document', () => {
    it('the committed file is a fresh build, byte for byte', () => {
        expect(read(OPENAPI_V1_PATH)).toBe(renderOpenApiV1());
    });

    it('two builds are the same bytes', () => {
        expect(renderOpenApiV1()).toBe(renderOpenApiV1());
    });

    it('is OpenAPI 3.1 with one operation per row, each naming its scope', () => {
        const doc = buildOpenApiV1() as { openapi: string; paths: Record<string, Record<string, { 'x-islestone-scope': string; operationId: string }>> };
        expect(doc.openapi).toBe('3.1.0');
        const ops = Object.entries(doc.paths).flatMap(([p, methods]) => Object.entries(methods).map(([m, op]) => ({ p, m, scope: op['x-islestone-scope'], id: op.operationId })));
        expect(ops.map((o) => o.id).sort()).toEqual(V1_ROUTES.map((r) => r.operationId).sort());
        for (const row of V1_ROUTES) {
            expect(doc.paths[row.path]?.[row.method.toLowerCase()]?.['x-islestone-scope']).toBe(row.scope);
        }
    });

    it('names no internal identifier', () => {
        const text = renderOpenApiV1();
        for (const banned of ['"tenantId"', '"stateId"', '"stateCategory"', '"workspaceId"', '"keyHash"', '"waitingOnUserId"', '"createdByUserId"']) {
            expect({ banned, found: text.includes(banned) }).toEqual({ banned, found: false });
        }
    });
});
