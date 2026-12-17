/**
 * The imports' switch (sub-phase 5.5a; docs/imports.md, "The switch"; the
 * map's rule 1): `IMPORTS` `1` opens, `0` closes, unset is closed in
 * production and open elsewhere; closed, an import route answers 404 before
 * its handler (and so before its permission check) runs.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { NextRequest } from 'next/server';

import { whenImportsOpen, whenImportSourcesOpen } from '@/lib/import/http';
import { isImportOpen, isJiraImportOpen } from '@/lib/import/switch';

import { gitFiles } from '../../helpers/git-files';

function withEnv(vars: Record<string, string | undefined>, run: () => void | Promise<void>) {
    const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    const restore = () => {
        for (const [k, v] of Object.entries(before)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    };
    const out = run();
    return out instanceof Promise ? out.finally(restore) : restore();
}

describe('the imports switch', () => {
    it('opens with 1, closes with 0, and unset follows the environment', () => {
        withEnv({ IMPORTS: '1', NODE_ENV: 'production' }, () => expect(isImportOpen()).toBe(true));
        withEnv({ IMPORTS: '0', NODE_ENV: 'development' }, () => expect(isImportOpen()).toBe(false));
        withEnv({ IMPORTS: undefined, NODE_ENV: 'production' }, () => expect(isImportOpen()).toBe(false));
        withEnv({ IMPORTS: undefined, NODE_ENV: 'test' }, () => expect(isImportOpen()).toBe(true));
    });

    it('answers 404 before the handler while closed, and calls it while open', async () => {
        const handler = jest.fn(async () => new Response('ok'));
        const route = whenImportsOpen(handler);
        const req = {} as NextRequest;
        await withEnv({ IMPORTS: '0' }, async () => {
            const res = await route(req);
            expect(res.status).toBe(404);
            expect(handler).not.toHaveBeenCalled();
        });
        await withEnv({ IMPORTS: '1' }, async () => {
            expect((await route(req)).status).toBe(200);
            expect(handler).toHaveBeenCalledTimes(1);
        });
    });

    it('wraps every handler of every import route', () => {
        const ROOT = path.resolve(__dirname, '../../..');
        const routes = gitFiles(ROOT).filter((f) => f.startsWith('src/app/api/t/[tenantSlug]/imports/') && f.endsWith('/route.ts'));
        expect(routes.length).toBeGreaterThanOrEqual(13);
        for (const file of routes) {
            const code = fs.readFileSync(path.join(ROOT, file), 'utf8');
            const handlers = code.match(/withApiErrorHandling\(/g)?.length ?? 0;
            // A handler that reaches a Jira source (5.5b) takes Jira's stricter switch, which is closed whenever `IMPORTS` is.
            const wrapped = code.match(/withApiErrorHandling\(\s*(?:whenImportsOpen|whenImportSourcesOpen)\(\s*requirePermission/g)?.length ?? 0;
            expect({ file, handlers: handlers > 0, wrapped }).toEqual({ file, handlers: true, wrapped: handlers });
        }
    });
});

describe("Jira's switch (5.5b)", () => {
    it('opens with 1, closes with 0, unset follows the environment, and is closed whenever imports are', () => {
        withEnv({ IMPORTS: '1', IMPORT_JIRA: '1', NODE_ENV: 'production' }, () => expect(isJiraImportOpen()).toBe(true));
        withEnv({ IMPORTS: '1', IMPORT_JIRA: undefined, NODE_ENV: 'production' }, () => expect(isJiraImportOpen()).toBe(false));
        withEnv({ IMPORTS: '1', IMPORT_JIRA: '0', NODE_ENV: 'test' }, () => expect(isJiraImportOpen()).toBe(false));
        withEnv({ IMPORTS: undefined, IMPORT_JIRA: undefined, NODE_ENV: 'test' }, () => expect(isJiraImportOpen()).toBe(true));
        withEnv({ IMPORTS: '0', IMPORT_JIRA: '1', NODE_ENV: 'test' }, () => expect(isJiraImportOpen()).toBe(false));
    });

    it('a source route answers 404 before its handler while either switch is closed', async () => {
        const handler = jest.fn(async () => new Response('ok'));
        const route = whenImportSourcesOpen(handler);
        const req = {} as NextRequest;
        for (const vars of [{ IMPORTS: '0', IMPORT_JIRA: '1' }, { IMPORTS: '1', IMPORT_JIRA: '0' }]) {
            await withEnv(vars, async () => expect((await route(req)).status).toBe(404));
        }
        expect(handler).not.toHaveBeenCalled();
        await withEnv({ IMPORTS: '1', IMPORT_JIRA: '1' }, async () => expect((await route(req)).status).toBe(200));
    });

    it('wraps every handler of every source route in it', () => {
        const ROOT = path.resolve(__dirname, '../../..');
        const routes = gitFiles(ROOT).filter((f) => f.startsWith('src/app/api/t/[tenantSlug]/import-sources/') && f.endsWith('/route.ts'));
        expect(routes.length).toBeGreaterThanOrEqual(3);
        for (const file of routes) {
            const code = fs.readFileSync(path.join(ROOT, file), 'utf8');
            const handlers = code.match(/withApiErrorHandling\(/g)?.length ?? 0;
            const wrapped = code.match(/withApiErrorHandling\(\s*whenImportSourcesOpen\(\s*requirePermission/g)?.length ?? 0;
            expect({ file, handlers: handlers > 0, wrapped }).toEqual({ file, handlers: true, wrapped: handlers });
        }
    });
});
