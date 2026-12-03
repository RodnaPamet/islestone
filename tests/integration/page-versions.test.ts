/**
 * Page versions, the Markdown export and the print view against a real
 * Postgres and the collaboration server in this process (sub-phase 4.1e;
 * docs/pages.md, "Versions" and "Export and print"; ADR 0015 §4; owner
 * decisions 348 to 350, 361 and 365):
 *
 *   - a save goes through the server's private port and records the live
 *     document, named, with its creator and contributors; a restore records
 *     what the page held as a before-restore version, then replaces the live
 *     document, which an open editor sees and the next store keeps;
 *   - the store path's quiet and hourly versions, dated as the rule says;
 *   - who may: a viewer reads and exports but neither saves nor restores, a
 *     canvas is refused, another workspace's page and version are 404;
 *   - the audit names ids, never text; the export and the print view are
 *     audited by format;
 *   - the table: write-once (every change refused but the key rotations'
 *     re-wrap, every delete but an automatic version's), two-tenant
 *     isolation as app_user;
 *   - the compaction: automatic versions thinned, saved ones kept, counted
 *     once, idempotent.
 */
import type { PrismaClient } from '@prisma/client';
import * as Y from 'yjs';

import { processPageVersionCompaction } from '@/app-layer/jobs/page-version-compaction';
import type { RequestContext } from '@/app-layer/types';
import { createPage } from '@/app-layer/usecases/page';
import { mintCollaborationToken, storePageContent } from '@/app-layer/usecases/page-collaboration';
import { exportPageMarkdown, getPageVersionContent, listPageVersions, printPage, restorePageVersion, savePageVersion } from '@/app-layer/usecases/page-version';
import { createCollabServer, type CollabServer } from '@/collab/server';
import { createInternalServer } from '@/collab/internal-server';
import { verifyAuditChain } from '@/lib/audit';
import { pageDocumentName } from '@/lib/collab/token';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { connectClient, paragraphs, typeParagraph, waitFor, type CollabClient } from '../helpers/collab-client';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `pv${Date.now().toString(36)}`;
const ORIGIN = 'http://app.versions.test';

describeFn('page versions, export and print', () => {
    let prisma: PrismaClient;
    let collab: CollabServer;
    let internal: ReturnType<typeof createInternalServer>;
    let url = '';
    let tenantId = '';
    let otherTenantId = '';
    const savedInternalUrl = process.env.COLLAB_INTERNAL_URL;
    const people: Record<string, { ctx: RequestContext; session: { userSessionId: string; sessionVersion: number } }> = {};
    const clients: CollabClient[] = [];

    async function person(tid: string, role: 'OWNER' | 'MEMBER' | 'VIEWER', name: string) {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId: tid, userId: u.id, role } });
        const sessionId = `${name}${TAG}session`.replace(/[^A-Za-z0-9]/g, '');
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId: tid, expiresAt: new Date(Date.now() + 3_600_000) } });
        const ctx = makeRequestContext(role, { tenantId: tid, userId: u.id, tenantSlug: tid === tenantId ? TAG : `${TAG}b`, requestId: `${TAG}-${name}` });
        people[name] = { ctx, session: { userSessionId: sessionId, sessionVersion: 0 } };
    }
    const ctx = (name: string) => people[name]!.ctx;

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

    const plainText = (pageId: string) =>
        runInTenantContext(ctx('olive'), async (db) => (await db.pageContent.findFirst({ where: { pageId }, select: { plainText: true } }))?.plainText ?? null);

    const auditOf = (action: string, entityId?: string) =>
        prisma.auditLog.findMany({ where: { tenantId, action, ...(entityId ? { entityId } : {}) }, orderBy: { createdAt: 'asc' } });

    /** A Yjs state holding these paragraphs. */
    async function stateOf(...texts: string[]): Promise<Uint8Array> {
        const { replaceDocContent } = await import('@/lib/pages/projection');
        const doc = new Y.Doc();
        replaceDocContent(doc, { type: 'doc', content: texts.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })) });
        return Y.encodeStateAsUpdate(doc);
    }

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

        collab = createCollabServer({ allowedOrigin: ORIGIN, port: 0, debounceMs: 50, maxDebounceMs: 300, sweepMs: 100 });
        await collab.server.listen();
        url = `ws://127.0.0.1:${collab.server.address.port}`;
        internal = createInternalServer(collab);
        await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
        const addr = internal.address();
        process.env.COLLAB_INTERNAL_URL = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    });

    afterEach(() => {
        for (const c of clients.splice(0)) c.destroy();
    });

    afterAll(async () => {
        if (savedInternalUrl === undefined) delete process.env.COLLAB_INTERNAL_URL;
        else process.env.COLLAB_INTERNAL_URL = savedInternalUrl;
        await collab.stop();
        await new Promise<void>((r) => internal.close(() => r()));
        await resetDatabase(prisma);
    });

    describe('saving and restoring through the collaboration server', () => {
        it('a save records the live document, named, with its creator and the people who edited', async () => {
            const page = await createPage(ctx('olive'), { projectId: null, title: 'Saved page' });
            const a = connect('mia', page.id);
            await waitFor(() => a.provider.isSynced, 'synced');
            typeParagraph(a, 'the first draft');
            await waitFor(async () => /the first draft/.test((await plainText(page.id)) ?? ''), 'the first store');

            const saved = await savePageVersion(ctx('max'), page.id, { name: '  Draft   one ' });
            expect(saved.version).toMatchObject({ number: 1 });

            const list = await listPageVersions(ctx('max'), page.id);
            expect(list.versions).toHaveLength(1);
            expect(list.versions[0]).toMatchObject({ id: saved.version!.id, origin: 'SAVED', name: 'Draft one', createdByUserId: ctx('max').userId, contributorIds: [ctx('mia').userId] });
            expect(list.affordances).toEqual({ save: true, restore: true });
            expect(list.people[ctx('mia').userId]).toBe('mia');

            const content = await getPageVersionContent(ctx('vic'), page.id, saved.version!.id);
            expect(content.markdown).toBe('the first draft\n');
            expect(content.html).toBe('<p>the first draft</p>');

            // The audit names ids, never the name or the text.
            const [entry] = await auditOf('PAGE_VERSION_SAVED');
            expect(entry).toBeDefined();
            expect(entry!.userId).toBe(ctx('max').userId);
            expect(JSON.stringify([entry!.details, entry!.detailsJson, entry!.metadataJson])).not.toMatch(/Draft|first draft/);
        });

        it('a save of a page nobody has open records its stored content; of an untouched page, the empty page', async () => {
            const page = await createPage(ctx('olive'), { projectId: null, title: 'Closed page' });
            await storePageContent({ tenantId, pageId: page.id, state: await stateOf('stored text'), auditFor: [] });
            const saved = await savePageVersion(ctx('max'), page.id, {});
            expect((await getPageVersionContent(ctx('max'), page.id, saved.version!.id)).markdown).toBe('stored text\n');
            expect((await listPageVersions(ctx('max'), page.id)).versions[0]).toMatchObject({ name: null, origin: 'SAVED' });

            const untouched = await createPage(ctx('olive'), { projectId: null, title: 'Untouched' });
            const empty = await savePageVersion(ctx('max'), untouched.id, { name: 'Blank' });
            expect((await getPageVersionContent(ctx('max'), untouched.id, empty.version!.id)).markdown).toBe('');
        });

        it('a restore records what the page held, and the live editor sees the version, which the next store keeps', async () => {
            const page = await createPage(ctx('olive'), { projectId: null, title: 'Restored page' });
            const a = connect('mia', page.id);
            await waitFor(() => a.provider.isSynced, 'synced');
            typeParagraph(a, 'version one');
            await waitFor(async () => /version one/.test((await plainText(page.id)) ?? ''), 'the first store');
            const one = await savePageVersion(ctx('max'), page.id, { name: 'One' });
            typeParagraph(a, 'later text');
            await waitFor(async () => /later text/.test((await plainText(page.id)) ?? ''), 'the second store');

            const restored = await restorePageVersion(ctx('max'), page.id, one.version!.id);
            expect(restored.version).toEqual(one.version);
            expect(restored.beforeRestoreVersion).toMatchObject({ number: 2 });
            await waitFor(() => paragraphs(a).join('|') === 'version one', 'the live editor');
            expect(await plainText(page.id)).toBe('version one');

            const before = await getPageVersionContent(ctx('max'), page.id, restored.beforeRestoreVersion!.id);
            expect(before.markdown).toBe('version one\n\nlater text\n');
            const list = await listPageVersions(ctx('max'), page.id);
            expect(list.versions.map((v) => v.origin)).toEqual(['BEFORE_RESTORE', 'SAVED']);
            expect(list.versions[0]).toMatchObject({ createdByUserId: ctx('max').userId, contributorIds: [ctx('mia').userId] });

            typeParagraph(a, 'after the restore');
            await waitFor(async () => /after the restore/.test((await plainText(page.id)) ?? ''), 'the next store');
            expect(await plainText(page.id)).toBe('version one\nafter the restore');

            const [entry] = await auditOf('PAGE_VERSION_RESTORED', page.id);
            expect(entry).toBeDefined();
            expect(entry!.metadataJson).toMatchObject({ versionId: one.version!.id, versionNumber: 1, beforeRestoreVersionId: restored.beforeRestoreVersion!.id });
            expect(JSON.stringify([entry!.details, entry!.detailsJson, entry!.metadataJson])).not.toMatch(/version one|later text/);
        });

        it('refuses a viewer, a canvas, a name too long, and another page or workspace', async () => {
            const page = await createPage(ctx('olive'), { projectId: null, title: 'Refusals' });
            const v = await savePageVersion(ctx('max'), page.id, {});
            await expect(savePageVersion(ctx('vic'), page.id, {})).rejects.toMatchObject({ status: 403 });
            await expect(restorePageVersion(ctx('vic'), page.id, v.version!.id)).rejects.toMatchObject({ status: 403 });
            expect((await listPageVersions(ctx('vic'), page.id)).affordances).toEqual({ save: false, restore: false });
            await expect(savePageVersion(ctx('max'), page.id, { name: 'x'.repeat(121) })).rejects.toMatchObject({ status: 400 });

            const canvas = await createPage(ctx('olive'), { projectId: null, title: 'A canvas', kind: 'CANVAS' });
            await expect(savePageVersion(ctx('max'), canvas.id, {})).rejects.toMatchObject({ status: 409 });

            const other = await createPage(ctx('olive'), { projectId: null, title: 'Other' });
            await expect(restorePageVersion(ctx('max'), other.id, v.version!.id)).rejects.toMatchObject({ status: 404 });
            await expect(getPageVersionContent(ctx('max'), other.id, v.version!.id)).rejects.toMatchObject({ status: 404 });
            await expect(listPageVersions(ctx('otto'), page.id)).rejects.toMatchObject({ status: 404 });
            await expect(getPageVersionContent(ctx('otto'), page.id, v.version!.id)).rejects.toMatchObject({ status: 404 });
        });
    });

    describe("the store path's automatic versions", () => {
        const T0 = new Date('2027-01-10T09:00:00Z');
        const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

        it('records the last session when the next starts, and once an hour while one goes on', async () => {
            const page = await createPage(ctx('olive'), { projectId: null, title: 'Sessions' });
            const store = async (minutes: number, text: string, who: string) =>
                storePageContent({ tenantId, pageId: page.id, state: await stateOf(text), auditFor: [ctx(who).userId], contributors: [ctx(who).userId], now: at(minutes) });
            await store(0, 'A', 'mia');
            await store(5, 'B', 'mia');
            expect((await listPageVersions(ctx('max'), page.id)).versions).toEqual([]);
            // Twenty minutes quiet: B, as the first session left it, dated when it was stored.
            const quiet = await store(25, 'C', 'max');
            expect(quiet.versions).toEqual([expect.objectContaining({ origin: 'AUTOMATIC', number: 1 })]);
            let list = (await listPageVersions(ctx('max'), page.id)).versions;
            expect(list[0]).toMatchObject({ origin: 'AUTOMATIC', createdAt: at(5).toISOString(), createdByUserId: null, contributorIds: [ctx('mia').userId] });
            expect((await getPageVersionContent(ctx('max'), page.id, list[0]!.id)).markdown).toBe('B\n');
            // The session that began at 25 goes on, a store every few minutes: nothing until an hour after it began.
            for (const minutes of [33, 41, 49, 57, 65, 73, 81]) await store(minutes, `D${minutes}`, 'max');
            expect((await listPageVersions(ctx('max'), page.id)).versions).toHaveLength(1);
            await store(86, 'F', 'max');
            list = (await listPageVersions(ctx('max'), page.id)).versions;
            expect(list).toHaveLength(2);
            expect(list[0]).toMatchObject({ origin: 'AUTOMATIC', number: 2, createdAt: at(86).toISOString(), contributorIds: [ctx('max').userId] });
            expect((await getPageVersionContent(ctx('max'), page.id, list[0]!.id)).markdown).toBe('F\n');
        });
    });

    describe('export and print', () => {
        it('a reader exports Markdown and prints; each is audited by its format, never the text', async () => {
            const page = await createPage(ctx('olive'), { projectId: null, title: 'Export me: v2' });
            await storePageContent({ tenantId, pageId: page.id, state: await stateOf('# literally', 'second'), auditFor: [] });
            const md = await exportPageMarkdown(ctx('vic'), page.id);
            expect(md).toEqual({ filename: 'Export me v2.md', body: '# Export me: v2\n\n\\# literally\n\nsecond\n' });
            const printed = await printPage(ctx('vic'), page.id);
            expect(printed.title).toBe('Export me: v2');
            expect(printed.html).toBe('<p># literally</p><p>second</p>');
            const entries = await auditOf('PAGE_EXPORTED', page.id);
            expect(entries.map((e) => (e.metadataJson as { format?: string }).format)).toEqual(['md', 'print']);
            expect(JSON.stringify(entries.map((e) => [e.details, e.detailsJson, e.metadataJson]))).not.toMatch(/literally|second/);
            await expect(exportPageMarkdown(ctx('otto'), page.id)).rejects.toMatchObject({ status: 404 });
        });

        it('a canvas exports its title and the text of its shapes', async () => {
            const canvas = await createPage(ctx('olive'), { projectId: null, title: 'Board', kind: 'CANVAS' });
            expect((await exportPageMarkdown(ctx('max'), canvas.id)).body).toBe('# Board\n');
        });
    });

    describe('the table', () => {
        it('is write-once: only the rotations re-wrap the content, and only an automatic version is deleted', async () => {
            const page = await createPage(ctx('olive'), { projectId: null, title: 'Write once' });
            const saved = await savePageVersion(ctx('max'), page.id, { name: 'Keep' });
            const id = saved.version!.id;
            await expect(prisma.$executeRaw`UPDATE "PageVersion" SET "name" = 'Changed' WHERE "id" = ${id}`).rejects.toThrow(/never changed/);
            await expect(prisma.$executeRaw`UPDATE "PageVersion" SET "contentJson" = 'plain text' WHERE "id" = ${id}`).rejects.toThrow();
            await expect(prisma.$executeRaw`DELETE FROM "PageVersion" WHERE "id" = ${id}`).rejects.toThrow();
            // A re-wrap: ciphertext to ciphertext, nothing else changed.
            const [row] = await prisma.$queryRaw<Array<{ contentJson: string }>>`SELECT "contentJson" FROM "PageVersion" WHERE "id" = ${id}`;
            expect(row!.contentJson).toMatch(/^v\d+:/);
            expect(await prisma.$executeRaw`UPDATE "PageVersion" SET "contentJson" = ${`${row!.contentJson}rewrapped`} WHERE "id" = ${id}`).toBe(1);
            // Not with any other column changed beside it.
            await expect(prisma.$executeRaw`UPDATE "PageVersion" SET "contentJson" = ${row!.contentJson}, "name" = 'x' WHERE "id" = ${id}`).rejects.toThrow(/never changed/);

            const other = await createPage(ctx('olive'), { projectId: null, title: 'Automatic' });
            await storePageContent({ tenantId, pageId: other.id, state: await stateOf('one'), auditFor: [], now: new Date('2027-01-01T00:00:00Z') });
            const auto = await storePageContent({ tenantId, pageId: other.id, state: await stateOf('two'), auditFor: [], now: new Date('2027-01-01T01:00:00Z') });
            const autoId = auto.versions[0]!.id;
            expect(await prisma.$executeRaw`DELETE FROM "PageVersion" WHERE "id" = ${autoId}`).toBe(1);
        });

        it('holds each workspace to its own versions as app_user', async () => {
            const page = await createPage(ctx('olive'), { projectId: null, title: 'Isolated' });
            const saved = await savePageVersion(ctx('max'), page.id, {});
            const mine = await runInTenantContext(ctx('olive'), (db) => db.pageVersion.findMany({ where: { pageId: page.id }, select: { id: true } }));
            expect(mine.map((r) => r.id)).toEqual([saved.version!.id]);
            const theirs = await runInTenantContext(ctx('otto'), (db) => db.pageVersion.findMany({ where: { pageId: page.id }, select: { id: true } }));
            expect(theirs).toEqual([]);
            await expect(
                runInTenantContext(ctx('otto'), (db) =>
                    db.pageVersion.create({ data: { tenantId, pageId: page.id, number: 99, origin: 'SAVED', contentJson: '{}', schemaRevision: 2, createdByUserId: ctx('otto').userId, contributorIds: [] } }),
                ),
            ).rejects.toThrow();
            const updated = await runInTenantContext(ctx('otto'), (db) => db.pageVersion.deleteMany({ where: { id: saved.version!.id } }));
            expect(updated.count).toBe(0);
        });
    });

    describe('the compaction', () => {
        it('thins automatic versions by age, keeps saved ones, counts once and is idempotent', async () => {
            const page = await createPage(ctx('olive'), { projectId: null, title: 'Compacted' });
            const now = new Date('2027-06-30T12:00:00Z');
            const day = (d: number, h: number) => new Date(now.getTime() - d * 86_400_000 - h * 3_600_000);
            // Five automatic versions on one day 20 days ago, two this week, and a saved one 20 days ago.
            const rows = [day(20, 5), day(20, 4), day(20, 3), day(20, 2), day(20, 1), day(2, 0), day(1, 0)].map((createdAt, i) => ({
                tenantId,
                pageId: page.id,
                number: i + 1,
                origin: 'AUTOMATIC' as const,
                contentJson: 'v2:placeholder',
                schemaRevision: 2,
                contributorIds: [],
                createdAt,
            }));
            await prisma.pageVersion.createMany({ data: [...rows, { ...rows[0]!, number: 8, origin: 'SAVED', name: 'Kept', createdByUserId: ctx('max').userId, createdAt: day(20, 6) }] });

            // Other pages here hold automatic versions the rule thins too (the store path's tests).
            const first = await processPageVersionCompaction({ tenantId, now });
            expect(first.tenants).toBe(1);
            expect(first.versions).toBeGreaterThanOrEqual(4);
            const left = await prisma.pageVersion.findMany({ where: { pageId: page.id }, orderBy: { number: 'asc' }, select: { number: true, origin: true } });
            expect(left).toEqual([
                { number: 5, origin: 'AUTOMATIC' },
                { number: 6, origin: 'AUTOMATIC' },
                { number: 7, origin: 'AUTOMATIC' },
                { number: 8, origin: 'SAVED' },
            ]);
            const audits = await auditOf('PAGE_VERSIONS_COMPACTED');
            expect(audits).toHaveLength(1);
            expect(audits[0]!.detailsJson).toMatchObject({ category: 'data_lifecycle', operation: 'purged', recordCount: first.versions, model: 'PageVersion' });

            expect(await processPageVersionCompaction({ tenantId, now })).toMatchObject({ versions: 0 });
            expect(await auditOf('PAGE_VERSIONS_COMPACTED')).toHaveLength(1);
        });
    });

    it("the workspace's audit chain verifies", async () => {
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });
});
