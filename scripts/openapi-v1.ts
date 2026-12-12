/**
 * The public API v1's OpenAPI 3.1 document (sub-phase 5.2a; owner decision
 * 644; ADR 0020): built from `V1_ROUTES` and the response components with
 * Zod 4's `z.toJSONSchema`, written to `public/api/v1/openapi.json`, served at
 * `/api/v1/openapi.json` with no key.
 *
 *   npm run openapi:v1            # write the document
 *   npm run openapi:v1 -- --check # exit 1 when the committed file differs
 *
 * One builder for the CLI and the test (`tests/unit/api-v1/openapi.test.ts`),
 * so the two never drift. Determinism: no timestamp, no environment, no
 * random id; components sorted by name, paths in the table's order, keys in
 * a fixed order; `info.version` is `1` and the error contract's date
 * (`X-API-Version`) is written into `info.description`. Two runs without a
 * code change give the same bytes.
 *
 * Rewritten from inflect-compliance's `scripts/openapi-build.ts` and
 * `scripts/generate-openapi.ts` (PROVENANCE.md): the determinism contract and
 * the single builder kept; the registry walk replaced by `V1_ROUTES` and
 * `z.toJSONSchema` (no `@asteasolutions/zod-to-openapi`).
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

import { API_VERSION, API_VERSION_HEADER } from '@/lib/api-version';
import { V1_ROUTES, type V1Route } from '@/lib/api/v1/routes';
import { ErrorResponse, v1Schemas } from '@/lib/api/v1/schemas';
import { API_KEY_SCOPES } from '@/lib/api-keys/scopes';

export const OPENAPI_V1_PATH = 'public/api/v1/openapi.json';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const REF = (id: string) => `#/components/schemas/${id}`;

/** The component id a registered schema carries, if any. */
function idOf(schema: z.ZodType): string | undefined {
    return v1Schemas.get(schema)?.id;
}

/** Drop the keys `z.toJSONSchema` adds that an OpenAPI component does not take. */
function clean(node: Json): Json {
    if (Array.isArray(node)) return node.map(clean);
    if (node && typeof node === 'object') {
        const out: { [k: string]: Json } = {};
        for (const [k, v] of Object.entries(node)) {
            if (k === '$schema' || k === '$id') continue;
            out[k] = clean(v);
        }
        return out;
    }
    return node;
}

function components(): Record<string, Json> {
    const built = z.toJSONSchema(v1Schemas, { target: 'draft-2020-12', io: 'output', uri: REF, unrepresentable: 'any' }) as { schemas: Record<string, Json> };
    const out: Record<string, Json> = {};
    for (const id of Object.keys(built.schemas).sort()) out[id] = clean(built.schemas[id]!);
    return out;
}

function schemaOrRef(schema: z.ZodType): Json {
    const id = idOf(schema);
    if (id) return { $ref: REF(id) };
    return clean(z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Json);
}

function pathParams(path: string, route: V1Route): Json[] {
    return [...path.matchAll(/\{([^}]+)\}/g)].map((m) => ({
        name: m[1]!,
        in: 'path',
        required: true,
        schema: { type: 'string' },
        ...(route.idOrKey && m[1] === 'workItemId' ? { description: 'A work item\'s id, or its key such as ISL-12 (an old key is followed).' } : {}),
    }));
}

function queryParams(route: V1Route): Json[] {
    if (!route.query) return [];
    const shape = route.query.shape as Record<string, z.ZodType>;
    const params: Json[] = Object.keys(shape).map((name) => {
        const json = clean(z.toJSONSchema(shape[name]!, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Json);
        return { name, in: 'query', required: false, schema: json };
    });
    if (route.path === '/work-items') {
        params.push({
            name: 'cf.{fieldId}',
            in: 'query',
            required: false,
            description: 'A custom-field condition, `<op>[:<operand>]`, one parameter a field; parsed against the field\'s type.',
            schema: { type: 'string' },
        });
    }
    return params;
}

const ERROR_RESPONSES: Record<string, string> = {
    '400': 'The request is not valid.',
    '401': 'The API key is missing, not valid, expired or revoked.',
    '403': 'The key lacks the scope, or its person lacks the permission.',
    '404': 'Not found, or not visible to the key.',
    '429': 'Too many requests; `Retry-After` says when to try again.',
};

function operation(route: V1Route): Json {
    const responses: { [k: string]: Json } = {
        '200': { description: 'OK', content: { 'application/json': { schema: schemaOrRef(route.response) } } },
    };
    for (const [code, description] of Object.entries(ERROR_RESPONSES)) {
        if (code === '404' && !route.path.includes('{')) continue;
        responses[code] = { description, content: { 'application/json': { schema: { $ref: REF(idOf(ErrorResponse)!) } } } };
    }
    return {
        operationId: route.operationId,
        summary: route.summary,
        tags: [route.tag],
        ...(route.scope === 'any'
            ? { description: 'Any live API key.' }
            : { description: `Scope: \`${route.scope}\`.` }),
        security: [{ apiKey: [] }],
        'x-islestone-scope': route.scope,
        parameters: [...pathParams(route.path, route), ...queryParams(route)],
        responses,
    };
}

/** The document, as an object. */
export function buildOpenApiV1(): Json {
    const paths: { [k: string]: { [method: string]: Json } } = {};
    for (const route of V1_ROUTES) {
        paths[route.path] ??= {};
        paths[route.path]![route.method.toLowerCase()] = operation(route);
    }
    return {
        openapi: '3.1.0',
        info: {
            title: 'Islestone API',
            version: '1',
            description: [
                'The public API, version 1. Reached only with an API key (`Authorization: Bearer islk_…`); the workspace is the key\'s.',
                `Every response carries \`${API_VERSION_HEADER}: ${API_VERSION}\`, the date of the error contract.`,
                'v1 changes only additively. See docs/api.md.',
            ].join(' '),
        },
        servers: [{ url: '/api/v1' }],
        security: [{ apiKey: [] }],
        tags: [{ name: 'Workspace' }, { name: 'Projects' }, { name: 'Teams' }, { name: 'Work items' }],
        paths,
        components: {
            securitySchemes: {
                apiKey: {
                    type: 'http',
                    scheme: 'bearer',
                    description: `An API key made in Settings → API keys. Scopes: ${API_KEY_SCOPES.map((s) => `\`${s}\``).join(', ')}.`,
                },
            },
            schemas: components(),
        },
    };
}

/** The document as the committed file's bytes. */
export function renderOpenApiV1(): string {
    return `${JSON.stringify(buildOpenApiV1(), null, 2)}\n`;
}

function main(): void {
    const file = resolve(process.cwd(), OPENAPI_V1_PATH);
    const fresh = renderOpenApiV1();
    if (process.argv.includes('--check')) {
        let committed = '';
        try {
            committed = readFileSync(file, 'utf8');
        } catch {
            // missing: differs
        }
        if (committed !== fresh) {
            process.stderr.write(`${OPENAPI_V1_PATH} differs from a fresh build. Run npm run openapi:v1 and commit it.\n`);
            process.exit(1);
        }
        process.stdout.write(`${OPENAPI_V1_PATH} matches a fresh build.\n`);
        return;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, fresh);
    process.stdout.write(`wrote ${OPENAPI_V1_PATH}\n`);
}

if (process.argv[1] && /openapi-v1\.ts$/.test(process.argv[1])) main();
