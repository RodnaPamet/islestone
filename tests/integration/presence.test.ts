/**
 * Presence on the collaboration server against a real Postgres (sub-phase
 * 4.3c; docs/collaboration.md, "Presence" and "One socket per tab";
 * docs/porting/maps/4.3.md, "Presence"; ADR 0005 §5 R1; owner decisions 433
 * to 436 and 438; issue #148). The server runs in this process on a free
 * port; clients are Hocuspocus's own provider over `ws`.
 *
 *   - the presence token: minted for a person who may read the item, 404 for
 *     one who may not, 401 without a session, refused to a Guest; always read;
 *     never accepted for a page, nor a page token for a room;
 *   - an item's room: read-only, never loaded or stored (nothing is written,
 *     whatever happens in it), a content update closes it (`presence-only`);
 *     each state keeps only the user the server sets and `doing` and `idle`;
 *   - losing access: a deleted item, its deleted project, a removed member or
 *     a revoked session closes the room by notice; another person's notice
 *     touches nothing;
 *   - one socket carries a page and a room, each its own connection with its
 *     own rates; an awareness flood drops updates and closes nothing, so fast
 *     typing with a caret loses no text (#148); the caps count every document
 *     of a person, 30, across sockets and kinds.
 */
import type { PrismaClient } from '@prisma/client';
import * as Y from 'yjs';

import type { RequestContext } from '@/app-layer/types';
import { createPage } from '@/app-layer/usecases/page';
import { mintCollaborationToken } from '@/app-layer/usecases/page-collaboration';
import { createProject, deleteProject } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItem, deleteWorkItem } from '@/app-layer/usecases/work-item';
import { mintPresenceToken } from '@/app-layer/usecases/work-item-presence';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { createCollabServer, type CollabServer } from '@/collab/server';
import { issueCollabToken, issuePresenceToken, itemDocumentName, pageDocumentName } from '@/lib/collab/token';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { connectClient, openSocket, paragraphs, typeParagraph, waitFor, type CollabClient } from '../helpers/collab-client';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `prs${Date.now().toString(36)}`;
const ORIGIN = 'http://app.presence.test';

type Role = 'OWNER' | 'MEMBER' | 'VIEWER' | 'GUEST';

describeFn('presence on the collaboration server', () => {
    let prisma: PrismaClient;
    let collab: CollabServer;
    let url = '';
    let tenantId = '';
    let otherTenantId = '';
    let teamId = '';
    let typeId = '';
    let projectId = '';
    const people: Record<string, { ctx: RequestContext; session: { userSessionId: string; sessionVersion: number } }> = {};
    const clients: CollabClient[] = [];
    const sockets: ReturnType<typeof openSocket>[] = [];

    async function person(tid: string, role: Role, name: string) {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId: tid, userId: u.id, role } });
        const sessionId = `${name}${TAG}session`.replace(/[^A-Za-z0-9]/g, '');
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId: tid, expiresAt: new Date(Date.now() + 3_600_000) } });
        const ctx = makeRequestContext(role, { tenantId: tid, userId: u.id, tenantSlug: tid === tenantId ? TAG : `${TAG}b`, requestId: `${TAG}-${name}` });
        people[name] = { ctx, session: { userSessionId: sessionId, sessionVersion: 0 } };
        return people[name]!;
    }

    const mint = (name: string, itemId: string) => mintPresenceToken(people[name]!.ctx, itemId, people[name]!.session);
    const item = async (title: string, project = projectId) => (await createWorkItem(people.olive!.ctx, { projectId: project, typeId, title })).id;

    function join(name: string, itemId: string, options: { token?: string | (() => Promise<string>); socket?: ReturnType<typeof openSocket> } = {}): CollabClient {
        const p = people[name]!;
        const client = connectClient({
            url,
            documentName: itemDocumentName(p.ctx.tenantId, itemId),
            token: options.token ?? (async () => (await mint(name, itemId)).token),
            origin: ORIGIN,
            ...(options.socket ? { socket: options.socket } : {}),
        });
        clients.push(client);
        return client;
    }

    function socket() {
        const s = openSocket(url, ORIGIN);
        sockets.push(s);
        return s;
    }

    /** The states another client sees in a room, by user name. */
    const seen = (client: CollabClient) =>
        [...client.provider.awareness!.getStates().values()].filter((s) => s.user?.id) as { user: { id: string; name: string }; [k: string]: unknown }[];

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        otherTenantId = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        await person(tenantId, 'OWNER', 'olive');
        await person(tenantId, 'MEMBER', 'max');
        await person(tenantId, 'MEMBER', 'mia');
        await person(tenantId, 'VIEWER', 'vic');
        await person(tenantId, 'GUEST', 'gus');
        await person(otherTenantId, 'OWNER', 'otto');
        teamId = (await createTeam(people.olive!.ctx, { name: 'Core' })).id;
        typeId = (await listWorkItemTypes(people.olive!.ctx))[0]!.id;
        projectId = (await createProject(people.olive!.ctx, { teamId, name: 'Rooms', keyPrefix: 'ROM' })).id;
        // Every spec here shares one address; the upgrade limit is the E2E server's bypass (scripts/collab.ts).
        collab = createCollabServer({ allowedOrigin: ORIGIN, port: 0, debounceMs: 50, maxDebounceMs: 300, sweepMs: 100, upgradesPerIpPerMinute: null });
        await collab.server.listen();
        url = `ws://127.0.0.1:${collab.server.address.port}`;
    });

    afterEach(() => {
        for (const c of clients.splice(0)) c.destroy();
        for (const s of sockets.splice(0)) s.destroy();
    });

    afterAll(async () => {
        await collab.stop();
        await resetDatabase(prisma);
    });

    describe('the presence token', () => {
        it('is minted, always read, for a person who may read the item; 404 otherwise; 401 without a session; never for a Guest', async () => {
            const id = await item('Token');
            const minted = await mint('vic', id);
            expect(minted).toMatchObject({ documentName: `${tenantId}/item/${id}`, expiresInMs: 60_000, refreshInMs: 45_000 });
            expect(minted.token.startsWith('i1.')).toBe(true);
            expect((await mint('max', id)).token).toMatch(/\.read\./);
            await expect(mint('otto', id)).rejects.toMatchObject({ status: 404 });
            await expect(mint('max', 'no-such-item')).rejects.toMatchObject({ status: 404 });
            await expect(mintPresenceToken(people.max!.ctx, id, null)).rejects.toMatchObject({ status: 401 });
            await expect(mint('gus', id)).rejects.toMatchObject({ status: 403 });
            await deleteWorkItem(people.olive!.ctx, id);
            await expect(mint('max', id)).rejects.toMatchObject({ status: 404 });
        });

        it('opens only its own room: a page token is refused for a room, a presence token for a page, and a misdirected one for either', async () => {
            const id = await item('Misdirected');
            const other = await item('Another');
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'A page' });
            const claims = { tenantId, workItemId: id, userId: people.max!.ctx.userId, ...people.max!.session };
            const pageToken = (await mintCollaborationToken(people.max!.ctx, page.id, people.max!.session)).token;
            for (const token of [pageToken, issuePresenceToken({ ...claims, workItemId: other }), issuePresenceToken(claims, Date.now() - 61_000)]) {
                const c = join('max', id, { token });
                await waitFor(() => c.failed() !== null, 'the refusal');
            }
            const onPage = connectClient({ url, documentName: pageDocumentName(tenantId, page.id), token: issuePresenceToken(claims), origin: ORIGIN });
            clients.push(onPage);
            await waitFor(() => onPage.failed() !== null, 'the page refusal');
            // A page token naming the item's id as a page is still a page token.
            const asPage = issueCollabToken({ tenantId, pageId: id, userId: people.max!.ctx.userId, ...people.max!.session, access: 'read' });
            const c = join('max', id, { token: asPage });
            await waitFor(() => c.failed() !== null, 'the page token refusal');
        });
    });

    describe("an item's room", () => {
        it('is read-only and shows each person as the server names them, with only what they are doing and whether they are idle', async () => {
            const id = await item('Two people');
            const a = join('max', id);
            const b = join('vic', id);
            await waitFor(() => a.provider.isSynced && b.provider.isSynced, 'synced');
            expect([a.scope(), b.scope()]).toEqual(['readonly', 'readonly']);
            a.provider.awareness!.setLocalState({
                user: { id: people.olive!.ctx.userId, name: 'Olive (forged)' },
                doing: 'writingComment',
                idle: false,
                draft: 'my unsent comment',
                cursor: { anchor: 3 },
            });
            await waitFor(() => seen(b).some((s) => s.user.name === 'max'), 'the rewritten state');
            const state = seen(b).find((s) => s.user.name === 'max')!;
            expect(state.user.id).toBe(people.max!.ctx.userId);
            expect(Object.keys(state).sort()).toEqual(['doing', 'idle', 'user']);
            expect(state).toMatchObject({ doing: 'writingComment', idle: false });
            expect(seen(b).some((s) => s.user.name === 'Olive (forged)' || s.user.id === people.olive!.ctx.userId)).toBe(false);
            a.provider.awareness!.setLocalState({ doing: 'deleting everything', idle: 'yes' });
            await waitFor(() => seen(b).some((s) => s.user.name === 'max' && s.doing === 'viewing'), 'the unknown doing read as viewing');
            expect(seen(b).find((s) => s.user.name === 'max')).toMatchObject({ idle: false });
        });

        it('is never loaded or stored, and content sent to it closes the connection', async () => {
            const id = await item('Content');
            const auditBefore = await prisma.auditLog.count({ where: { tenantId } });
            const pagesBefore = await prisma.pageContent.count();
            const a = join('max', id);
            await waitFor(() => a.provider.isSynced, 'synced');
            expect(a.doc.getXmlFragment('default').length).toBe(0);
            typeParagraph(a, 'not presence');
            await waitFor(() => a.closed()?.reason === 'presence-only', 'the close');
            const b = join('mia', id);
            await waitFor(() => b.provider.isSynced, 'a second person synced');
            expect(paragraphs(b)).toEqual([]);
            await new Promise((r) => setTimeout(r, 400));
            expect(await prisma.auditLog.count({ where: { tenantId } })).toBe(auditBefore);
            expect(await prisma.pageContent.count()).toBe(pagesBefore);
        });
    });

    describe('losing access', () => {
        it("a deleted item closes its room by notice; another item's notice touches it not", async () => {
            const id = await item('Deleted while open');
            const other = await item('Untouched');
            const a = join('max', id);
            const b = join('max', other);
            await waitFor(() => a.provider.isSynced && b.provider.isSynced, 'synced');
            await deleteWorkItem(people.olive!.ctx, id);
            await collab.handleNotice(tenantId, { kind: 'workItem', op: 'delete', id, projectId, version: 1 });
            await waitFor(() => a.closed()?.reason === 'forbidden', 'the close');
            expect(b.closed()).toBeNull();
        });

        it("its project's deletion closes its rooms by notice", async () => {
            const doomed = (await createProject(people.olive!.ctx, { teamId, name: 'Doomed', keyPrefix: 'DOM' })).id;
            const id = await item('In a doomed project', doomed);
            const a = join('max', id);
            await waitFor(() => a.provider.isSynced, 'synced');
            await deleteProject(people.olive!.ctx, doomed);
            await collab.handleNotice(tenantId, { kind: 'project', op: 'delete', id: doomed, version: 1 });
            await waitFor(() => a.closed()?.reason === 'forbidden', 'the close');
        });

        it('a removed member and a revoked session lose presence by the access notice; nobody else does', async () => {
            const id = await item('Access');
            const removed = await person(tenantId, 'MEMBER', 'remy');
            const revoked = await person(tenantId, 'MEMBER', 'rita');
            const a = join('remy', id);
            const b = join('rita', id);
            const c = join('mia', id);
            await waitFor(() => a.provider.isSynced && b.provider.isSynced && c.provider.isSynced, 'synced');
            await prisma.tenantMembership.delete({ where: { tenantId_userId: { tenantId, userId: removed.ctx.userId } } });
            await collab.handleNotice(tenantId, { kind: 'access', userId: removed.ctx.userId });
            await waitFor(() => a.closed()?.reason === 'forbidden', 'the removed member closed');
            await prisma.user.update({ where: { id: revoked.ctx.userId }, data: { sessionVersion: { increment: 1 } } });
            await collab.handleNotice(tenantId, { kind: 'access', userId: revoked.ctx.userId });
            await waitFor(() => b.closed()?.reason === 'forbidden', 'the revoked session closed');
            await collab.handleNotice(otherTenantId, { kind: 'access', userId: people.mia!.ctx.userId });
            await new Promise((r) => setTimeout(r, 200));
            expect(c.closed()).toBeNull();
            await waitFor(() => !seen(c).some((s) => s.user.id === removed.ctx.userId), "the removed member's state gone");
        });

        it('with no notice, a token not refreshed within its minute closes the room', async () => {
            const id = await item('Lapsed');
            const old = issuePresenceToken({ tenantId, workItemId: id, userId: people.max!.ctx.userId, ...people.max!.session }, Date.now() - 55_000);
            const a = join('max', id, { token: old });
            await waitFor(() => a.provider.isSynced, 'synced');
            await waitFor(() => a.closed()?.reason === 'token-expired', 'the lapse', 10_000);
        });
    });

    describe('one socket per tab (decision 434) and the caps (decision 438)', () => {
        it('carries a page and a room on one socket, each authenticated and rated on its own', async () => {
            const id = await item('Beside a page');
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Beside a room' });
            const tab = socket();
            const editor = connectClient({
                url,
                documentName: pageDocumentName(tenantId, page.id),
                token: async () => (await mintCollaborationToken(people.max!.ctx, page.id, people.max!.session)).token,
                origin: ORIGIN,
                socket: tab,
            });
            clients.push(editor);
            const room = join('max', id, { socket: tab });
            const other = join('mia', id);
            await waitFor(() => editor.provider.isSynced && room.provider.isSynced && other.provider.isSynced, 'synced');
            expect([editor.scope(), room.scope()]).toEqual(['read-write', 'readonly']);
            // A flood of awareness on the room: past 20 a second its updates are dropped, nothing is closed.
            for (let i = 0; i < 60; i += 1) room.provider.awareness!.setLocalState({ doing: i % 2 ? 'viewing' : 'writingComment', idle: false });
            typeParagraph(editor, 'the page still saves');
            await new Promise((r) => setTimeout(r, 300));
            expect(room.closed()).toBeNull();
            expect(editor.closed()).toBeNull();
            await waitFor(
                async () => (await runInTenantContext(people.olive!.ctx, async (db) => (await db.pageContent.findFirst({ where: { pageId: page.id } }))?.plainText ?? '')).includes('the page still saves'),
                'the page stored',
            );
            // After the burst, the next update passes.
            await new Promise((r) => setTimeout(r, 1_100));
            room.provider.awareness!.setLocalState({ doing: 'editingDescription', idle: true });
            await waitFor(() => seen(other).some((s) => s.user.name === 'max' && s.doing === 'editingDescription' && s.idle === true), 'the next update');
        });

        /** Type `text` into a new paragraph at `perSecond` characters a second, moving the caret twice a key as an editor does. */
        async function typeWithCaret(typist: CollabClient, text: string, perSecond: number) {
            const paragraph = new Y.XmlElement('paragraph');
            const body = new Y.XmlText();
            paragraph.insert(0, [body]);
            typist.doc.getXmlFragment('default').insert(0, [paragraph]);
            for (let i = 0; i < text.length; i += 1) {
                body.insert(i, text[i]!);
                typist.provider.awareness!.setLocalStateField('cursor', { anchor: i, head: i });
                typist.provider.awareness!.setLocalStateField('cursor', { anchor: i + 1, head: i + 1 });
                await new Promise((r) => setTimeout(r, 1000 / perSecond));
            }
        }

        const storedText = (pageId: string) =>
            runInTenantContext(people.olive!.ctx, async (db) => (await db.pageContent.findFirst({ where: { pageId } }))?.plainText ?? '');

        const typistOn = (pageId: string, flushDelay?: number) => {
            const typist = connectClient({
                url,
                documentName: pageDocumentName(tenantId, pageId),
                token: async () => (await mintCollaborationToken(people.max!.ctx, pageId, people.max!.session)).token,
                origin: ORIGIN,
                ...(flushDelay ? { flushDelay } : {}),
            });
            clients.push(typist);
            return typist;
        };

        it('a caret moving past 20 updates a second drops awareness, never the connection, so typing loses no text (#148)', async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Caret flood' });
            const typist = typistOn(page.id);
            await waitFor(() => typist.provider.isSynced, 'synced');
            // 15 keys a second and 30 caret moves: 45 messages a second, inside the message rate, past awareness's 20.
            const text = 'The quick brown fox jumps over the lazy dog, twice over.';
            await typeWithCaret(typist, text, 15);
            await waitFor(async () => (await storedText(page.id)).includes(text), 'every character stored', 10_000);
            expect(typist.closed()).toBeNull();
        });

        it("the editor's batching keeps fast typing inside every rate (#148)", async () => {
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Fast typing' });
            const typist = typistOn(page.id, 100);
            await waitFor(() => typist.provider.isSynced, 'synced');
            // 60 keys a second, 120 caret moves: unbatched, past the message rate as well.
            const text = 'The quick brown fox jumps over the lazy dog. '.repeat(4).trim();
            await typeWithCaret(typist, text, 60);
            await waitFor(async () => (await storedText(page.id)).includes(text), 'every character stored', 10_000);
            expect(typist.closed()).toBeNull();
        });

        it("counts a person's documents across sockets and kinds against 30", async () => {
            const tab = socket();
            const ids: string[] = [];
            for (let i = 0; i < 31; i += 1) ids.push(await item(`Cap ${i}`));
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Capped page' });
            const editor = connectClient({
                url,
                documentName: pageDocumentName(tenantId, page.id),
                token: async () => (await mintCollaborationToken(people.mia!.ctx, page.id, people.mia!.session)).token,
                origin: ORIGIN,
            });
            clients.push(editor);
            await waitFor(() => editor.provider.isSynced, 'the page synced');
            const rooms = ids.slice(0, 29).map((id) => join('mia', id, { socket: tab }));
            await waitFor(() => rooms.every((r) => r.provider.isSynced), 'the rooms synced', 20_000);
            const over = join('mia', ids[30]!, { socket: tab });
            await waitFor(() => over.failed() !== null, 'the 31st refused');
            // Another person is not capped by her documents.
            const someoneElse = join('max', ids[30]!);
            await waitFor(() => someoneElse.provider.isSynced, 'another person synced');
        });
    });
});
