/**
 * The collaboration server against a real Postgres (sub-phase 4.1b;
 * docs/collaboration.md; docs/porting/maps/4.1.md, "Collaboration (4.1b)"
 * and "H4 and 4.1"; ADR 0005 §6 and §8; ADR 0015 §9; owner decisions 357 to
 * 363). The server runs in this process on a free port; clients are
 * Hocuspocus's own provider over `ws`, sending an `Origin` as a browser does.
 *
 *   - tokens: minted only for a page the caller reads, `write` only with
 *     `pages.edit` in a writable tree; refused when expired, tampered,
 *     re-spelled, naming another page or workspace, or after the session was
 *     revoked; the upgrade refused from another origin;
 *   - two clients converge, and the store writes the state and its
 *     projections encrypted, stamps `contentUpdatedAt`, and writes one
 *     `PAGE_EDITED` per person per window, never the text;
 *   - a read-only connection's updates are never applied;
 *   - losing access closes or downgrades an open connection at once by
 *     notice (a deleted page, a removed member, a narrowed role, an archived
 *     project, a revoked session) and, with no notice, when the token lapses;
 *   - a forged update's `javascript:` link and unknown element never reach a
 *     projection; awareness names the person as the server read them;
 *   - an oversized message closes its connection; the connection caps;
 *   - the server-side write path: a signed apply replaces the content as the
 *     acting person, a live editor sees it and it survives the next store;
 *     an unsigned, stale or unauthorised one changes nothing.
 */
import type { PrismaClient } from '@prisma/client';
import WS from 'ws';
import * as Y from 'yjs';

import type { RequestContext } from '@/app-layer/types';
import { createPage, deletePage } from '@/app-layer/usecases/page';
import { mintCollaborationToken } from '@/app-layer/usecases/page-collaboration';
import { createProject, setProjectArchived } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createCollabServer, type CollabServer } from '@/collab/server';
import { createInternalServer } from '@/collab/internal-server';
import { signInternalRequest } from '@/lib/collab/internal';
import { issueCollabToken, pageDocumentName } from '@/lib/collab/token';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { connectClient, paragraphs, typeParagraph, waitFor, type CollabClient } from '../helpers/collab-client';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `col${Date.now().toString(36)}`;
const ORIGIN = 'http://app.collab.test';

describeFn('the collaboration server', () => {
    let prisma: PrismaClient;
    let collab: CollabServer;
    let internal: ReturnType<typeof createInternalServer>;
    let url = '';
    let internalUrl = '';
    let tenantId = '';
    let otherTenantId = '';
    const people: Record<string, { ctx: RequestContext; session: { userSessionId: string; sessionVersion: number } }> = {};
    const clients: CollabClient[] = [];
    let projectId = '';

    async function person(tid: string, role: 'OWNER' | 'MEMBER' | 'VIEWER', name: string) {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId: tid, userId: u.id, role } });
        const sessionId = `${name}${TAG}session`.replace(/[^A-Za-z0-9]/g, '');
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId: tid, expiresAt: new Date(Date.now() + 3_600_000) } });
        const ctx = makeRequestContext(role, { tenantId: tid, userId: u.id, tenantSlug: tid === tenantId ? TAG : `${TAG}b`, requestId: `${TAG}-${name}` });
        people[name] = { ctx, session: { userSessionId: sessionId, sessionVersion: 0 } };
        return people[name]!;
    }

    const mint = (name: string, pageId: string) => mintCollaborationToken(people[name]!.ctx, pageId, people[name]!.session);

    function connect(name: string, pageId: string, token?: string | (() => Promise<string>), origin = ORIGIN): CollabClient {
        const p = people[name]!;
        const client = connectClient({
            url,
            documentName: pageDocumentName(p.ctx.tenantId, pageId),
            token: token ?? (async () => (await mint(name, pageId)).token),
            origin,
        });
        clients.push(client);
        return client;
    }

    /** The content row through the app's decrypting client, in the workspace's context. */
    const content = (pageId: string) =>
        runInTenantContext(people.olive!.ctx, async (db) => {
            const row = await db.pageContent.findFirst({ where: { pageId } });
            if (!row) throw new Error('no content row');
            return row;
        });

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        otherTenantId = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        await person(tenantId, 'OWNER', 'olive');
        await person(tenantId, 'MEMBER', 'max');
        await person(tenantId, 'MEMBER', 'mia');
        await person(tenantId, 'VIEWER', 'vic');
        await person(otherTenantId, 'OWNER', 'otto');
        const teamId = (await createTeam(people.olive!.ctx, { name: 'Core' })).id;
        projectId = (await createProject(people.olive!.ctx, { teamId, name: 'Specs', keyPrefix: 'SPC' })).id;

        collab = createCollabServer({ allowedOrigin: ORIGIN, port: 0, debounceMs: 50, maxDebounceMs: 300, sweepMs: 100 });
        await collab.server.listen();
        url = `ws://127.0.0.1:${collab.server.address.port}`;
        internal = createInternalServer(collab);
        await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
        const addr = internal.address();
        internalUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    });

    afterEach(() => {
        for (const c of clients.splice(0)) c.destroy();
    });

    afterAll(async () => {
        await collab.stop();
        await new Promise<void>((r) => internal.close(() => r()));
        await resetDatabase(prisma);
    });

    describe('tokens and the upgrade', () => {
        it('mints write for an editor, read for a viewer and in an archived project, and 404 for a page the caller cannot read', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Token page' });
            expect((await mint('max', page.id)).access).toBe('write');
            expect((await mint('vic', page.id)).access).toBe('read');
            await expect(mint('otto', page.id)).rejects.toMatchObject({ status: 404 });
            await expect(mintCollaborationToken(people.max!.ctx, page.id, null)).rejects.toMatchObject({ status: 401 });
            const archived = await createPage(people.olive!.ctx, { projectId, title: 'In a project' });
            await setProjectArchived(people.olive!.ctx, projectId, true);
            try {
                expect((await mint('max', archived.id)).access).toBe('read');
            } finally {
                await setProjectArchived(people.olive!.ctx, projectId, false);
            }
        });

        it('refuses an upgrade from another origin before the socket opens', async () => {
            const answer = (origin: string) =>
                new Promise<string>((resolve) => {
                    const ws = new WS(url, { headers: { origin } });
                    ws.on('open', () => {
                        ws.terminate();
                        resolve('open');
                    });
                    ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
                    ws.on('error', () => resolve('error'));
                });
            expect(await answer('https://evil.test')).toBe('403');
            expect(await answer(ORIGIN)).toBe('open');
        });

        it('refuses an expired, tampered, re-spelled or misdirected token, and one whose session was revoked', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Refusals' });
            const other = await createPage(people.olive!.ctx, { projectId: null, title: 'Another page' });
            const base = { tenantId, pageId: page.id, userId: people.max!.ctx.userId, ...people.max!.session, access: 'write' as const };
            const expired = issueCollabToken(base, Date.now() - 61_000);
            const good = issueCollabToken(base);
            const tampered = good.slice(0, -2) + (good.endsWith('AA') ? 'Ag' : 'AA');
            const respelled = `${good}x`;
            const misdirected = issueCollabToken({ ...base, pageId: other.id });
            for (const token of [expired, tampered, respelled, misdirected]) {
                const c = connect('max', page.id, token);
                await waitFor(() => c.failed() !== null, 'the refusal');
            }
            // Another workspace's document named by a token for ours.
            const crossName = connectClient({ url, documentName: pageDocumentName(otherTenantId, page.id), token: good, origin: ORIGIN });
            clients.push(crossName);
            await waitFor(() => crossName.failed() !== null, 'the cross-workspace refusal');

            const revoked = await person(tenantId, 'MEMBER', 'rex');
            const token = (await mint('rex', page.id)).token;
            await prisma.userSession.update({ where: { sessionId: revoked.session.userSessionId }, data: { revokedAt: new Date() } });
            const c = connect('rex', page.id, token);
            await waitFor(() => c.failed() !== null, 'the revoked session');
        });
    });

    describe('editing, the store and the audit window', () => {
        it('two clients converge; the store encrypts the state and projections; one PAGE_EDITED per person', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Converge' });
            const a = connect('max', page.id);
            const b = connect('mia', page.id);
            await waitFor(() => a.provider.isSynced && b.provider.isSynced, 'both synced');
            typeParagraph(a, 'from max');
            typeParagraph(b, 'from mia');
            await waitFor(() => paragraphs(a).length === 2 && paragraphs(b).length === 2, 'convergence');
            expect(paragraphs(a)).toEqual(paragraphs(b));
            await waitFor(async () => (await content(page.id)).schemaRevision === 2 && (await content(page.id)).stateBytes > 0, 'the store');

            // Encrypted at rest: the raw row holds ciphertext, not the words.
            const [raw] = await prisma.$queryRaw<Array<{ state: string; contentJson: string; plainText: string }>>`
                SELECT "state", "contentJson", "plainText" FROM "PageContent" WHERE "pageId" = ${page.id}`;
            for (const value of [raw!.state, raw!.contentJson, raw!.plainText]) {
                expect(value).toMatch(/^v[12]:/);
                expect(value).not.toContain('from max');
            }
            // Through the decrypting client: the projections.
            await waitFor(async () => /from max/.test((await content(page.id)).plainText ?? '') && /from mia/.test((await content(page.id)).plainText ?? ''), 'both words stored');
            const row = await content(page.id);
            expect(JSON.parse(row.contentJson!).type).toBe('doc');
            expect((await prisma.page.findUniqueOrThrow({ where: { id: page.id } })).contentUpdatedAt).not.toBeNull();

            // More edits in the window: still one entry each.
            typeParagraph(a, 'again');
            await waitFor(async () => /again/.test((await content(page.id)).plainText ?? ''), 'the second store');
            const entries = await prisma.auditLog.findMany({ where: { tenantId, action: 'PAGE_EDITED', entityId: page.id } });
            expect(entries.map((e) => e.userId).sort()).toEqual([people.max!.ctx.userId, people.mia!.ctx.userId].sort());
            for (const e of entries) expect(JSON.stringify(e)).not.toMatch(/from max|from mia|again/);
            expect((await verifyAuditChain(tenantId)).valid).toBe(true);
        });

        it('a reloaded page holds what was stored', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Reload' });
            const a = connect('max', page.id);
            await waitFor(() => a.provider.isSynced, 'synced');
            typeParagraph(a, 'kept across loads');
            await waitFor(async () => /kept across loads/.test((await content(page.id)).plainText ?? ''), 'the store');
            a.destroy();
            await waitFor(() => collab.hocuspocus.documents.size === 0 || !collab.hocuspocus.documents.has(pageDocumentName(tenantId, page.id)), 'the unload');
            const b = connect('mia', page.id);
            await waitFor(() => b.provider.isSynced && paragraphs(b).includes('kept across loads'), 'the reload');
        });

        it("a read-only connection's updates are never applied", async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Read only' });
            const v = connect('vic', page.id);
            const m = connect('max', page.id);
            await waitFor(() => v.provider.isSynced && m.provider.isSynced && v.scope() === 'readonly', 'synced, read-only');
            typeParagraph(v, 'viewer wrote this');
            await new Promise((r) => setTimeout(r, 400));
            expect(paragraphs(m)).not.toContain('viewer wrote this');
            expect((await content(page.id)).plainText ?? '').not.toContain('viewer wrote this');
        });

        it("a forged update's javascript: link and unknown element never reach a projection", async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Forged' });
            const a = connect('max', page.id);
            await waitFor(() => a.provider.isSynced, 'synced');
            const fragment = a.doc.getXmlFragment('default');
            const p = new Y.XmlElement('paragraph');
            const t = new Y.XmlText();
            t.insert(0, 'click me', { link: { href: 'javascript:alert(1)' } });
            p.insert(0, [t]);
            const script = new Y.XmlElement('script');
            const st = new Y.XmlText();
            st.insert(0, 'evil body');
            script.insert(0, [st]);
            const h = new Y.XmlElement('heading');
            h.setAttribute('level', '1');
            h.setAttribute('onclick', 'steal()');
            fragment.insert(0, [p, script, h]);
            await waitFor(async () => /click me/.test((await content(page.id)).plainText ?? ''), 'the store');
            const json = (await content(page.id)).contentJson!;
            expect(json).not.toMatch(/javascript|evil body|script|onclick|steal/);
        });

        it('awareness names the person as the server read them, whatever the client sent', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Awareness' });
            const a = connect('max', page.id);
            const b = connect('mia', page.id);
            await waitFor(() => a.provider.isSynced && b.provider.isSynced, 'synced');
            a.provider.awareness!.setLocalStateField('user', { id: people.olive!.ctx.userId, name: 'Olive (forged)' });
            await waitFor(() => [...b.provider.awareness!.getStates().values()].some((s) => s.user?.name === 'max'), 'the rewritten state');
            const users = [...b.provider.awareness!.getStates().values()].map((s) => s.user).filter(Boolean);
            expect(users.some((u) => u.name === 'Olive (forged)' || u.id === people.olive!.ctx.userId)).toBe(false);
        });

        it('a message past 1 MB closes its connection', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Too big' });
            const a = connect('max', page.id);
            await waitFor(() => a.provider.isSynced, 'synced');
            typeParagraph(a, 'x'.repeat(1_100_000));
            await waitFor(() => a.socket.status !== 'connected' || a.closed() !== null, 'the close');
        });
    });

    describe('losing access (H4)', () => {
        it('a deleted page closes its connections at once by notice', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Deleted while open' });
            const a = connect('max', page.id);
            await waitFor(() => a.provider.isSynced, 'synced');
            await deletePage(people.olive!.ctx, page.id);
            await collab.handleNotice(tenantId, { kind: 'page', op: 'delete', pageId: page.id });
            await waitFor(() => a.closed()?.reason === 'forbidden', 'the close');
        });

        it('a narrowed role downgrades to read-only; a removed member is closed', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Roles' });
            const narrowed = await person(tenantId, 'MEMBER', 'nina');
            const a = connect('nina', page.id);
            await waitFor(() => a.provider.isSynced && a.scope() === 'read-write', 'synced');
            await prisma.tenantMembership.update({ where: { tenantId_userId: { tenantId, userId: narrowed.ctx.userId } }, data: { role: 'VIEWER' } });
            await collab.handleNotice(tenantId, { kind: 'access', userId: narrowed.ctx.userId });
            await waitFor(() => a.stateless.some((s) => s.includes('"read"')), 'the downgrade');
            const writer = connect('max', page.id);
            await waitFor(() => writer.provider.isSynced, 'the writer synced');
            typeParagraph(a, 'after the downgrade');
            await new Promise((r) => setTimeout(r, 300));
            expect(paragraphs(writer)).not.toContain('after the downgrade');

            await prisma.tenantMembership.delete({ where: { tenantId_userId: { tenantId, userId: narrowed.ctx.userId } } });
            await collab.handleNotice(tenantId, { kind: 'access', userId: narrowed.ctx.userId });
            await waitFor(() => a.closed()?.reason === 'forbidden', 'the close');
        });

        it('an archived project downgrades its pages to read-only', async () => {
            const page = await createPage(people.olive!.ctx, { projectId, title: 'Archived while open' });
            const a = connect('max', page.id);
            await waitFor(() => a.provider.isSynced && a.scope() === 'read-write', 'synced');
            await setProjectArchived(people.olive!.ctx, projectId, true);
            try {
                await collab.handleNotice(tenantId, { kind: 'page', op: 'scope', pageId: page.id });
                await waitFor(() => a.stateless.some((s) => s.includes('"read"')), 'the downgrade');
            } finally {
                await setProjectArchived(people.olive!.ctx, projectId, false);
            }
        });

        it("a page's comments notice re-checks nobody (decision 487); a scope notice still does", async () => {
            const page = await createPage(people.olive!.ctx, { projectId, title: 'Comments while open' });
            const a = connect('max', page.id);
            await waitFor(() => a.provider.isSynced && a.scope() === 'read-write', 'synced');
            await setProjectArchived(people.olive!.ctx, projectId, true);
            try {
                await collab.handleNotice(tenantId, { kind: 'page', op: 'comments', pageId: page.id });
                await new Promise((r) => setTimeout(r, 300));
                expect(a.stateless.some((s) => s.includes('"read"'))).toBe(false);
                await collab.handleNotice(tenantId, { kind: 'page', op: 'scope', pageId: page.id });
                await waitFor(() => a.stateless.some((s) => s.includes('"read"')), 'the downgrade');
            } finally {
                await setProjectArchived(people.olive!.ctx, projectId, false);
            }
        });

        it('a revoked session closes the connection by notice', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Revoked while open' });
            const p = await person(tenantId, 'MEMBER', 'sam');
            const a = connect('sam', page.id);
            await waitFor(() => a.provider.isSynced, 'synced');
            await prisma.user.update({ where: { id: p.ctx.userId }, data: { sessionVersion: { increment: 1 } } });
            await collab.handleNotice(tenantId, { kind: 'access', userId: p.ctx.userId });
            await waitFor(() => a.closed()?.reason === 'forbidden', 'the close');
        });

        it('with no notice, a token not refreshed within its minute closes the connection', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Lapsed' });
            const minted = await mint('max', page.id);
            // A token minted 55 seconds ago: valid now, lapsed in five.
            const old = issueCollabToken({ tenantId, pageId: page.id, userId: people.max!.ctx.userId, ...people.max!.session, access: 'write' }, Date.now() - 55_000);
            expect(minted.refreshInMs).toBe(45_000);
            const a = connect('max', page.id, old);
            await waitFor(() => a.provider.isSynced, 'synced');
            await waitFor(() => a.closed()?.reason === 'token-expired', 'the lapse', 10_000);
        });

        it("another workspace's notice touches nothing here", async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Other notice' });
            const a = connect('max', page.id);
            await waitFor(() => a.provider.isSynced, 'synced');
            await collab.handleNotice(otherTenantId, { kind: 'page', op: 'delete', pageId: page.id });
            await collab.handleNotice(otherTenantId, { kind: 'access', userId: people.max!.ctx.userId });
            await new Promise((r) => setTimeout(r, 200));
            expect(a.closed()).toBeNull();
        });
    });

    describe('server-side writes (decision 361)', () => {
        const post = async (pageId: string, body: unknown, headers?: Record<string, string>) => {
            const text = JSON.stringify(body);
            return fetch(`${internalUrl}/internal/pages/${pageId}/apply`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(headers ?? signInternalRequest(text)) },
                body: text,
            });
        };
        const replacement = { type: 'doc', content: [{ type: 'callout', attrs: { tone: 'warning' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'restored text' }] }] }] };

        it('a signed apply replaces the content as the person; a live editor sees it; it survives the next store', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Applied' });
            const a = connect('mia', page.id);
            await waitFor(() => a.provider.isSynced, 'synced');
            typeParagraph(a, 'before the restore');
            await waitFor(async () => /before the restore/.test((await content(page.id)).plainText ?? ''), 'the first store');
            const res = await post(page.id, { tenantId, pageId: page.id, actorUserId: people.max!.ctx.userId, change: { kind: 'replace', contentJson: replacement } });
            expect(res.status).toBe(200);
            await waitFor(() => a.doc.getXmlFragment('default').toString().includes('restored text'), 'the live editor');
            expect((await content(page.id)).plainText).toBe('restored text');
            typeParagraph(a, 'after the restore');
            await waitFor(async () => /after the restore/.test((await content(page.id)).plainText ?? ''), 'the next store');
            expect((await content(page.id)).plainText).toContain('restored text');
        });

        it('an unsigned, stale, malformed or unauthorised apply changes nothing', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Refused apply' });
            const body = { tenantId, pageId: page.id, actorUserId: people.max!.ctx.userId, change: { kind: 'replace', contentJson: replacement } };
            expect((await post(page.id, body, { 'x-islestone-collab-timestamp': String(Date.now()), 'x-islestone-collab-signature': 'A'.repeat(43) })).status).toBe(401);
            const text = JSON.stringify(body);
            expect((await post(page.id, body, signInternalRequest(text, Date.now() - 60_000))).status).toBe(401);
            expect((await post(page.id, { ...body, extra: 1 })).status).toBe(400);
            expect((await post(page.id, { ...body, actorUserId: people.vic!.ctx.userId })).status).toBe(403);
            expect((await post(page.id, { ...body, actorUserId: people.otto!.ctx.userId })).status).toBe(403);
            expect((await content(page.id)).plainText).toBeNull();
        });

        it('answers its healthcheck', async () => {
            const res = await fetch(`${internalUrl}/healthz`);
            expect(res.status).toBe(200);
            expect(await res.json()).toMatchObject({ ok: true });
        });
    });
});
