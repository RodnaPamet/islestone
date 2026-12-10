/**
 * Search over pages against a real Postgres (sub-phase 4.1f; docs/search.md,
 * "Pages (4.1f)"; ADR 0008, "Pages, and rich-text descriptions and
 * comments"; owner decisions 245, 250 and 347):
 *
 *   - the store path writes a page body's vector in its own transaction,
 *     replaces it when the text changes and leaves it when it does not; a
 *     page comment's add and edit write its vector, its delete (a root with
 *     its replies) removes theirs;
 *   - `searchPages` finds a page by its title, its body or a comment, says
 *     where, keeps a title hit, carries snippets, never finds a deleted page,
 *     an archived project's page or another workspace's, and refuses a caller
 *     who may not read pages;
 *   - `PageSearchVector` is isolated between two workspaces, and the search
 *     function reads the transaction's workspace whatever the context names;
 *   - the rebuild writes missing vectors of bodies and page comments, keeps a
 *     vector's time, removes a deleted comment's, and changes nothing on a
 *     second run;
 *   - in a workspace of 100,000 vectors, a query dense among the newest is
 *     walked on `PageSearchVector_search_recent` and bounded, a sparse one
 *     reads the vector index and finds an old match (decision 250's rule).
 *
 * Written fresh for Islestone.
 */
import type { PrismaClient } from '@prisma/client';
import * as Y from 'yjs';

import type { ProjectVisibility } from '@/app-layer/policies/project-visibility';
import { PageContentRepository } from '@/app-layer/repositories/PageContentRepository';
import { PageSearchVectorRepository } from '@/app-layer/repositories/PageSearchVectorRepository';
import type { RequestContext } from '@/app-layer/types';
import { createPage, deletePage } from '@/app-layer/usecases/page';
import { storePageContent } from '@/app-layer/usecases/page-collaboration';
import { addPageComment, deletePageComment, editPageComment } from '@/app-layer/usecases/page-comment';
import { searchPages } from '@/app-layer/usecases/page-search';
import { createProject, setProjectArchived } from '@/app-layer/usecases/project';
import { rebuildSearchIndex } from '@/app-layer/usecases/search-index';
import { createTeam } from '@/app-layer/usecases/team';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { AppError } from '@/lib/errors/types';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { nestedSearchPlans } from '../helpers/search-plans';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `psr${Date.now().toString(36)}`;
const ALL: ProjectVisibility = { kind: 'ALL' };

const doc = (t: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });

async function stateOf(...texts: string[]): Promise<Uint8Array> {
    const { replaceDocContent } = await import('@/lib/pages/projection');
    const d = new Y.Doc();
    replaceDocContent(d, { type: 'doc', content: texts.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })) });
    return Y.encodeStateAsUpdate(d);
}

describeFn('search over pages (4.1f)', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let otherTenantId = '';
    let projectId = '';
    const people: Record<string, RequestContext> = {};

    async function person(tid: string, slug: string, role: 'OWNER' | 'MEMBER' | 'VIEWER' | 'GUEST', name: string) {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId: tid, userId: u.id, role } });
        people[name] = makeRequestContext(role, { tenantId: tid, userId: u.id, tenantSlug: slug, requestId: `${TAG}-${name}` });
        return people[name]!;
    }
    const ctx = (name: string) => people[name]!;

    /** The vectors of one page (as the superuser), oldest source first. */
    const vectors = (pageId: string) =>
        prisma.$queryRaw<Array<{ commentId: string | null; lexemes: string; updatedAt: Date }>>`
            SELECT "commentId", "lexemes"::text AS "lexemes", "updatedAt" FROM "PageSearchVector" WHERE "pageId" = ${pageId} ORDER BY "commentId" NULLS FIRST`;

    const store = (pageId: string, ...texts: string[]) => stateOf(...texts).then((state) => storePageContent({ tenantId, pageId, state, auditFor: [] }));

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        otherTenantId = (await createTenantWithDek({ name: `${TAG}b`, slug: `${TAG}b` })).id;
        await person(tenantId, TAG, 'OWNER', 'olive');
        await person(tenantId, TAG, 'MEMBER', 'max');
        await person(tenantId, TAG, 'VIEWER', 'vic');
        await person(tenantId, TAG, 'GUEST', 'gus');
        await person(otherTenantId, `${TAG}b`, 'OWNER', 'otto');
        const teamId = (await createTeam(ctx('olive'), { name: 'Core' })).id;
        projectId = (await createProject(ctx('olive'), { teamId, name: 'Harbour', keyPrefix: 'HBR' })).id;
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    it("the store path writes the body's vector, replaces it when the text changes, and leaves it when it does not", async () => {
        const page = await createPage(ctx('olive'), { projectId: null, title: 'Lighthouse' });
        expect(await vectors(page.id)).toEqual([]);
        await store(page.id, 'The lighthouse inspection is due');
        const [first] = await vectors(page.id);
        expect(first).toMatchObject({ commentId: null });
        expect(first!.lexemes).toContain("'inspect'");

        await store(page.id, 'The lighthouse inspection is due');
        const [same] = await vectors(page.id);
        expect(same!.updatedAt.getTime()).toBe(first!.updatedAt.getTime());

        await store(page.id, 'The harbour crane');
        const after = await vectors(page.id);
        expect(after).toHaveLength(1);
        expect(after[0]!.lexemes).toContain("'crane'");
        expect(after[0]!.lexemes).not.toContain("'inspect'");
    });

    it("a page comment's add and edit write its vector; deleting a root removes its replies' too", async () => {
        const page = await createPage(ctx('olive'), { projectId, title: 'Moorings' });
        const root = await addPageComment(ctx('max'), page.id, { body: doc('Check the anemometer calibration') });
        const reply = await addPageComment(ctx('olive'), page.id, { body: doc('The barometer too'), parentCommentId: root.id });
        let rows = await vectors(page.id);
        expect(rows.map((r) => r.commentId).sort()).toEqual([root.id, reply.id].sort());
        expect(rows.find((r) => r.commentId === root.id)!.lexemes).toContain("'anemomet'");

        await editPageComment(ctx('max'), page.id, root.id, { body: doc('Check the windsock') });
        rows = await vectors(page.id);
        expect(rows.find((r) => r.commentId === root.id)!.lexemes).toContain("'windsock'");
        expect(rows.find((r) => r.commentId === root.id)!.lexemes).not.toContain("'anemomet'");

        await deletePageComment(ctx('max'), page.id, root.id);
        expect(await vectors(page.id)).toEqual([]);
    });

    describe('searchPages', () => {
        const pages: Record<string, string> = {};

        beforeAll(async () => {
            pages.titled = (await createPage(ctx('olive'), { projectId, title: 'Quayside handbook' })).id;
            await store(pages.titled, 'Every quayside berth is numbered');
            pages.body = (await createPage(ctx('olive'), { projectId: null, title: 'Notes' })).id;
            await store(pages.body, 'Tidal quayside surveys run weekly');
            pages.commented = (await createPage(ctx('olive'), { projectId, title: 'Plans' })).id;
            await addPageComment(ctx('max'), pages.commented, { body: doc('Ask about the quayside cranes') });
            pages.deleted = (await createPage(ctx('olive'), { projectId: null, title: 'Quayside gone' })).id;
            await store(pages.deleted, 'Old quayside text');
            await deletePage(ctx('olive'), pages.deleted);
            // The other workspace holds a page with the same word.
            const other = await createPage(ctx('otto'), { projectId: null, title: 'Quayside elsewhere' });
            await storePageContent({ tenantId: otherTenantId, pageId: other.id, state: await stateOf('quayside elsewhere'), auditFor: [] });
            pages.other = other.id;
        });

        it('finds a page by its title, its body or a comment, says where, and keeps a title hit', async () => {
            const r = await searchPages(ctx('vic'), 'quayside', { perTypeLimit: 10 });
            const byId = new Map(r.hits.map((h) => [h.id, h] as const));
            expect(new Set(byId.keys())).toEqual(new Set([pages.titled, pages.body, pages.commented]));
            expect(byId.get(pages.titled!)).toMatchObject({ type: 'page', matchedIn: 'title', href: `/t/${TAG}/pages/${pages.titled}`, category: 'Pages' });
            expect(byId.get(pages.body!)).toMatchObject({ matchedIn: 'body' });
            expect(byId.get(pages.body!)!.snippet).toContain('quayside');
            expect(byId.get(pages.commented!)).toMatchObject({ matchedIn: 'comment' });
            expect(byId.get(pages.commented!)!.snippet).toContain('quayside');
            // Every title match ranks above every content match.
            expect(r.hits[0]!.id).toBe(pages.titled);
            expect(r.meta).toMatchObject({ perTypeCounts: { page: 3 }, contentMatchesBounded: false, truncated: false });
        });

        it("never finds an archived project's page, and finds it again when the project is unarchived", async () => {
            await setProjectArchived(ctx('olive'), projectId, true);
            try {
                const r = await searchPages(ctx('olive'), 'quayside');
                expect(r.hits.map((h) => h.id)).toEqual([pages.body]);
            } finally {
                await setProjectArchived(ctx('olive'), projectId, false);
            }
            expect((await searchPages(ctx('olive'), 'quayside')).hits).toHaveLength(3);
        });

        it('a short query reads nothing, and a caller who may not read pages is refused', async () => {
            await expect(searchPages(ctx('olive'), ' ')).resolves.toMatchObject({ hits: [], meta: { perTypeCounts: { page: 0 } } });
            const refused = await searchPages(ctx('gus'), 'quayside').catch((err: unknown) => err);
            expect(refused).toBeInstanceOf(AppError);
            expect((refused as AppError).status).toBe(403);
        });

        it("PageSearchVector is isolated between workspaces, and the search function reads the transaction's workspace", async () => {
            // Under row-level security each workspace counts its own rows only.
            const count = (c: RequestContext) => runInTenantContext(c, (db) => db.pageSearchVector.count());
            expect(await count(ctx('otto'))).toBe(1);
            const [ownRows] = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM "PageSearchVector" WHERE "tenantId" = ${tenantId}`;
            expect(await count(ctx('olive'))).toBe(ownRows!.n);
            const [total] = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM "PageSearchVector" WHERE "tenantId" = ${otherTenantId}`;
            expect(total!.n).toBe(1);
            // Workspace B's context naming workspace A still reads B's.
            const named = await runInTenantContext(ctx('otto'), (db) => PageSearchVectorRepository.matchPages(db, ctx('olive'), ALL, 'quayside', 100));
            expect(named.matches.map((m) => m.pageId)).toEqual([pages.other]);
            // A write naming another workspace's page is refused by the composite key.
            await expect(
                runInTenantContext(ctx('otto'), (db) => PageSearchVectorRepository.replaceForSource(db, ctx('otto'), { pageId: pages.body!, commentId: null }, 'stolen')),
            ).rejects.toThrow();
            const r = await searchPages(ctx('otto'), 'quayside');
            expect(r.hits.map((h) => h.id)).toEqual([pages.other]);
        });
    });

    describe('the rebuild', () => {
        it('writes missing vectors of bodies and page comments, keeps their time, removes a deleted comment\'s, and then changes nothing', async () => {
            const page = await createPage(ctx('olive'), { projectId: null, title: 'Rebuilt' });
            await store(page.id, 'Buoy maintenance schedule');
            const c1 = await addPageComment(ctx('max'), page.id, { body: doc('Paint the buoys') });
            const c2 = await addPageComment(ctx('max'), page.id, { body: doc('Replace the chains') });
            await prisma.$executeRaw`DELETE FROM "PageSearchVector" WHERE "pageId" = ${page.id} AND ("commentId" IS NULL OR "commentId" = ${c1.id})`;
            // A comment whose delete raced its vector: soft-deleted, its row left behind.
            await prisma.$executeRaw`UPDATE "Comment" SET "deletedAt" = now() WHERE "id" = ${c2.id}`;
            const owner = ctx('olive');
            const result = await rebuildSearchIndex(owner);
            expect(result.pageBodies).toBeGreaterThanOrEqual(1);
            expect(result.pageComments).toBeGreaterThanOrEqual(1);
            expect(result.removed).toBeGreaterThanOrEqual(1);
            expect(result.complete).toBe(true);
            const rows = await vectors(page.id);
            expect(rows.map((r) => r.commentId)).toEqual([null, c1.id]);
            expect(rows[0]!.lexemes).toContain("'buoy'");
            const audit = await prisma.auditLog.findFirstOrThrow({ where: { tenantId, action: 'SEARCH_INDEX_REBUILT' }, orderBy: { createdAt: 'desc' } });
            expect(JSON.stringify(audit)).not.toContain('Buoy');

            await expect(rebuildSearchIndex(owner)).resolves.toMatchObject({ pageBodies: 0, pageComments: 0, removed: 0 });

            // A forced run rewrites every vector and keeps its time (decision 250: recency is the text's).
            await prisma.$executeRaw`UPDATE "PageSearchVector" SET "updatedAt" = now() - interval '5 days' WHERE "pageId" = ${page.id}`;
            const before = await vectors(page.id);
            const forced = await rebuildSearchIndex(owner, { force: true });
            expect(forced.pageBodies).toBeGreaterThanOrEqual(1);
            expect((await vectors(page.id)).map((r) => r.updatedAt.getTime())).toEqual(before.map((r) => r.updatedAt.getTime()));
        });
        it("walks every stored body in id order, page by page: a text page's and, since 4.2d, a canvas's (decision 396)", async () => {
            const owner = ctx('olive');
            const texts = [await createPage(owner, { projectId: null, title: 'Walk one' }), await createPage(owner, { projectId: null, title: 'Walk two' })];
            const canvas = await createPage(owner, { projectId: null, title: 'Walk board', kind: 'CANVAS' });
            for (const p of texts) await store(p.id, 'Tide tables');
            // A canvas's projection holds its shapes' text (4.2b); since 4.2d the walk reads it as the canvas's body.
            await prisma.$executeRaw`UPDATE "PageContent" SET "plainText" = 'read' WHERE "pageId" = ${canvas.id}`;
            const walk = async (size: number) => {
                const seen: string[] = [];
                let after: string | null = 'c';
                while (after !== null) {
                    const page: { ids: string[]; next: string | null } = await runInTenantContext(owner, (db) => PageContentRepository.storedBodyPage(db, owner, after, size));
                    expect(page.ids.length).toBeLessThanOrEqual(size);
                    seen.push(...page.ids);
                    after = page.next;
                }
                return seen;
            };
            const all = await walk(500);
            expect(all).toEqual([...all].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
            expect(all).toEqual(expect.arrayContaining(texts.map((p) => p.id)));
            expect(all).toContain(canvas.id);
            expect(await walk(1)).toEqual(all);
        });

    });

    describe('a large workspace: the walk and the vector index (100,000 vectors and more)', () => {
        const WORD = 'фактура';
        let ownerC: RequestContext;
        const large: Record<string, string> = {};

        /** `n` live comments on `pageId`, written by the superuser, with vectors of `text` through the seam's bulk path. */
        async function bulkComments(c: RequestContext, pageId: string, n: number, key: string, text: (i: number) => string): Promise<void> {
            await prisma.$executeRawUnsafe(
                `INSERT INTO "Comment" ("id", "tenantId", "pageId", "authorUserId", "body", "bodyJson", "createdAt", "updatedAt")
                 SELECT $1 || '-' || g, $2, $3, $4, 'Коментар (fixture text, stored plain)', '{}', now(), now() FROM generate_series(1, $5::int) g`,
                `${TAG}-${key}`,
                c.tenantId,
                pageId,
                c.userId,
                n,
            );
            for (let from = 0; from < n; from += 10_000) {
                const sources = Array.from({ length: Math.min(10_000, n - from) }, (_, i) => ({ pageId, commentId: `${TAG}-${key}-${from + i + 1}`, plaintext: text(from + i) }));
                // guardrail-allow: n+1 — the fixture's bounded pages of the bulk path (at most 10,000 sources each), as the seeder writes them.
                await prisma.$transaction((tx) => PageSearchVectorRepository.insertBulkForSeed(tx as unknown as PrismaTx, c, sources), { timeout: 120_000 });
            }
        }

        beforeAll(async () => {
            const tenantC = (await createTenantWithDek({ name: `${TAG}-c`, slug: `${TAG}-c` })).id;
            const u = await prisma.user.create({ data: { email: `cara-${TAG}@example.test`, name: 'Cara' } });
            await prisma.tenantMembership.create({ data: { tenantId: tenantC, userId: u.id, role: 'OWNER' } });
            ownerC = makeRequestContext('OWNER', { tenantId: tenantC, userId: u.id, tenantSlug: `${TAG}-c`, requestId: `${TAG}-cara` });
            large.oldRare = (await createPage(ownerC, { projectId: null, title: 'Old rare' })).id;
            await storePageContent({ tenantId: tenantC, pageId: large.oldRare, state: await stateOf('Рядка дума кооператив'), auditFor: [] });
            large.oldDense = (await createPage(ownerC, { projectId: null, title: 'Old dense' })).id;
            await storePageContent({ tenantId: tenantC, pageId: large.oldDense, state: await stateOf(`${WORD} ${WORD} ${WORD} ${WORD}`), auditFor: [] });
            large.fill = (await createPage(ownerC, { projectId: null, title: 'Fill' })).id;
            large.newA = (await createPage(ownerC, { projectId: null, title: 'New A' })).id;
            large.newB = (await createPage(ownerC, { projectId: null, title: 'New B' })).id;
            // 100,000 older comment vectors of other words ...
            const words = ['обем', 'пълнеж', 'отчет', 'среща', 'бюджет', 'договор', 'склад', 'доставка'];
            await bulkComments(ownerC, large.fill, 100_000, 'fill', (i) => `Коментар ${words[i % 8]} ${words[(i * 3) % 8]}`);
            await prisma.$executeRawUnsafe(`UPDATE "PageSearchVector" SET "updatedAt" = now() - interval '1 day' WHERE "tenantId" = $1`, tenantC);
            // ... then 2,100 newer matches on two pages.
            await bulkComments(ownerC, large.newA, 1050, 'lna', () => `Коментар за ${WORD}`);
            await bulkComments(ownerC, large.newB, 1050, 'lnb', () => `Коментар за ${WORD}`);
            await prisma.$executeRawUnsafe('ANALYZE "Page"');
            await prisma.$executeRawUnsafe('ANALYZE "Comment"');
            await prisma.$executeRawUnsafe('ANALYZE "PageSearchVector"');
        }, 300_000);

        const match = (query: string) => runInTenantContext(ownerC, (db) => PageSearchVectorRepository.matchPages(db, ownerC, ALL, query, 100));
        const plansOf = (query: string) =>
            nestedSearchPlans(ownerC.tenantId, `SELECT * FROM search_page_contents($1, true, '{}', 100)`, [query]).then((plans) => JSON.stringify(plans.map((p) => p.plan)));

        it('a query dense among the newest vectors is walked on the recency index, bounded, and ranks only the newest matches', async () => {
            const r = await match(WORD);
            expect(r.bounded).toBe(true);
            expect(new Set(r.matches.map((m) => m.pageId))).toEqual(new Set([large.newA, large.newB]));
            expect(await plansOf(WORD)).toMatch(/"Scan Direction":"Backward","Index Name":"PageSearchVector_search_recent"/);
            const palette = await searchPages(ownerC, WORD, { perTypeLimit: 10 });
            expect(palette.meta.contentMatchesBounded).toBe(true);
            expect(palette.hits.map((h) => h.id)).not.toContain(large.oldDense);
        });

        it('a sparse query reads the vector index with its operator, and finds an old match', async () => {
            const r = await match('кооператив');
            expect(r).toEqual({ matches: [expect.objectContaining({ pageId: large.oldRare, commentId: null })], bounded: false });
            expect(await plansOf('кооператив')).toMatch(/"Index Name":"PageSearchVector_search_lexemes"/);
        });
    });
});
