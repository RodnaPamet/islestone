/**
 * The collaboration server's caps and rates, end to end (Hardening H4,
 * "Document and canvas size caps; websocket connection and message rate
 * limits per tenant"; owner decisions 362 and 438; docs/collaboration.md,
 * "Caps and rate limits"; docs/porting/maps/H4.md, line 2).
 *
 * `tests/unit/collab/limits.test.ts` holds the values and the counters;
 * `collaboration.test.ts` an oversized frame; `presence.test.ts` the person
 * cap through presence rooms and the awareness rate; `canvas-collab.test.ts`
 * a canvas past its shapes cap. Here, against a real server and Postgres,
 * each other cap is driven through its server path:
 *
 *   - a message flood past 120 a burst closes the connection `rate-limited`
 *     (`message_rate`), and a byte flood past the minute's budget does too
 *     (`byte_rate`); a colleague on the same page is untouched;
 *   - an awareness state past 2 KB is dropped, never shown, and the
 *     connection stays;
 *   - a page whose state passes the cap is not stored and its editors are
 *     closed `page-too-large`; a stored state past the cap is not loaded;
 *   - the connection caps count PAGE connections per person and per
 *     workspace (presence rooms are `presence.test.ts`'s), another workspace
 *     is never capped by this one's, and a closed connection frees its place.
 *
 * The byte, state and connection caps are lowered for the run by writing the
 * server's own `COLLAB_LIMITS` object (restored after each test), so the
 * paths run at sizes a test can reach; the values themselves are pinned by the
 * unit suite. Every client shares one address, so the upgrade limit is lifted
 * here (`collab-upgrade-rate.test.ts` holds it).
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

import type { RequestContext } from '@/app-layer/types';
import { createPage } from '@/app-layer/usecases/page';
import { mintCollaborationToken } from '@/app-layer/usecases/page-collaboration';
import { COLLAB_LIMITS } from '@/collab/limits';
import { createCollabServer, type CollabServer } from '@/collab/server';
import { pageDocumentName } from '@/lib/collab/token';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { connectClient, paragraphs, typeParagraph, waitFor, type CollabClient } from '../helpers/collab-client';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `cap${Date.now().toString(36)}`;
const ORIGIN = 'http://app.caps.test';

type Limits = { -readonly [K in keyof typeof COLLAB_LIMITS]: number };
const LIMITS = COLLAB_LIMITS as unknown as Limits;
const ORIGINAL: Limits = { ...LIMITS };

interface Person {
    ctx: RequestContext;
    session: { userSessionId: string; sessionVersion: number };
}

describeFn('the collaboration caps and rates, end to end (H4)', () => {
    let prisma: PrismaClient;
    let collab: CollabServer;
    let url = '';
    let tenantId = '';
    let otherTenantId = '';
    let olive: Person;
    let otto: Person;
    const clients: CollabClient[] = [];
    let seq = 0;

    async function person(tid: string, role: 'OWNER' | 'MEMBER', name = `p${(seq += 1)}`): Promise<Person> {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId: tid, userId: u.id, role } });
        const sessionId = `${name}${TAG}session`.replace(/[^A-Za-z0-9]/g, '');
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId: tid, expiresAt: new Date(Date.now() + 3_600_000) } });
        return {
            ctx: makeRequestContext(role, { tenantId: tid, userId: u.id, tenantSlug: tid === tenantId ? TAG : `${TAG}b`, requestId: `${TAG}-${name}` }),
            session: { userSessionId: sessionId, sessionVersion: 0 },
        };
    }

    function open(p: Person, pageId: string): CollabClient {
        const client = connectClient({
            url,
            documentName: pageDocumentName(p.ctx.tenantId, pageId),
            token: async () => (await mintCollaborationToken(p.ctx, pageId, p.session)).token,
            origin: ORIGIN,
        });
        clients.push(client);
        return client;
    }

    const page = async (p: Person, title: string) => (await createPage(p.ctx, { projectId: null, title })).id;
    const stored = (pageId: string) =>
        runInTenantContext(olive.ctx, async (db) => (await db.pageContent.findFirst({ where: { pageId }, select: { plainText: true, stateBytes: true } })) ?? null);
    const count = (reason: string) => refusals.filter((r) => r === reason).length;
    const unloaded = (pageId: string) => waitFor(() => !collab.hocuspocus.documents.has(pageDocumentName(tenantId, pageId)), 'the unload');

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        otherTenantId = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        olive = await person(tenantId, 'OWNER', 'olive');
        otto = await person(otherTenantId, 'OWNER', 'otto');
        collab = createCollabServer({ allowedOrigin: ORIGIN, port: 0, debounceMs: 50, maxDebounceMs: 300, sweepMs: 100, upgradesPerIpPerMinute: null });
        await collab.server.listen();
        url = `ws://127.0.0.1:${collab.server.address.port}`;
    });

    afterEach(() => {
        for (const c of clients.splice(0)) c.destroy();
        Object.assign(LIMITS, ORIGINAL);
    });

    afterAll(async () => {
        Object.assign(LIMITS, ORIGINAL);
        await collab.stop();
        await resetDatabase(prisma);
    });

    describe('message rates, per connection', () => {
        it('a flood past 120 messages closes the connection rate-limited; a colleague on the page is untouched', async () => {
            const p = await person(tenantId, 'MEMBER');
            const q = await person(tenantId, 'MEMBER');
            const id = await page(p, 'Flooded');
            const [a, b] = [open(p, id), open(q, id)];
            await waitFor(() => a.provider.isSynced && b.provider.isSynced, 'synced');
            const before = count('message_rate');
            // One update a paragraph, sent at once: 200 messages in a burst.
            for (let i = 0; i < 200; i += 1) typeParagraph(a, `line ${i}`);
            await waitFor(() => a.closed()?.reason === 'rate-limited', 'the flood closed');
            expect(count('message_rate')).toBeGreaterThan(before);
            expect(b.closed()).toBeNull();
            typeParagraph(b, 'the colleague writes on');
            await waitFor(async () => ((await stored(id))?.plainText ?? '').includes('the colleague writes on'), "the colleague's edit stored");
        });

        it("a byte flood past the minute's budget closes the connection rate-limited", async () => {
            LIMITS.updateBytesPerMinute = 64 * 1024;
            const p = await person(tenantId, 'MEMBER');
            const id = await page(p, 'Byte flood');
            const a = open(p, id);
            await waitFor(() => a.provider.isSynced, 'synced');
            const before = count('byte_rate');
            for (let i = 0; i < 5; i += 1) typeParagraph(a, `${i}`.repeat(20_000));
            await waitFor(() => a.closed()?.reason === 'rate-limited', 'the byte flood closed');
            expect(count('byte_rate')).toBeGreaterThan(before);
        });

        it('an awareness state past 2 KB is dropped and never shown; the connection stays', async () => {
            const p = await person(tenantId, 'MEMBER');
            const q = await person(tenantId, 'MEMBER');
            const id = await page(p, 'Awareness size');
            const [a, b] = [open(p, id), open(q, id)];
            await waitFor(() => a.provider.isSynced && b.provider.isSynced, 'synced');
            const before = count('awareness_state');
            a.provider.awareness!.setLocalStateField('cursor', { pad: 'x'.repeat(COLLAB_LIMITS.awarenessBytes) });
            await waitFor(() => count('awareness_state') > before, 'the state refused');
            await new Promise((r) => setTimeout(r, 300));
            const shown = [...b.provider.awareness!.getStates().values()];
            expect(JSON.stringify(shown)).not.toContain('x'.repeat(100));
            expect(a.closed()).toBeNull();
            // A state within the bound passes.
            a.provider.awareness!.setLocalStateField('cursor', { anchor: 1, head: 2 });
            await waitFor(() => [...b.provider.awareness!.getStates().values()].some((s) => s.cursor?.anchor === 1), 'the small state shown');
        });
    });

    describe("a page's state cap", () => {
        it('a page past the cap is not stored, its editors are closed page-too-large; a stored state past the cap is not loaded', async () => {
            LIMITS.stateBytes = 48 * 1024;
            const p = await person(tenantId, 'MEMBER');
            const q = await person(tenantId, 'MEMBER');
            const id = await page(p, 'Too large');
            const [a, b] = [open(p, id), open(q, id)];
            await waitFor(() => a.provider.isSynced && b.provider.isSynced, 'synced');
            typeParagraph(a, `kept ${'k'.repeat(20_000)}`);
            await waitFor(async () => ((await stored(id))?.plainText ?? '').startsWith('kept'), 'the first store');
            const before = count('state_too_large');
            for (let i = 0; i < 4; i += 1) typeParagraph(a, `past ${'p'.repeat(10_000)}`);
            await waitFor(() => a.closed()?.reason === 'page-too-large' && b.closed()?.reason === 'page-too-large', 'both editors closed');
            expect(count('state_too_large')).toBeGreaterThan(before);
            const row = await stored(id);
            expect(row?.plainText ?? '').not.toContain('past ');
            expect(row?.stateBytes ?? 0).toBeLessThanOrEqual(LIMITS.stateBytes);

            // The stored page (about 20 KB) under a cap below it: refused on load, never synced.
            for (const c of clients.splice(0)) c.destroy();
            await unloaded(id);
            LIMITS.stateBytes = 8 * 1024;
            const loads = count('state_too_large');
            const c = open(q, id);
            await waitFor(() => count('state_too_large') > loads, 'the load refused');
            await new Promise((r) => setTimeout(r, 300));
            expect(c.provider.isSynced).toBe(false);
            expect(paragraphs(c)).toEqual([]);
        });
    });

    describe('connection caps, per person and per workspace', () => {
        it("refuses a person's page past their cap and a workspace's past its own; another workspace is not capped; a close frees a place", async () => {
            LIMITS.connectionsPerPerson = 2;
            LIMITS.connectionsPerWorkspace = 3;
            const p = await person(tenantId, 'MEMBER');
            const q = await person(tenantId, 'MEMBER');
            const r = await person(tenantId, 'MEMBER');
            const ids = [await page(p, 'Cap 1'), await page(p, 'Cap 2'), await page(p, 'Cap 3')];
            const [p1, p2] = [open(p, ids[0]!), open(p, ids[1]!)];
            await waitFor(() => p1.provider.isSynced && p2.provider.isSynced, "the person's two pages");
            const personBefore = count('person_connections');
            const p3 = open(p, ids[2]!);
            await waitFor(() => p3.failed() !== null, "the person's third refused");
            expect(count('person_connections')).toBeGreaterThan(personBefore);

            const q1 = open(q, ids[2]!);
            await waitFor(() => q1.provider.isSynced, "a colleague's page: the workspace's third");
            const workspaceBefore = count('workspace_connections');
            const r1 = open(r, ids[2]!);
            await waitFor(() => r1.failed() !== null, "the workspace's fourth refused");
            expect(count('workspace_connections')).toBeGreaterThan(workspaceBefore);

            // Another workspace's connections are counted on their own.
            const other = await page(otto, 'Elsewhere');
            const o1 = open(otto, other);
            await waitFor(() => o1.provider.isSynced, 'the other workspace connected');

            // A closed connection gives its place back.
            p1.destroy();
            await waitFor(() => collab.hocuspocus.getConnectionsCount() <= 3, 'the close counted');
            const r2 = open(r, ids[0]!);
            await waitFor(() => r2.provider.isSynced, 'the freed place taken');
            expect([p2.closed(), q1.closed(), o1.closed()]).toEqual([null, null, null]);
        });
    });

    it('holds the server to the stored values again (the run lowered them only for itself)', () => {
        expect({ ...LIMITS }).toEqual(ORIGINAL);
    });
});
