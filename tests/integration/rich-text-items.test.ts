/**
 * Rich text in work items against a real Postgres (sub-phase 4.1g; owner
 * decisions 340 and 368 to 374; docs/work-items.md, "Rich text (4.1g)"):
 *
 *   - a description and a comment are stored as an item-text document
 *     (encrypted, `v2:`) beside their plain-text projection, written together;
 *     the reads answer the document;
 *   - a request may send a document or a plain string (decision 372); a
 *     person's string names people by its tokens (decision 374), a machine's
 *     names nobody; a document names people by its mention nodes, recorded
 *     for a person's write only;
 *   - a forged document is 400 `RICH_TEXT_INVALID` and writes nothing;
 *   - a row the previous image wrote during the roll (other words in the text
 *     column, the old document beside it) is read from its text;
 *   - the conversion (decision 373) turns stored text into documents, a token
 *     a mention node only where a `Mention` row names the person, deleted
 *     rows too, without a version, an `updatedAt`, a mention or an audit
 *     entry per row, keeping each search vector's time, with one counts-only
 *     `RICH_TEXT_CONVERTED`; a second run finds nothing and writes nothing.
 *   - the covering index of decision 499 holds the project and the team as
 *     INCLUDE columns, never as key columns.
 *
 * Written fresh for Islestone.
 */
import type { PrismaClient } from '@prisma/client';

import { buildTenantSystemJobContext } from '@/app-layer/context-system';
import type { RequestContext } from '@/app-layer/types';
import { ItemTextConversionRepository } from '@/app-layer/repositories/ItemTextConversionRepository';
import { WorkItemRepository } from '@/app-layer/repositories/WorkItemRepository';
import { convertItemTexts } from '@/app-layer/usecases/item-text-conversion';
import { createProject } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItem, deleteWorkItem, getWorkItem, updateWorkItem } from '@/app-layer/usecases/work-item';
import { addComment, editComment, listComments } from '@/app-layer/usecases/work-item-collab';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import type { ItemTextDocument } from '@/lib/pages/item-text';
import { tenantFieldEncrypter } from '@/lib/security/tenant-field-encryption';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `rtx${Date.now().toString(36)}`;

const doc = (...content: unknown[]): ItemTextDocument => ({ type: 'doc', content }) as ItemTextDocument;
const para = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, marks?: unknown[]) => (marks ? { type: 'text', text, marks } : { type: 'text', text });
const person = (id: string) => ({ type: 'personMention', attrs: { id } });

describeFn('rich text in work items (4.1g)', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let owner: RequestContext;
    let member: RequestContext;
    let machine: RequestContext;
    let projectId = '';
    let typeId = '';

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        const mk = async (role: 'OWNER' | 'MEMBER', n: string) => {
            const u = await prisma.user.create({ data: { email: `${n}-${TAG}@example.test`, name: n } });
            await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
            return makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${n}` });
        };
        owner = await mk('OWNER', 'Olive');
        member = await mk('MEMBER', 'Max');
        // A job: a machine's write (decision 129). A person's own API key is
        // not one since 5.2b: it writes as its person (tests/integration/api-v1-writes.test.ts).
        machine = { ...owner, actorType: 'JOB' };
        const team = await createTeam(owner, { name: 'Core' });
        projectId = (await createProject(owner, { teamId: team.id, name: 'Support', keyPrefix: 'RTX' })).id;
        typeId = (await listWorkItemTypes(owner))[0]!.id;
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    const raw = (id: string) =>
        prisma.$queryRaw<Array<{ description: string | null; descriptionJson: string | null; version: number; updatedAt: Date }>>`
            SELECT "description", "descriptionJson", "version", "updatedAt" FROM "WorkItem" WHERE "id" = ${id}`.then((r) => r[0]!);
    const descriptionMentions = (workItemId: string) =>
        prisma.mention.findMany({ where: { tenantId, workItemId, commentId: null }, select: { mentionedUserId: true } }).then((r) => r.map((m) => m.mentionedUserId).sort());

    it('the covering index (decision 499) is in the catalogue with its INCLUDE columns, not as key columns', async () => {
        const [row] = await prisma.$queryRaw<Array<{ def: string }>>`
            SELECT indexdef::text AS def FROM pg_indexes WHERE indexname = 'WorkItem_tenantId_id_covering'`;
        expect(row?.def).toMatch(/\("tenantId", id\) INCLUDE \("projectId", "teamId"\)$/);
    });

    describe('writes and reads', () => {
        it('stores a document beside its projection, both encrypted, and reads the document back', async () => {
            const description = doc(para(t('Ship it '), t('today', [{ type: 'bold' }]), t(', '), person(member.userId)), { type: 'bulletList', content: [{ type: 'listItem', content: [para(t('one'))] }] });
            const item = await createWorkItem(owner, { projectId, typeId, title: 'Documents', description });
            const stored = await raw(item.id);
            expect(stored.description).toMatch(/^v2:/);
            expect(stored.descriptionJson).toMatch(/^v2:/);
            const read = await getWorkItem(owner, item.id);
            expect(read.description).toEqual(description);
            expect(read.descriptionMentions).toEqual([member.userId]);
            expect(await descriptionMentions(item.id)).toEqual([member.userId]);
            // The list's row carries neither column (toWorkItemDto).
            expect(item as unknown as Record<string, unknown>).not.toHaveProperty('descriptionJson');
        });

        it("accepts a person's plain string for good: lines become paragraphs and its tokens mention (decisions 372, 374)", async () => {
            const item = await createWorkItem(owner, { projectId, typeId, title: 'String', description: `Ask <@${member.userId}>\n\nThen ship` });
            const read = await getWorkItem(owner, item.id);
            expect(read.description).toEqual(doc(para(t('Ask '), person(member.userId)), para(t('Then ship'))));
            expect(await descriptionMentions(item.id)).toEqual([member.userId]);
        });

        it("records nobody for a machine's string or document (decision 129)", async () => {
            const fromString = await createWorkItem(machine, { projectId, typeId, title: 'Key string', description: `Ask <@${member.userId}>` });
            expect((await getWorkItem(owner, fromString.id)).description).toEqual(doc(para(t(`Ask <@${member.userId}>`))));
            expect(await descriptionMentions(fromString.id)).toEqual([]);
            const fromDoc = await createWorkItem(machine, { projectId, typeId, title: 'Key doc', description: doc(para(person(member.userId))) });
            expect(await descriptionMentions(fromDoc.id)).toEqual([]);
        });

        it('refuses a forged document with RICH_TEXT_INVALID and writes nothing', async () => {
            const item = await createWorkItem(owner, { projectId, typeId, title: 'Forged', description: 'Safe' });
            const before = await raw(item.id);
            const forged = [
                doc(para(t('x', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]))),
                doc({ type: 'iframe', attrs: { src: 'https://evil.example' } }),
                doc(para({ type: 'personMention', attrs: { id: 'agent:a1' } })),
                doc(...Array.from({ length: 30_000 }, () => para(t('x')))),
            ];
            for (const description of forged) {
                await expect(updateWorkItem(owner, item.id, { description }, before.version)).rejects.toMatchObject({ details: { reason: 'RICH_TEXT_INVALID' } });
            }
            expect(await raw(item.id)).toEqual(before);
        });

        it('comments: a document or a string, read back as documents, mentions from nodes', async () => {
            const item = await createWorkItem(owner, { projectId, typeId, title: 'Comments' });
            const a = await addComment(owner, item.id, { body: doc(para(t('Look, '), person(member.userId))) });
            expect(a.mentions).toEqual([member.userId]);
            await addComment(member, item.id, { body: 'Plain\nstring' });
            const page = await listComments(owner, item.id);
            const bodies = page.items.map((c) => c.body);
            expect(bodies).toContainEqual(doc(para(t('Look, '), person(member.userId))));
            expect(bodies).toContainEqual(doc(para(t('Plain'), { type: 'hardBreak' }, t('string'))));
            const edited = await editComment(owner, item.id, a.id, { body: doc(para(t('Edited'))) });
            expect(edited.body).toEqual(doc(para(t('Edited'))));
            const rows = await prisma.$queryRaw<Array<{ body: string; bodyJson: string }>>`SELECT "body", "bodyJson" FROM "Comment" WHERE "id" = ${a.id}`;
            expect(rows[0]!.body).toMatch(/^v2:/);
            expect(rows[0]!.bodyJson).toMatch(/^v2:/);
            expect(await prisma.mention.count({ where: { tenantId, commentId: a.id } })).toBe(0);
        });

        it('reads a row the previous image wrote during the roll from its text', async () => {
            const item = await createWorkItem(owner, { projectId, typeId, title: 'Roll', description: doc(para(t('New image wrote this'))) });
            // The previous image knows only the text column: it writes other words and leaves the document.
            await runInTenantContext(owner, (db) => db.workItem.update({ where: { id: item.id }, data: { description: 'Old image wrote this' } }));
            const read = await getWorkItem(owner, item.id);
            expect(read.description).toEqual(doc(para(t('Old image wrote this'))));
        });
    });

    describe('the conversion (decision 373)', () => {
        let liveId = '';
        let deletedId = '';
        let commentId = '';
        let system: RequestContext;

        beforeAll(async () => {
            system = await buildTenantSystemJobContext({ tenantId, tenantSlug: TAG, job: 'rich-text-conversion' });
            // Converted already: leave every earlier row out of the counts below.
            await convertItemTexts(system);
            const live = await createWorkItem(owner, { projectId, typeId, title: 'Legacy', description: `Over to <@${member.userId}> and <@${owner.userId}x>\nline two  \n\n\n\nlast` });
            liveId = live.id;
            const gone = await createWorkItem(owner, { projectId, typeId, title: 'Legacy deleted', description: 'Deleted text' });
            deletedId = gone.id;
            await deleteWorkItem(owner, deletedId);
            commentId = (await addComment(owner, liveId, { body: `Thanks <@${member.userId}>` })).id;
            // As the previous image stored them: the text alone.
            await prisma.$executeRaw`UPDATE "WorkItem" SET "descriptionJson" = NULL WHERE "id" IN (${liveId}, ${deletedId})`;
            await prisma.$executeRaw`UPDATE "Comment" SET "bodyJson" = NULL WHERE "id" = ${commentId}`;
        });

        it('converts the stored text, a token a mention only where a Mention row names the person, and changes no version or time', async () => {
            const before = await raw(liveId);
            const vectorBefore = await prisma.searchVector.findFirst({ where: { tenantId, workItemId: liveId, commentId: null }, select: { updatedAt: true } });
            const auditBefore = await prisma.auditLog.count({ where: { tenantId } });
            const mentionsBefore = await prisma.mention.count({ where: { tenantId } });

            const result = await convertItemTexts(system);
            expect(result).toEqual({ descriptions: 2, comments: 1, templates: 0, complete: true });

            const after = await raw(liveId);
            expect(after.descriptionJson).toMatch(/^v2:/);
            expect(after.version).toBe(before.version);
            expect(after.updatedAt).toEqual(before.updatedAt);
            const read = await getWorkItem(owner, liveId);
            expect(read.description).toEqual(
                doc(para(t('Over to '), person(member.userId), t(` and <@${owner.userId}x>`), { type: 'hardBreak' }, t('line two')), para(t('last'))),
            );
            // The text column now holds the projection (the normalisation dropped whitespace only).
            const text = await runInTenantContext(owner, (db) => db.workItem.findUnique({ where: { id: liveId }, select: { description: true } }));
            expect(text!.description).toBe(`Over to <@${member.userId}> and <@${owner.userId}x>\nline two\n\nlast`);
            // Deleted rows too, so a restore needs nothing.
            expect((await raw(deletedId)).descriptionJson).toMatch(/^v2:/);
            const comment = await prisma.$queryRaw<Array<{ bodyJson: string | null }>>`SELECT "bodyJson" FROM "Comment" WHERE "id" = ${commentId}`;
            expect(comment[0]!.bodyJson).toMatch(/^v2:/);
            expect((await listComments(owner, liveId)).items.find((c) => c.id === commentId)!.body).toEqual(doc(para(t('Thanks '), person(member.userId))));

            // Not an edit: no mention recorded, the vector's time kept, one counts-only audit entry.
            expect(await prisma.mention.count({ where: { tenantId } })).toBe(mentionsBefore);
            const vectorAfter = await prisma.searchVector.findFirst({ where: { tenantId, workItemId: liveId, commentId: null }, select: { updatedAt: true } });
            expect(vectorAfter!.updatedAt).toEqual(vectorBefore!.updatedAt);
            const entries = await prisma.auditLog.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' }, skip: auditBefore });
            expect(entries.map((e) => e.action)).toEqual(['RICH_TEXT_CONVERTED']);
            expect(entries[0]!.detailsJson).toMatchObject({ descriptions: 2, comments: 1, templates: 0, complete: true });
            expect(JSON.stringify(entries[0])).not.toContain('Over to');
            expect((await verifyAuditChain(tenantId)).valid).toBe(true);
        });

        it('finds nothing the second time and writes nothing', async () => {
            const auditBefore = await prisma.auditLog.count({ where: { tenantId } });
            expect(await convertItemTexts(system)).toEqual({ descriptions: 0, comments: 0, templates: 0, complete: true });
            expect(await prisma.auditLog.count({ where: { tenantId } })).toBe(auditBefore);
        });

        it('writes a row only while it still holds the ciphertext its page read (a person or a rotation in between wins)', async () => {
            const item = await createWorkItem(owner, { projectId, typeId, title: 'Race', description: 'Original' });
            await prisma.$executeRaw`UPDATE "WorkItem" SET "descriptionJson" = NULL WHERE "id" = ${item.id}`;
            const encrypt = await tenantFieldEncrypter(tenantId);
            const written = await runInTenantContext(system, async (db) => {
                const locked = await WorkItemRepository.lockForWrite(db, system, [item.id]);
                const json = JSON.stringify(doc(para(t('Original'))));
                const stale = await ItemTextConversionRepository.writeDescriptions(db, system, locked, [{ id: item.id, cipher: 'v2:not-what-is-stored', json, text: null }], encrypt);
                const [row] = await ItemTextConversionRepository.descriptions(db, system, locked);
                const current = await ItemTextConversionRepository.writeDescriptions(db, system, locked, [{ id: item.id, cipher: row!.cipher, json, text: null }], encrypt);
                return { stale, current };
            });
            expect(written).toEqual({ stale: [], current: [item.id] });
            expect((await getWorkItem(owner, item.id)).description).toEqual(doc(para(t('Original'))));
        });
    });
});
