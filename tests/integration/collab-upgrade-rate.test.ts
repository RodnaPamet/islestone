/**
 * The collaboration server's per-address upgrade limit, end to end (Hardening
 * H4, "websocket connection and message rate limits"; issue #200; owner
 * decision 362: 30 upgrades a minute per address; docs/collaboration.md,
 * "Caps and rate limits").
 *
 * `tests/unit/collab/limits.test.ts` holds the window's value and its counter;
 * every other suite lifts the limit (`upgradesPerIpPerMinute: null`), because
 * their clients share one address. Here a real server keeps it, in a suite of
 * its own, and the suite drives the upgrade path itself:
 *
 *   - a connection made before the limit (authenticated, editing a page);
 *   - upgrades from the same address up to the limit open; the next is
 *     refused before the socket opens, 429, and counted on `collab.refusals`
 *     with the reason `upgrade_rate`;
 *   - the connection made before is untouched and still edits;
 *   - another address (Caddy's `X-Forwarded-For`, which the server reads)
 *     keeps its own budget;
 *   - the window ends after a minute and the address may upgrade again.
 */
const refusals: string[] = [];
jest.mock('@/lib/observability/metrics', () => {
    const actual = jest.requireActual('@/lib/observability/metrics');
    return {
        ...actual,
        recordCollabRefusal: (reason: string) => {
            refusals.push(reason);
            actual.recordCollabRefusal(reason);
        },
    };
});

import type { PrismaClient } from '@prisma/client';
import WS from 'ws';

import type { RequestContext } from '@/app-layer/types';
import { createPage } from '@/app-layer/usecases/page';
import { mintCollaborationToken } from '@/app-layer/usecases/page-collaboration';
import { createCollabServer, type CollabServer } from '@/collab/server';
import { COLLAB_LIMITS } from '@/collab/limits';
import { pageDocumentName } from '@/lib/collab/token';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { connectClient, typeParagraph, waitFor, type CollabClient } from '../helpers/collab-client';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `cur${Date.now().toString(36)}`;
const ORIGIN = 'http://app.upgrade-rate.test';

describeFn('the per-address upgrade limit (H4, issue #200)', () => {
    let prisma: PrismaClient;
    let collab: CollabServer;
    let url = '';
    let ctx: RequestContext;
    let session = { userSessionId: '', sessionVersion: 0 };
    /** The server's clock: real time plus what the test moves it by. */
    let offset = 0;
    const clients: CollabClient[] = [];

    /** One upgrade from `address` (as Caddy names it): the status it was answered, or `open`. */
    const upgrade = (address?: string) =>
        new Promise<string>((resolve) => {
            const ws = new WS(url, { headers: { origin: ORIGIN, ...(address ? { 'x-forwarded-for': address } : {}) } });
            ws.on('open', () => {
                ws.terminate();
                resolve('open');
            });
            ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
            ws.on('error', () => resolve('error'));
        });

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        const tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        const u = await prisma.user.create({ data: { email: `max-${TAG}@example.test`, name: 'max' } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role: 'MEMBER' } });
        const sessionId = `max${TAG}session`.replace(/[^A-Za-z0-9]/g, '');
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId, expiresAt: new Date(Date.now() + 3_600_000) } });
        ctx = makeRequestContext('MEMBER', { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-max` });
        session = { userSessionId: sessionId, sessionVersion: 0 };
        // The limit is the server's default, as production runs it; nothing here lifts it.
        collab = createCollabServer({ allowedOrigin: ORIGIN, port: 0, debounceMs: 50, maxDebounceMs: 300, sweepMs: 100, now: () => Date.now() + offset });
        await collab.server.listen();
        url = `ws://127.0.0.1:${collab.server.address.port}`;
    });

    afterAll(async () => {
        for (const c of clients.splice(0)) c.destroy();
        await collab.stop();
        await resetDatabase(prisma);
    });

    it('refuses the upgrade past 30 a minute from one address with 429, counted, and leaves an open connection editing', async () => {
        expect(COLLAB_LIMITS.upgradesPerIpPerMinute).toBe(30);
        const page = await createPage(ctx, { projectId: null, title: 'Before the limit' });
        const editor = connectClient({
            url,
            documentName: pageDocumentName(ctx.tenantId, page.id),
            token: async () => (await mintCollaborationToken(ctx, page.id, session)).token,
            origin: ORIGIN,
        });
        clients.push(editor);
        await waitFor(() => editor.provider.isSynced, 'the editor synced');

        // The editor's own upgrade was the first of the minute: 29 more open.
        const answers: string[] = [];
        for (let i = 0; i < COLLAB_LIMITS.upgradesPerIpPerMinute - 1; i += 1) answers.push(await upgrade());
        expect(answers.every((a) => a === 'open')).toBe(true);
        expect(refusals).not.toContain('upgrade_rate');

        expect(await upgrade()).toBe('429');
        expect(refusals.filter((r) => r === 'upgrade_rate')).toHaveLength(1);
        expect(await upgrade()).toBe('429');
        expect(refusals.filter((r) => r === 'upgrade_rate')).toHaveLength(2);

        // The connection made before the limit is untouched, and its edits are stored.
        expect(editor.closed()).toBeNull();
        typeParagraph(editor, 'still editing past the limit');
        await waitFor(
            async () =>
                ((await runInTenantContext(ctx, async (db) => (await db.pageContent.findFirst({ where: { pageId: page.id } }))?.plainText)) ?? '').includes(
                    'still editing past the limit',
                ),
            'the edit stored',
        );
        expect(editor.closed()).toBeNull();

        // Another address keeps its own budget.
        expect(await upgrade('203.0.113.7')).toBe('open');
        expect(await upgrade()).toBe('429');
    });

    it('opens again once the minute has passed', async () => {
        expect(await upgrade()).toBe('429');
        offset = 60_000;
        expect(await upgrade()).toBe('open');
    });
});
