/**
 * Hardening H4, "A user who loses access is disconnected from open
 * collaboration sessions", end to end (docs/porting/maps/H4.md, line 1;
 * docs/collaboration.md, "Staying authorised"; ADR 0005 §4; owner decisions
 * 360 and 438).
 *
 * `collaboration.test.ts` and `presence.test.ts` hand the server a notice
 * they wrote themselves. This suite writes none: every act is the real
 * usecase, its notice goes out through the transaction's collector (or, for a
 * session revocation, `publishSessionRevocations`) on a real Redis, and the
 * collaboration server hears it through the subscriber `scripts/collab.ts`
 * runs (`subscribeToChangeNotices`). So the suite fails when an act stops
 * publishing, publishes the wrong thing, or the server stops acting on it.
 *
 * Each open connection is closed (`forbidden`) or downgraded to read-only
 * well inside a token's 60 seconds, so it is the notice that acted, not the
 * sweep: pages, canvases (a page kind) and an item's presence room, for a
 * removed and a deactivated member, a narrowed built-in role, a custom role
 * assigned or narrowed, a revoked session and "revoke all", a deleted page
 * (its subtree's connections too), an archived and a deleted project, and a
 * deleted item. A moved page is re-checked and keeps its access: before 8.4
 * no tree is out of a member's reach (decision 342).
 *
 * It needs `REDIS_URL` (CI's Integration job runs a Redis service) and fails
 * closed without it unless `ALLOW_REDIS_SKIP=1`, as `change-notices` does.
 */
import type { PrismaClient, Role } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import { assignCustomRole, createCustomRole, updateCustomRole } from '@/app-layer/usecases/custom-roles';
import { createPage, deletePage, movePage } from '@/app-layer/usecases/page';
import { mintCollaborationToken } from '@/app-layer/usecases/page-collaboration';
import { createProject, deleteProject, setProjectArchived } from '@/app-layer/usecases/project';
import { revokeAllTenantSessions, revokeUserSessions } from '@/app-layer/usecases/session-security';
import { createTeam } from '@/app-layer/usecases/team';
import { deactivateTenantMember, removeTenantMember, updateTenantMemberRole } from '@/app-layer/usecases/tenant-admin';
import { createWorkItem, deleteWorkItem } from '@/app-layer/usecases/work-item';
import { mintPresenceToken } from '@/app-layer/usecases/work-item-presence';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { createCollabServer, type CollabServer } from '@/collab/server';
import { itemDocumentName, pageDocumentName } from '@/lib/collab/token';
import { subscribeToChangeNotices, type NoticeSubscription } from '@/lib/live/notice-subscriber';
import { getPermissionsForRole } from '@/lib/permissions';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { connectClient, paragraphs, typeParagraph, waitFor, type CollabClient } from '../helpers/collab-client';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const REDIS_URL = process.env.REDIS_URL;
if (!REDIS_URL && process.env.ALLOW_REDIS_SKIP !== '1') {
    throw new Error(
        '[collab-access-loss] REDIS_URL is not set. This suite proves each loss of access reaches the collaboration server through a real Redis; ' +
            'run `docker compose up -d` and set REDIS_URL, or set ALLOW_REDIS_SKIP=1 to skip it locally.',
    );
}

const describeFn = DB_AVAILABLE && REDIS_URL ? describe : describe.skip;
const TAG = `cal${Date.now().toString(36)}`;
const ORIGIN = 'http://app.access-loss.test';
/** Well inside a token's 60 seconds (the sweep's backstop): only the notice can act this fast. */
const BY_NOTICE_MS = 8_000;

interface Person {
    ctx: RequestContext;
    membershipId: string;
    session: { userSessionId: string; sessionVersion: number };
}

describeFn('losing access closes open collaboration sessions, through the real acts and notices (H4)', () => {
    let prisma: PrismaClient;
    let collab: CollabServer;
    let notices: NoticeSubscription;
    let url = '';
    let tenantId = '';
    let teamId = '';
    let typeId = '';
    let projectId = '';
    let olive: Person;
    const clients: CollabClient[] = [];
    let seq = 0;

    async function person(role: Role, name = `p${(seq += 1)}`): Promise<Person> {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        const m = await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
        const sessionId = `${name}${TAG}session`.replace(/[^A-Za-z0-9]/g, '');
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId, expiresAt: new Date(Date.now() + 3_600_000) } });
        return {
            ctx: makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${name}` }),
            membershipId: m.id,
            session: { userSessionId: sessionId, sessionVersion: 0 },
        };
    }

    function open(p: Person, pageId: string): CollabClient {
        const client = connectClient({
            url,
            documentName: pageDocumentName(tenantId, pageId),
            token: async () => (await mintCollaborationToken(p.ctx, pageId, p.session)).token,
            origin: ORIGIN,
        });
        clients.push(client);
        return client;
    }

    function room(p: Person, workItemId: string): CollabClient {
        const client = connectClient({
            url,
            documentName: itemDocumentName(tenantId, workItemId),
            token: async () => (await mintPresenceToken(p.ctx, workItemId, p.session)).token,
            origin: ORIGIN,
        });
        clients.push(client);
        return client;
    }

    const page = async (title: string, input: { projectId?: string | null; parentId?: string; kind?: 'TEXT' | 'CANVAS' } = {}) =>
        (await createPage(olive.ctx, { projectId: input.projectId ?? null, title, ...(input.parentId ? { parentId: input.parentId } : {}), ...(input.kind ? { kind: input.kind } : {}) })).id;
    const item = async (title: string, project = projectId) => (await createWorkItem(olive.ctx, { projectId: project, typeId, title })).id;

    const synced = (...cs: CollabClient[]) => waitFor(() => cs.every((c) => c.provider.isSynced), 'synced');
    const closedForbidden = (c: CollabClient, what: string) => waitFor(() => c.closed()?.reason === 'forbidden', what, BY_NOTICE_MS);
    const downgraded = (c: CollabClient, what: string) => waitFor(() => c.stateless.some((s) => s.includes('"read"')), what, BY_NOTICE_MS);
    /** Long enough for a notice that was going to act to have acted (same Redis, same process). */
    const settle = () => new Promise((r) => setTimeout(r, 400));

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        olive = await person('OWNER', 'olive');
        teamId = (await createTeam(olive.ctx, { name: 'Core' })).id;
        typeId = (await listWorkItemTypes(olive.ctx))[0]!.id;
        projectId = (await createProject(olive.ctx, { teamId, name: 'Specs', keyPrefix: 'SPC' })).id;
        // Every client shares one address; the upgrade limit has its own suite (collab-upgrade-rate).
        collab = createCollabServer({ allowedOrigin: ORIGIN, port: 0, debounceMs: 50, maxDebounceMs: 300, sweepMs: 100, upgradesPerIpPerMinute: null });
        await collab.server.listen();
        url = `ws://127.0.0.1:${collab.server.address.port}`;
        notices = subscribeToChangeNotices(REDIS_URL!, (t, n) => void collab.handleNotice(t, n), { connectionName: `${TAG}-collab-notices`, component: 'collab' });
        await notices.ready;
    });

    afterEach(() => {
        for (const c of clients.splice(0)) c.destroy();
    });

    afterAll(async () => {
        await notices.close();
        await collab.stop();
        await resetDatabase(prisma);
    });

    it('a removed member: their page, canvas and presence room close; a colleague on the same documents stays', async () => {
        const text = await page('Removal text');
        const canvas = await page('Removal canvas', { kind: 'CANVAS' });
        const id = await item('Removal item');
        const leaver = await person('MEMBER');
        const stayer = await person('MEMBER');
        const [a, b, c] = [open(leaver, text), open(leaver, canvas), room(leaver, id)];
        const [d, e] = [open(stayer, text), room(stayer, id)];
        await synced(a, b, c, d, e);

        await removeTenantMember(olive.ctx, { membershipId: leaver.membershipId });
        await closedForbidden(a, 'the page closed');
        await closedForbidden(b, 'the canvas closed');
        await closedForbidden(c, 'the room closed');
        await settle();
        expect([d.closed(), e.closed()]).toEqual([null, null]);
    });

    it('a deactivated member: their page and presence room close', async () => {
        const text = await page('Deactivation');
        const id = await item('Deactivation item');
        const p = await person('MEMBER');
        const [a, c] = [open(p, text), room(p, id)];
        await synced(a, c);
        await deactivateTenantMember(olive.ctx, { membershipId: p.membershipId });
        await closedForbidden(a, 'the page closed');
        await closedForbidden(c, 'the room closed');
    });

    it('a role narrowed to Viewer: the page goes read-only and takes no more edits; the presence room stays', async () => {
        const text = await page('Narrowed');
        const id = await item('Narrowed item');
        const p = await person('MEMBER');
        const writer = await person('MEMBER');
        const [a, c, w] = [open(p, text), room(p, id), open(writer, text)];
        await synced(a, c, w);
        expect(a.scope()).toBe('read-write');

        await updateTenantMemberRole(olive.ctx, { membershipId: p.membershipId, role: 'VIEWER' });
        await downgraded(a, 'the downgrade');
        typeParagraph(a, 'after the narrowing');
        await settle();
        expect(paragraphs(w)).not.toContain('after the narrowing');
        expect([a.closed(), c.closed()]).toEqual([null, null]);
    });

    it('a custom role assigned without pages.edit downgrades; the same role narrowed past pages.view closes', async () => {
        const text = await page('Custom role');
        const p = await person('MEMBER');
        const member = getPermissionsForRole('MEMBER');
        const role = await createCustomRole(olive.ctx, {
            name: `Readers ${TAG}`,
            baseRole: 'MEMBER',
            grantsJson: { ...member, pages: { ...member.pages, edit: false } },
        });
        const a = open(p, text);
        await synced(a);
        expect(a.scope()).toBe('read-write');

        await assignCustomRole(olive.ctx, p.membershipId, role.id);
        await downgraded(a, 'the downgrade');
        expect(a.closed()).toBeNull();

        await updateCustomRole(olive.ctx, role.id, { grantsJson: { ...member, pages: { ...member.pages, view: false, edit: false, create: false, comment: false, delete: false } } });
        await closedForbidden(a, 'the close');
    });

    it("a person's sessions revoked by an admin: their page and room close; then \"revoke all\" closes everyone else's", async () => {
        const text = await page('Sessions');
        const id = await item('Sessions item');
        const p = await person('MEMBER');
        const q = await person('MEMBER');
        const [a, c, b] = [open(p, text), room(p, id), open(q, text)];
        await synced(a, c, b);

        await revokeUserSessions(olive.ctx, p.ctx.userId);
        await closedForbidden(a, 'the page closed');
        await closedForbidden(c, 'the room closed');
        await settle();
        expect(b.closed()).toBeNull();

        await revokeAllTenantSessions(olive.ctx, olive.session.userSessionId);
        await closedForbidden(b, "the colleague's page closed");
    });

    it("a deleted page closes its connections and its subtree's, and nobody else's", async () => {
        const parent = await page('Parent');
        const child = await page('Child canvas', { parentId: parent, kind: 'CANVAS' });
        const sibling = await page('Sibling');
        const p = await person('MEMBER');
        const [a, b, s] = [open(p, parent), open(p, child), open(p, sibling)];
        await synced(a, b, s);

        await deletePage(olive.ctx, parent);
        await closedForbidden(a, 'the page closed');
        await closedForbidden(b, 'the child canvas closed');
        await settle();
        expect(s.closed()).toBeNull();
    });

    it("an archived project's pages go read-only; its deletion closes its pages and its items' rooms", async () => {
        const doomed = (await createProject(olive.ctx, { teamId, name: 'Doomed', keyPrefix: 'DOM' })).id;
        const text = await page('In the doomed project', { projectId: doomed });
        const id = await item('In the doomed project', doomed);
        const p = await person('MEMBER');
        const [a, c] = [open(p, text), room(p, id)];
        await synced(a, c);

        await setProjectArchived(olive.ctx, doomed, true);
        await downgraded(a, 'the downgrade');
        expect(a.closed()).toBeNull();
        await setProjectArchived(olive.ctx, doomed, false);

        await deleteProject(olive.ctx, doomed);
        await closedForbidden(a, 'the page closed');
        await closedForbidden(c, 'the room closed');
    });

    it("a deleted item closes its room; another item's room stays", async () => {
        const id = await item('Deleted while open');
        const other = await item('Untouched');
        const p = await person('MEMBER');
        const [a, b] = [room(p, id), room(p, other)];
        await synced(a, b);
        await deleteWorkItem(olive.ctx, id);
        await closedForbidden(a, 'the room closed');
        await settle();
        expect(b.closed()).toBeNull();
    });

    it('a moved page is re-checked and keeps its access (no tree is out of reach before 8.4, decision 342)', async () => {
        const text = await page('Moved');
        const p = await person('MEMBER');
        const a = open(p, text);
        await synced(a);
        await movePage(olive.ctx, text, { projectId, parentId: null });
        await settle();
        expect(a.closed()).toBeNull();
        expect(a.stateless.some((s) => s.includes('"read"'))).toBe(false);
        typeParagraph(a, 'still writing');
        const w = open(olive, text);
        await waitFor(() => w.provider.isSynced && paragraphs(w).includes('still writing'), 'the edit after the move');
    });
});
