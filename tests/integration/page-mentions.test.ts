/**
 * Mentions, embeds and links against a real Postgres (sub-phase 4.1c;
 * docs/pages.md, "Mentions, embeds and links"; docs/collaboration.md,
 * "Client ids and attribution"; owner decisions 129, 130, 353, 354 and 364).
 * The collaboration server runs in this process, as in collaboration.test.ts.
 *
 *   - a person mention typed by a member is recorded as their write: the
 *     `Mention` row, the mentioned person watching, the `PAGE_MENTIONED` bell
 *     with `pageId` and the immediate email, `PAGE_MENTIONED` audited as the
 *     author with ids only; nobody outside the workspace is recorded; the
 *     node's removal removes the row;
 *   - an update under a client id another person claimed is refused and its
 *     connection closed;
 *   - work-item chips and embeds write `PageItemMention`; "Mentioned in pages"
 *     lists the readable pages; the refs read answers "No access" alike for a
 *     deleted, missing or other workspace's item;
 *   - the creator watches; watching and stopping; page links' chips; an
 *     item's page link, shown with the page's title, and refused for a page
 *     the caller cannot read;
 *   - `PageWatcher` and `PageItemMention` are isolated between two workspaces.
 */
import type { PrismaClient } from '@prisma/client';
import * as Y from 'yjs';

import type { RequestContext } from '@/app-layer/types';
import { createPage, deletePage } from '@/app-layer/usecases/page';
import { getPageMentions, getPageRefs, getPageWatch, unwatchPage, watchPage } from '@/app-layer/usecases/page-links';
import { mintCollaborationToken } from '@/app-layer/usecases/page-collaboration';
import { createProject } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItem, deleteWorkItem } from '@/app-layer/usecases/work-item';
import { addWorkItemLink, listWorkItemLinks } from '@/app-layer/usecases/work-item-collab';
import { getWorkItemRefs, listPagesMentioningItem } from '@/app-layer/usecases/work-item-refs';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { createCollabServer, type CollabServer } from '@/collab/server';
import { pageDocumentName } from '@/lib/collab/token';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { AppError } from '@/lib/errors/types';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { connectClient, waitFor, type CollabClient } from '../helpers/collab-client';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `pmn${Date.now().toString(36)}`;
const ORIGIN = 'http://app.mentions.test';

/** Append a paragraph holding reference nodes, as the editor's y-tiptap binding writes them. */
function writeRefs(doc: Y.Doc, refs: Array<{ node: 'personMention' | 'workItemMention' | 'pageLink'; id: string }>, embed?: string): void {
    const fragment = doc.getXmlFragment('default');
    const p = new Y.XmlElement('paragraph');
    const parts: Array<Y.XmlElement | Y.XmlText> = [];
    const t = new Y.XmlText();
    t.insert(0, 'see ');
    parts.push(t);
    for (const r of refs) {
        const el = new Y.XmlElement(r.node);
        el.setAttribute('id', r.id);
        parts.push(el);
    }
    p.insert(0, parts);
    const blocks: Y.XmlElement[] = [p];
    if (embed) {
        const e = new Y.XmlElement('workItemEmbed');
        e.setAttribute('id', embed);
        blocks.push(e);
    }
    fragment.insert(fragment.length, blocks);
}

describeFn('mentions, embeds and links (4.1c)', () => {
    let prisma: PrismaClient;
    let collab: CollabServer;
    let url = '';
    let tenantId = '';
    let otherTenantId = '';
    let projectId = '';
    let typeId = '';
    const people: Record<string, { ctx: RequestContext; session: { userSessionId: string; sessionVersion: number } }> = {};
    const clients: CollabClient[] = [];

    async function person(tid: string, slug: string, role: 'OWNER' | 'MEMBER' | 'VIEWER', name: string) {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId: tid, userId: u.id, role } });
        const sessionId = `${name}${TAG}session`.replace(/[^A-Za-z0-9]/g, '');
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId: tid, expiresAt: new Date(Date.now() + 3_600_000) } });
        const ctx = makeRequestContext(role, { tenantId: tid, userId: u.id, tenantSlug: slug, requestId: `${TAG}-${name}` });
        people[name] = { ctx, session: { userSessionId: sessionId, sessionVersion: 0 } };
        return people[name]!;
    }

    function connect(name: string, pageId: string): CollabClient {
        const p = people[name]!;
        const client = connectClient({
            url,
            documentName: pageDocumentName(p.ctx.tenantId, pageId),
            token: async () => (await mintCollaborationToken(p.ctx, pageId, p.session)).token,
            origin: ORIGIN,
        });
        clients.push(client);
        return client;
    }

    const id = (name: string) => people[name]!.ctx.userId;

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        otherTenantId = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        await person(tenantId, TAG, 'OWNER', 'olive');
        await person(tenantId, TAG, 'MEMBER', 'max');
        await person(tenantId, TAG, 'MEMBER', 'mia');
        await person(tenantId, TAG, 'VIEWER', 'vic');
        await person(otherTenantId, `${TAG}b`, 'OWNER', 'otto');
        const teamId = (await createTeam(people.olive!.ctx, { name: 'Core' })).id;
        projectId = (await createProject(people.olive!.ctx, { teamId, name: 'Specs', keyPrefix: 'SPC' })).id;
        typeId = (await listWorkItemTypes(people.olive!.ctx))[0]!.id;

        collab = createCollabServer({ allowedOrigin: ORIGIN, port: 0, debounceMs: 50, maxDebounceMs: 300, sweepMs: 100 });
        await collab.server.listen();
        url = `ws://127.0.0.1:${collab.server.address.port}`;
    });

    afterEach(() => {
        for (const c of clients.splice(0)) c.destroy();
    });

    afterAll(async () => {
        await collab.stop();
        await resetDatabase(prisma);
    });

    it('records a mention as its author\'s write: the row, the watcher, the bell, the email and the audit, ids only', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Plans' });
        const a = connect('max', page.id);
        await waitFor(() => a.provider.isSynced, 'synced');
        writeRefs(a.doc, [
            { node: 'personMention', id: id('mia') },
            { node: 'personMention', id: id('vic') },
            { node: 'personMention', id: id('max') },
            { node: 'personMention', id: id('otto') },
        ]);
        await waitFor(async () => (await prisma.mention.count({ where: { pageId: page.id } })) === 3, 'the rows');

        const rows = await prisma.mention.findMany({ where: { pageId: page.id }, orderBy: { mentionedUserId: 'asc' } });
        // Otto belongs to another workspace: never recorded.
        expect(rows.map((r) => r.mentionedUserId).sort()).toEqual([id('max'), id('mia'), id('vic')].sort());
        for (const r of rows) expect(r).toMatchObject({ workItemId: null, commentId: null, mentionedById: id('max'), tenantId });

        // The mentioned (never the author) watch, and hear of it; the creator already watched.
        const watchers = await prisma.pageWatcher.findMany({ where: { pageId: page.id } });
        expect(watchers.map((w) => w.userId).sort()).toEqual([id('olive'), id('mia'), id('vic')].sort());
        await waitFor(async () => (await prisma.notification.count({ where: { type: 'PAGE_MENTIONED', pageId: page.id } })) === 2, 'the bells');
        const bells = await prisma.notification.findMany({ where: { type: 'PAGE_MENTIONED', pageId: page.id } });
        expect(bells.map((b) => b.userId).sort()).toEqual([id('mia'), id('vic')].sort());
        for (const b of bells) {
            expect(b.body).toContain('max mentioned you on "Plans"');
            expect(b.linkUrl).toBe(`/t/${TAG}/pages/${page.id}`);
        }
        expect(await prisma.notificationOutbox.count({ where: { tenantId, type: 'PAGE_MENTIONED' } })).toBe(2);

        const audit = await prisma.auditLog.findMany({ where: { tenantId, entityId: page.id, action: 'PAGE_MENTIONED' } });
        expect(audit).toHaveLength(1);
        expect(audit[0]!.userId).toBe(id('max'));
        expect(JSON.stringify(audit[0])).not.toContain('see ');

        // The node's removal removes the row, by the next store; nobody is told.
        const fragment = a.doc.getXmlFragment('default');
        const para = fragment.get(fragment.length - 1) as Y.XmlElement;
        const miaNode = para.toArray().findIndex((n) => n instanceof Y.XmlElement && n.getAttribute('id') === id('mia'));
        para.delete(miaNode, 1);
        await waitFor(async () => (await prisma.mention.count({ where: { pageId: page.id } })) === 2, 'the removal');
        expect(await prisma.auditLog.count({ where: { tenantId, entityId: page.id, action: 'PAGE_MENTIONS_REMOVED' } })).toBe(1);
        // The chips' authority: the recorded people, read under the page's visibility (Otto, never recorded, is no chip).
        expect(await getPageMentions(people.vic!.ctx, page.id)).toEqual({ mentions: [id('max'), id('vic')].sort() });
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });

    it('refuses an update under a client id another person claimed, and closes its connection', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Claims' });
        const a = connect('max', page.id);
        await waitFor(() => a.provider.isSynced, 'max synced');
        writeRefs(a.doc, [{ node: 'pageLink', id: page.id }]);
        await waitFor(async () => (await prisma.pageContent.findFirst({ where: { pageId: page.id } }))!.stateBytes > 0, 'the store');

        const b = connect('mia', page.id);
        await waitFor(() => b.provider.isSynced, 'mia synced');
        // Mia's client writes as Max's client id: new structs of a client Max claimed.
        b.doc.clientID = a.doc.clientID;
        writeRefs(b.doc, [{ node: 'personMention', id: id('vic') }]);
        await waitFor(() => b.closed()?.reason === 'forbidden', 'the close');
        await new Promise((r) => setTimeout(r, 400));
        expect(await prisma.mention.count({ where: { pageId: page.id } })).toBe(0);
    });

    it('chips and embeds name items: "Mentioned in pages", the refs read and its "No access"', async () => {
        const live = await createWorkItem(people.olive!.ctx, { projectId, typeId, title: 'Live item' });
        const gone = await createWorkItem(people.olive!.ctx, { projectId, typeId, title: 'Gone item' });
        const page = await createPage(people.olive!.ctx, { projectId, title: 'Spec' });
        const hidden = await createPage(people.olive!.ctx, { projectId: null, title: 'Deleted later' });
        for (const target of [page, hidden]) {
            const c = connect('max', target.id);
            await waitFor(() => c.provider.isSynced, 'synced');
            writeRefs(c.doc, [{ node: 'workItemMention', id: live.id }, { node: 'workItemMention', id: 'not-an-item' }], gone.id);
        }
        await waitFor(async () => (await prisma.pageItemMention.count({ where: { tenantId } })) >= 4, 'the item rows');
        const rows = await prisma.pageItemMention.findMany({ where: { pageId: page.id } });
        expect(rows.map((r) => r.workItemId).sort()).toEqual([gone.id, live.id].sort());

        await deletePage(people.olive!.ctx, hidden.id);
        const mentioning = await listPagesMentioningItem(people.vic!.ctx, live.id);
        expect(mentioning).toEqual({ readsPages: true, pages: [expect.objectContaining({ id: page.id, title: 'Spec', projectId })] });

        await deleteWorkItem(people.olive!.ctx, gone.id);
        const otherItem = await createProject(people.otto!.ctx, { teamId: (await createTeam(people.otto!.ctx, { name: 'Elsewhere' })).id, name: 'Other', keyPrefix: 'OTH' });
        const foreign = await createWorkItem(people.otto!.ctx, { projectId: otherItem.id, typeId: (await listWorkItemTypes(people.otto!.ctx))[0]!.id, title: 'Theirs' });
        const { refs } = await getWorkItemRefs(people.vic!.ctx, [live.id, gone.id, 'missing', foreign.id]);
        expect(refs[0]).toMatchObject({ id: live.id, access: 'read', key: expect.stringMatching(/^SPC-\d+$/), title: 'Live item', stateCategory: expect.any(String) });
        for (const r of refs.slice(1)) expect(Object.keys(r).sort()).toEqual(['access', 'id']);
        expect(refs.slice(1).map((r) => r.access)).toEqual(['none', 'none', 'none']);
        await expect(getWorkItemRefs(people.vic!.ctx, Array.from({ length: 101 }, (_, i) => `x${i}`))).rejects.toBeInstanceOf(AppError);
    });

    it('watching: the creator watches; anyone who reads the page may watch or stop', async () => {
        const page = await createPage(people.max!.ctx, { projectId: null, title: 'Watched' });
        expect(await getPageWatch(people.max!.ctx, page.id)).toEqual({ watching: true, watchers: 1 });
        expect(await watchPage(people.vic!.ctx, page.id)).toEqual({ watching: true, watchers: 2 });
        expect(await watchPage(people.vic!.ctx, page.id)).toEqual({ watching: true, watchers: 2 });
        expect(await unwatchPage(people.max!.ctx, page.id)).toEqual({ watching: false, watchers: 1 });
        expect(await prisma.auditLog.count({ where: { tenantId, entityId: page.id, action: { in: ['PAGE_WATCHER_ADDED', 'PAGE_WATCHER_REMOVED'] } } })).toBe(2);
        await expect(watchPage(people.otto!.ctx, page.id)).rejects.toBeInstanceOf(AppError);
    });

    it("page links: chips by title or 'No access', and an item's page link", async () => {
        const page = await createPage(people.olive!.ctx, { projectId, title: 'Design notes' });
        const deleted = await createPage(people.olive!.ctx, { projectId: null, title: 'Old' });
        await deletePage(people.olive!.ctx, deleted.id);
        const theirs = await createPage(people.otto!.ctx, { projectId: null, title: 'Theirs' });
        const { refs } = await getPageRefs(people.vic!.ctx, [page.id, deleted.id, theirs.id]);
        expect(refs).toEqual([
            { id: page.id, access: 'read', title: 'Design notes', projectId },
            { id: deleted.id, access: 'none' },
            { id: theirs.id, access: 'none' },
        ]);

        const item = await createWorkItem(people.olive!.ctx, { projectId, typeId, title: 'Linked' });
        const link = await addWorkItemLink(people.max!.ctx, item.id, { type: 'PAGE', location: page.id });
        expect(link).toMatchObject({ type: 'PAGE', location: page.id, title: 'Design notes', access: 'read' });
        // Twice is one link.
        await addWorkItemLink(people.max!.ctx, item.id, { type: 'PAGE', location: page.id });
        await expect(addWorkItemLink(people.max!.ctx, item.id, { type: 'PAGE', location: theirs.id })).rejects.toMatchObject({ status: 404 });
        await expect(addWorkItemLink(people.max!.ctx, item.id, { type: 'PAGE', location: deleted.id })).rejects.toMatchObject({ status: 404 });
        const links = await listWorkItemLinks(people.vic!.ctx, item.id);
        expect(links).toEqual([expect.objectContaining({ type: 'PAGE', title: 'Design notes', access: 'read' })]);
        // Renamed: the link shows the current title; deleted: "No access" with no title.
        await prisma.page.update({ where: { id: page.id }, data: { title: 'Design notes v2' } });
        expect((await listWorkItemLinks(people.vic!.ctx, item.id))[0]).toMatchObject({ title: 'Design notes v2', access: 'read' });
        await deletePage(people.olive!.ctx, page.id);
        expect((await listWorkItemLinks(people.vic!.ctx, item.id))[0]).toMatchObject({ title: null, access: 'none' });
    });

    it('PageWatcher and PageItemMention are isolated between two workspaces', async () => {
        const ours = await createPage(people.olive!.ctx, { projectId, title: 'Ours' });
        const item = await createWorkItem(people.olive!.ctx, { projectId, typeId, title: 'Named' });
        await prisma.pageItemMention.create({ data: { tenantId, pageId: ours.id, workItemId: item.id } });
        await runInTenantContext(people.otto!.ctx, async (db) => {
            expect(await db.pageWatcher.findMany({ where: { pageId: ours.id } })).toEqual([]);
            expect(await db.pageItemMention.findMany({ where: { pageId: ours.id } })).toEqual([]);
            expect((await db.pageWatcher.deleteMany({ where: { pageId: ours.id } })).count).toBe(0);
            expect((await db.pageItemMention.deleteMany({ where: { workItemId: item.id } })).count).toBe(0);
            await expect(db.pageWatcher.create({ data: { tenantId, pageId: ours.id, userId: id('otto') } })).rejects.toThrow();
            await expect(db.pageItemMention.create({ data: { tenantId, pageId: ours.id, workItemId: item.id } })).rejects.toThrow();
        });
        await runInTenantContext(people.olive!.ctx, async (db) => {
            expect(await db.pageWatcher.count({ where: { pageId: ours.id } })).toBe(1);
            expect(await db.pageItemMention.count({ where: { pageId: ours.id } })).toBe(1);
        });
        // "Mentioned in pages" from the other workspace: the item is absent there.
        await expect(listPagesMentioningItem(people.otto!.ctx, item.id)).rejects.toMatchObject({ status: 404 });
    });
});
