/**
 * Comments on pages against a real Postgres (sub-phase 4.1d; docs/pages.md,
 * "Comments"; owner decisions 53, 129, 130, 355, 356 and 364).
 *
 *   - a comment is stored as its sanitised document and projection, both
 *     encrypted at rest; a document the item-text set does not know is a 400
 *     naming the path; an empty one is refused;
 *   - replies are one level deep (usecase and trigger), on the same page (FK);
 *     anchors only on a root of a text page, the shape CHECKed; resolving and
 *     reopening a root by anyone who may comment, never a reply;
 *   - the author edits; the author or an admin deletes (an admin's audited
 *     `COMMENT_MODERATED`), a root with its replies; anyone else is refused
 *     with an audited 403;
 *   - mentions are recorded for the people the document names who may read the
 *     page, an edit records the added and removes the dropped; the commenter and
 *     the mentioned watch; `PAGE_COMMENTED` rings the other watchers who may
 *     read the page, never the author, never the text;
 *   - an archived project's pages take no comment (409); a deleted page's are
 *     a 404; item comments are untouched by page comments' reads;
 *   - a page comment is isolated between two workspaces, and the audit chain
 *     holds.
 */
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import { createPage, deletePage } from '@/app-layer/usecases/page';
import { addPageComment, deletePageComment, editPageComment, listPageComments, resolvePageComment } from '@/app-layer/usecases/page-comment';
import { createProject, setProjectArchived } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { AppError } from '@/lib/errors/types';
import type { ItemTextNode } from '@/lib/pages/item-text';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `pcm${Date.now().toString(36)}`;

function doc(...inline: ItemTextNode[]) {
    return { type: 'doc', content: [{ type: 'paragraph', content: inline }] };
}
const text = (t: string): ItemTextNode => ({ type: 'text', text: t });
const mention = (id: string): ItemTextNode => ({ type: 'personMention', attrs: { id } });

async function refusal(p: Promise<unknown>): Promise<{ status: number; reason?: string; path?: string }> {
    try {
        await p;
    } catch (err) {
        if (err instanceof AppError) {
            const details = (err.details ?? {}) as { reason?: string; path?: string };
            return { status: err.status, reason: details.reason, path: details.path };
        }
        throw err;
    }
    throw new Error('expected a refusal');
}

describeFn('page comments (4.1d)', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let otherTenantId = '';
    let projectId = '';
    const people: Record<string, RequestContext> = {};

    async function person(tid: string, slug: string, role: 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER', name: string) {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId: tid, userId: u.id, role } });
        people[name] = makeRequestContext(role, { tenantId: tid, userId: u.id, tenantSlug: slug, requestId: `${TAG}-${name}` });
        return people[name]!;
    }
    const id = (name: string) => people[name]!.userId;

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        otherTenantId = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        await person(tenantId, TAG, 'OWNER', 'olive');
        await person(tenantId, TAG, 'ADMIN', 'ada');
        await person(tenantId, TAG, 'MEMBER', 'max');
        await person(tenantId, TAG, 'MEMBER', 'mia');
        await person(tenantId, TAG, 'VIEWER', 'vic');
        await person(otherTenantId, `${TAG}b`, 'OWNER', 'otto');
        const teamId = (await createTeam(people.olive!, { name: 'Core' })).id;
        projectId = (await createProject(people.olive!, { teamId, name: 'Specs', keyPrefix: 'SPC' })).id;
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    it('stores the sanitised document and its projection, encrypted, and reads them back', async () => {
        const page = await createPage(people.olive!, { projectId: null, title: 'Plans' });
        const c = await addPageComment(people.max!, page.id, {
            body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ship <b>it</b>', marks: [{ type: 'italic' }, { type: 'bold' }] }] }] },
        });
        // Marks stored in the schema's rank order; the tag stripped from the text.
        expect(c.body).toEqual({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ship it', marks: [{ type: 'bold' }, { type: 'italic' }] }] }] });
        const raw = await prisma.comment.findUniqueOrThrow({ where: { id: c.id } });
        expect(raw.workItemId).toBeNull();
        expect(raw.pageId).toBe(page.id);
        expect(raw.body.startsWith('v2:')).toBe(true);
        expect(raw.bodyJson!.startsWith('v2:')).toBe(true);
        const list = await listPageComments(people.vic!, page.id);
        expect(list).toMatchObject({ truncated: false, mayComment: false, anchors: true });
        expect(list.comments.map((x) => x.id)).toEqual([c.id]);
        expect(list.comments[0]!.body).toEqual(c.body);
        // The plain-text projection is what `Comment.body` holds.
        const decrypted = await runInTenantContext(people.olive!, (db) => db.comment.findUniqueOrThrow({ where: { id: c.id }, select: { body: true } }));
        expect(decrypted.body).toBe('Ship it');
    });

    it('refuses a document the item-text set does not know, naming the path, and an empty one', async () => {
        const page = await createPage(people.olive!, { projectId: null, title: 'Refusals' });
        expect(await refusal(addPageComment(people.max!, page.id, { body: { type: 'doc', content: [{ type: 'table', content: [] }] } }))).toEqual({
            status: 400,
            reason: 'RICH_TEXT_INVALID',
            path: 'content[0]',
        });
        expect(
            await refusal(addPageComment(people.max!, page.id, { body: doc({ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }) })),
        ).toMatchObject({ status: 400, reason: 'RICH_TEXT_INVALID', path: 'content[0].content[0].marks[0].attrs.href' });
        expect(await refusal(addPageComment(people.max!, page.id, { body: doc(text('   ')) }))).toMatchObject({ status: 400, reason: 'COMMENT_EMPTY' });
        expect(await refusal(addPageComment(people.max!, page.id, { body: '  \n ' }))).toMatchObject({ status: 400, reason: 'COMMENT_EMPTY' });
        // Since 4.1g a plain string is accepted, converted by its lines (decision 372).
        const plain = await addPageComment(people.max!, page.id, { body: 'Plain\n\nstring' });
        expect(plain.body).toEqual({ type: 'doc', content: [{ type: 'paragraph', content: [text('Plain')] }, { type: 'paragraph', content: [text('string')] }] });
        // Only the plain string was stored; every refused document left nothing.
        expect(await prisma.comment.count({ where: { pageId: page.id } })).toBe(1);
    });

    it('takes replies one level deep, anchors on a root of a text page only, and resolves roots', async () => {
        const page = await createPage(people.olive!, { projectId: null, title: 'Threads' });
        const anchor = { from: 'AQIDBA==', to: 'BQYHCA==' };
        const root = await addPageComment(people.max!, page.id, { body: doc(text('root')), anchor });
        expect(root.anchor).toEqual(anchor);
        const reply = await addPageComment(people.mia!, page.id, { body: doc(text('reply')), parentCommentId: root.id });
        expect(reply).toMatchObject({ parentCommentId: root.id, anchor: null });
        expect(await refusal(addPageComment(people.mia!, page.id, { body: doc(text('deeper')), parentCommentId: reply.id }))).toMatchObject({
            status: 400,
            reason: 'REPLY_TO_REPLY',
        });
        // The trigger holds the rule for any writer, and the FK keeps a reply on its root's page.
        const other = await createPage(people.olive!, { projectId: null, title: 'Elsewhere' });
        await expect(
            prisma.comment.create({ data: { tenantId, pageId: page.id, parentCommentId: reply.id, authorUserId: id('max'), body: 'x', bodyJson: '{}' } }),
        ).rejects.toThrow(/COMMENT_REPLY_TO_REPLY/);
        await expect(
            prisma.comment.create({ data: { tenantId, pageId: other.id, parentCommentId: root.id, authorUserId: id('max'), body: 'x', bodyJson: '{}' } }),
        ).rejects.toThrow();
        // A page comment without its document, an anchor's half alone, a resolved reply: CHECKs.
        await expect(prisma.comment.create({ data: { tenantId, pageId: page.id, authorUserId: id('max'), body: 'x' } })).rejects.toThrow();
        await expect(prisma.comment.create({ data: { tenantId, pageId: page.id, authorUserId: id('max'), body: 'x', bodyJson: '{}', anchorFrom: 'AQ==' } })).rejects.toThrow();
        await expect(
            prisma.comment.create({ data: { tenantId, pageId: page.id, authorUserId: id('max'), body: 'x', bodyJson: '{}', anchorFrom: 'not base64!', anchorTo: 'AQ==' } }),
        ).rejects.toThrow();
        await expect(prisma.comment.update({ where: { id: reply.id }, data: { resolvedAt: new Date(), resolvedByUserId: id('max') } })).rejects.toThrow();

        // A canvas takes whole-page comments only.
        const canvas = await createPage(people.olive!, { projectId: null, title: 'Board', kind: 'CANVAS' });
        expect(await refusal(addPageComment(people.max!, canvas.id, { body: doc(text('here')), anchor }))).toMatchObject({ status: 400, reason: 'ANCHOR_NOT_TEXT' });
        expect((await listPageComments(people.max!, canvas.id)).anchors).toBe(false);
        await addPageComment(people.max!, canvas.id, { body: doc(text('on the whole canvas')) });

        // Anyone who may comment resolves and reopens a root; a reply is refused; repeats change nothing.
        const resolved = await resolvePageComment(people.mia!, page.id, root.id, true);
        expect(resolved).toMatchObject({ resolvedByUserId: id('mia') });
        expect(resolved.resolvedAt).not.toBeNull();
        await resolvePageComment(people.mia!, page.id, root.id, true);
        expect(await refusal(resolvePageComment(people.mia!, page.id, reply.id, true))).toMatchObject({ status: 400, reason: 'RESOLVE_REPLY' });
        const reopened = await resolvePageComment(people.max!, page.id, root.id, false);
        expect(reopened).toMatchObject({ resolvedAt: null, resolvedByUserId: null });
        const actions = await prisma.auditLog.findMany({ where: { tenantId, entityId: root.id, action: { in: ['PAGE_COMMENT_RESOLVED', 'PAGE_COMMENT_REOPENED'] } } });
        expect(actions.map((a) => a.action).sort()).toEqual(['PAGE_COMMENT_REOPENED', 'PAGE_COMMENT_RESOLVED']);
        // A Viewer may not comment.
        expect(await refusal(addPageComment(people.vic!, page.id, { body: doc(text('no')) }))).toMatchObject({ status: 403 });
    });

    it('lets the author edit, the author or an admin delete (a root with its replies), and audits anyone else\'s refusal', async () => {
        const page = await createPage(people.olive!, { projectId: null, title: 'Edits' });
        const root = await addPageComment(people.max!, page.id, { body: doc(text('first')) });
        const reply = await addPageComment(people.mia!, page.id, { body: doc(text('second')), parentCommentId: root.id });

        expect(await refusal(editPageComment(people.ada!, page.id, root.id, { body: doc(text('not mine')) }))).toMatchObject({ status: 403 });
        expect(await prisma.auditLog.count({ where: { tenantId, entityId: root.id, action: 'AUTHZ_DENIED' } })).toBe(1);
        const edited = await editPageComment(people.max!, page.id, root.id, { body: doc(text('first, edited')) });
        expect(edited.editedAt).not.toBeNull();
        expect(edited.body).toEqual(doc(text('first, edited')));

        expect(await refusal(deletePageComment(people.mia!, page.id, root.id))).toMatchObject({ status: 403 });
        // An admin moderates; the root takes its reply with it.
        expect(await deletePageComment(people.ada!, page.id, root.id)).toEqual({ deleted: true, basis: 'moderation', replies: 1 });
        const rows = await prisma.comment.findMany({ where: { id: { in: [root.id, reply.id] } } });
        for (const r of rows) expect(r.deletedAt).not.toBeNull();
        expect(await prisma.auditLog.count({ where: { tenantId, entityId: root.id, action: 'COMMENT_MODERATED' } })).toBe(1);
        expect((await listPageComments(people.max!, page.id)).comments).toEqual([]);
        expect(await refusal(editPageComment(people.max!, page.id, root.id, { body: doc(text('gone')) }))).toMatchObject({ status: 404 });
        expect(await refusal(addPageComment(people.mia!, page.id, { body: doc(text('late')), parentCommentId: root.id }))).toMatchObject({ status: 404 });

        // The author deletes a reply alone.
        const root2 = await addPageComment(people.max!, page.id, { body: doc(text('again')) });
        const reply2 = await addPageComment(people.mia!, page.id, { body: doc(text('mine')), parentCommentId: root2.id });
        expect(await deletePageComment(people.mia!, page.id, reply2.id)).toEqual({ deleted: true, basis: 'author', replies: 0 });
        expect((await listPageComments(people.max!, page.id)).comments.map((c) => c.id)).toEqual([root2.id]);
    });

    it('records mentions, makes the commenter and the mentioned watchers, and rings the other watchers without the text', async () => {
        const page = await createPage(people.olive!, { projectId, title: 'Rollout' });
        // Olive created the page and watches it. Max mentions Mia, Vic and Otto (another workspace).
        const c = await addPageComment(people.max!, page.id, { body: doc(text('please read, '), mention(id('mia')), mention(id('vic')), mention(id('otto'))) });
        expect(c.mentions).toEqual([id('mia'), id('vic')].sort());
        const rows = await prisma.mention.findMany({ where: { commentId: c.id } });
        for (const r of rows) expect(r).toMatchObject({ pageId: page.id, workItemId: null, mentionedById: id('max'), tenantId });
        const watchers = (await prisma.pageWatcher.findMany({ where: { pageId: page.id } })).map((w) => w.userId).sort();
        expect(watchers).toEqual([id('olive'), id('max'), id('mia'), id('vic')].sort());

        // The mentioned hear of it as a mention; Olive, a watcher, as a comment; Max, the author, hears nothing.
        const mentionBells = await prisma.notification.findMany({ where: { type: 'PAGE_MENTIONED', pageId: page.id } });
        expect(mentionBells.map((b) => b.userId).sort()).toEqual([id('mia'), id('vic')].sort());
        const commentBells = await prisma.notification.findMany({ where: { type: 'PAGE_COMMENTED', pageId: page.id } });
        expect(commentBells.map((b) => b.userId)).toEqual([id('olive')]);
        expect(commentBells[0]!.body).toBe('max commented on "Rollout".');
        expect(commentBells[0]!.linkUrl).toBe(`/t/${TAG}/pages/${page.id}?comment=${c.id}`);
        // No immediate email for a comment (decision 364).
        expect(await prisma.notificationOutbox.count({ where: { tenantId, type: { notIn: ['PAGE_MENTIONED'] }, dedupeKey: { contains: page.id } } })).toBe(0);

        // A reply by Mia rings Olive, Max and Vic (watchers), never Mia; its text is never in a bell.
        const r = await addPageComment(people.mia!, page.id, { body: doc(text('secret words')), parentCommentId: c.id });
        const replyBells = await prisma.notification.findMany({ where: { type: 'PAGE_COMMENTED', pageId: page.id, dedupeKey: { contains: r.id } } });
        expect(replyBells.map((b) => b.userId).sort()).toEqual([id('olive'), id('max'), id('vic')].sort());
        for (const b of replyBells) expect(b.body).toBe('mia replied to a comment on "Rollout".');
        const all = await prisma.notification.findMany({ where: { pageId: page.id } });
        expect(JSON.stringify(all)).not.toContain('secret words');

        // An edit records the added and removes the dropped; only the added hear of it.
        await editPageComment(people.max!, page.id, c.id, { body: doc(text('please read, '), mention(id('mia')), mention(id('ada'))) });
        expect((await prisma.mention.findMany({ where: { commentId: c.id } })).map((m) => m.mentionedUserId).sort()).toEqual([id('ada'), id('mia')].sort());
        expect((await prisma.notification.findMany({ where: { type: 'PAGE_MENTIONED', pageId: page.id } })).map((b) => b.userId).sort()).toEqual(
            [id('ada'), id('mia'), id('vic')].sort(),
        );
        const audit = await prisma.auditLog.findMany({ where: { tenantId, entityId: page.id, action: { in: ['PAGE_MENTIONED', 'PAGE_MENTIONS_REMOVED'] } } });
        expect(JSON.stringify(audit)).not.toContain('please read');
        // A deleted comment mentions nobody.
        await deletePageComment(people.max!, page.id, c.id);
        expect(await prisma.mention.count({ where: { commentId: { in: [c.id, r.id] } } })).toBe(0);
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });

    it('refuses comments on an archived project\'s pages and reads a deleted page\'s as absent', async () => {
        const page = await createPage(people.olive!, { projectId, title: 'Frozen' });
        const c = await addPageComment(people.max!, page.id, { body: doc(text('before')) });
        await setProjectArchived(people.olive!, projectId, true);
        try {
            expect(await refusal(addPageComment(people.max!, page.id, { body: doc(text('after')) }))).toMatchObject({ status: 409, reason: 'PROJECT_ARCHIVED' });
            expect(await refusal(resolvePageComment(people.max!, page.id, c.id, true))).toMatchObject({ status: 409, reason: 'PROJECT_ARCHIVED' });
            const read = await listPageComments(people.max!, page.id);
            expect(read.mayComment).toBe(false);
            expect(read.comments.map((x) => x.id)).toEqual([c.id]);
        } finally {
            await setProjectArchived(people.olive!, projectId, false);
        }
        const gone = await createPage(people.olive!, { projectId: null, title: 'Gone' });
        await addPageComment(people.max!, gone.id, { body: doc(text('x')) });
        await deletePage(people.olive!, gone.id);
        expect(await refusal(listPageComments(people.max!, gone.id))).toMatchObject({ status: 404 });
        expect(await refusal(addPageComment(people.max!, gone.id, { body: doc(text('y')) }))).toMatchObject({ status: 404 });
    });

    it('isolates a page comment between two workspaces', async () => {
        const page = await createPage(people.olive!, { projectId: null, title: 'Ours' });
        const c = await addPageComment(people.max!, page.id, { body: doc(text('ours')) });
        expect(await refusal(listPageComments(people.otto!, page.id))).toMatchObject({ status: 404 });
        expect(await refusal(addPageComment(people.otto!, page.id, { body: doc(text('theirs')) }))).toMatchObject({ status: 404 });
        const seen = await runInTenantContext(people.otto!, (db) => db.comment.findMany({ where: { id: c.id } }));
        expect(seen).toEqual([]);
        const theirs = await runInTenantContext(people.otto!, (db) => db.comment.count({ where: { pageId: page.id } }));
        expect(theirs).toBe(0);
        // A write under the other workspace's context cannot name our page.
        await expect(
            runInTenantContext(people.otto!, (db) => db.comment.create({ data: { tenantId: otherTenantId, pageId: page.id, authorUserId: id('otto'), body: 'x', bodyJson: '{}' } })),
        ).rejects.toThrow();
        expect((await verifyAuditChain(otherTenantId)).valid).toBe(true);
    });
});
