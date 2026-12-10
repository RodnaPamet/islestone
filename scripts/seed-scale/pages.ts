/**
 * The scale seed's pages (sub-phase 4.1a; docs/porting/maps/4.1.md,
 * "Performance (H2's rules)"), so the page-tree reads, the breadcrumb, the
 * subtree walk, the Deleted list and the title search meet real volume:
 *
 *   - **A project's tree**: one page per ten of its items (100 in each
 *     1,000-item project at 10k, about 10,000 at 100k), nested up to five
 *     deep: a twentieth of them top-level, the rest under an earlier page
 *     whose level is below five.
 *   - **The workspace's tree**: ten pages per project, nested the same way.
 *   - **Deleted pages**: about 3 % of the leaves, each its own delete group,
 *     a few days to a few weeks ago (inside the purge window).
 *   - Every page has its `PageContent` row, as a create writes it. From 4.1f
 *     (decision 347) the row holds a body's plain-text projection (two to
 *     five sentences, encrypted with the workspace's key as the store path
 *     writes it), a fifth of the live pages carry one or two comments
 *     (`Comment.body` and its item-text document, encrypted), and each body
 *     and comment has its `PageSearchVector`, computed by PostgreSQL through
 *     the seam's bulk path (`PageSearchVectorRepository.insertBulkForSeed`),
 *     so the page search's plan checks meet real volume. The seed writes no
 *     Yjs state: a seeded page opens empty in the editor.
 *   - **A busy page** (owner decision 525): the first project's first live
 *     page (by id) carries `PAGE_COMMENTS_MAX` + 20 more live comments, past
 *     what the comments read returns, each with its search vector, so "a
 *     page's comments" is plan-checked at the panel's bound. They come from a
 *     random stream of their own, so every other row is the one 4.1a and 4.1f
 *     seeded.
 *
 * Written as the database superuser in bulk, as the bulk half writes items:
 * no audit entry (the usecases' rows are the integration suite's).
 *
 * Written fresh for Islestone.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

import { keysBetween } from '../../src/app-layer/domain/fractional-index';
import { PAGE_COMMENTS_MAX } from '../../src/app-layer/repositories/PageCommentRepository';
import { PageSearchVectorRepository } from '../../src/app-layer/repositories/PageSearchVectorRepository';
import { SEED_BULK_MAX } from '../../src/app-layer/repositories/SearchVectorRepository';
import { encryptWithKey } from '../../src/lib/security/encryption';
import { sanitizePlainText } from '../../src/lib/security/sanitize';
import { getTenantDek } from '../../src/lib/security/tenant-key-manager';

import { stream, type Rng } from './random';
import { commentBody, description, title } from './text';
import type { SeedEnv, SeedWorkspace } from './workspace';
import { DAY_MS } from './workspace';

export const PAGE_RATIOS = {
    /** Pages in a project's tree per item of the project. */
    perItem: 0.1,
    /** Pages in the workspace's tree per project. */
    workspacePerProject: 10,
    /** Share of a tree's pages at its top level. */
    topLevel: 0.05,
    /** The deepest level the seed nests to (the product allows ten). */
    maxLevel: 5,
    /** Share of leaves deleted, each alone. */
    deletedLeaves: 0.03,
    /** Share of live pages with comments (4.1f), one or two each. */
    commented: 0.2,
    /** Comments added to the busy page (decision 525): past the comments read's bound. */
    busyPageComments: PAGE_COMMENTS_MAX + 20,
} as const;

/** One text paragraph as the item-text document a page comment stores (4.1d). */
function itemTextDocument(text: string): string {
    return JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
}

/** A tree's page comments (4.1f) and every body's and comment's plaintext, for the vectors. */
interface PageTexts {
    comments: Prisma.CommentCreateManyInput[];
    sources: Array<{ pageId: string; commentId: string | null; plaintext: string }>;
}

interface PlannedPage {
    id: string;
    parentIndex: number | null;
    level: number;
}

/** A tree of `n` pages: parents always earlier, levels at most `maxLevel`. */
export function planPageTree(rng: Rng, n: number): PlannedPage[] {
    const out: PlannedPage[] = [];
    const roots = Math.max(1, Math.round(n * PAGE_RATIOS.topLevel));
    for (let i = 0; i < n; i++) {
        if (i < roots) {
            out.push({ id: rng.id(), parentIndex: null, level: 1 });
            continue;
        }
        // Prefer recent pages, so the tree grows deep rather than wide.
        let parentIndex = rng.int(Math.max(0, i - 25), i - 1);
        for (let tries = 0; tries < 8 && out[parentIndex]!.level >= PAGE_RATIOS.maxLevel; tries++) parentIndex = rng.int(0, i - 1);
        if (out[parentIndex]!.level >= PAGE_RATIOS.maxLevel) parentIndex = rng.int(0, roots - 1);
        out.push({ id: rng.id(), parentIndex, level: out[parentIndex]!.level + 1 });
    }
    return out;
}

function treeRows(
    env: SeedEnv,
    ws: SeedWorkspace,
    rng: Rng,
    projectId: string | null,
    planned: PlannedPage[],
    // 4.1f: bodies and comments come from a stream of their own, so the pages
    // (their ids, titles and places) are the ones 4.1a's seed wrote.
    textRng: Rng,
    enc: (text: string) => string,
): { pages: Prisma.PageCreateManyInput[]; contents: Prisma.PageContentCreateManyInput[]; texts: PageTexts } {
    // Sort keys per sibling group, in plan order.
    const groups = new Map<number | null, number[]>();
    planned.forEach((p, i) => {
        const list = groups.get(p.parentIndex) ?? [];
        list.push(i);
        groups.set(p.parentIndex, list);
    });
    const keys = new Array<string>(planned.length);
    for (const members of groups.values()) {
        const k = keysBetween(null, null, members.length);
        members.forEach((index, j) => (keys[index] = k[j]!));
    }
    const hasChildren = new Set(planned.flatMap((p) => (p.parentIndex === null ? [] : [p.parentIndex])));
    const pages: Prisma.PageCreateManyInput[] = [];
    const contents: Prisma.PageContentCreateManyInput[] = [];
    const texts: PageTexts = { comments: [], sources: [] };
    planned.forEach((p, i) => {
        const createdAt = new Date(env.anchor.getTime() - rng.int(30, 400) * DAY_MS);
        const deleted = !hasChildren.has(i) && rng.chance(PAGE_RATIOS.deletedLeaves);
        const deletedAt = deleted ? new Date(env.anchor.getTime() - rng.int(2, 25) * DAY_MS) : null;
        pages.push({
            id: p.id,
            tenantId: ws.tenantId,
            projectId,
            parentId: p.parentIndex === null ? null : planned[p.parentIndex]!.id,
            sortKey: keys[i]!,
            title: title(rng).slice(0, 200),
            createdByUserId: rng.pick(ws.writers).userId,
            createdAt,
            updatedAt: createdAt,
            ...(deleted ? { deletedAt, deletedByUserId: ws.owner.userId, deletionId: rng.id() } : {}),
        });
        const body = sanitizePlainText(description(textRng));
        contents.push({ id: rng.id(), pageId: p.id, tenantId: ws.tenantId, plainText: enc(body), updatedAt: createdAt });
        texts.sources.push({ pageId: p.id, commentId: null, plaintext: body });
        if (!deleted && textRng.chance(PAGE_RATIOS.commented)) {
            for (let c = textRng.int(1, 2); c > 0; c--) {
                const commentId = textRng.id();
                const text = sanitizePlainText(commentBody(textRng));
                const at = new Date(createdAt.getTime() + textRng.int(1, 20) * DAY_MS);
                texts.comments.push({
                    id: commentId,
                    tenantId: ws.tenantId,
                    pageId: p.id,
                    authorUserId: textRng.pick(ws.writers).userId,
                    body: enc(text),
                    bodyJson: enc(itemTextDocument(text)),
                    createdAt: at,
                    updatedAt: at,
                });
                texts.sources.push({ pageId: p.id, commentId, plaintext: text });
            }
        }
    });
    return { pages, contents, texts };
}

/** Every page of one workspace: each project's tree and the workspace's. */
export async function seedPages(env: SeedEnv, bulk: PrismaClient, ws: SeedWorkspace): Promise<number> {
    const rng = stream(env.seed, `${ws.slug}:pages`);
    const trees: Array<{ projectId: string | null; n: number }> = [
        ...ws.projects.map((p) => ({ projectId: p.id, n: Math.max(1, Math.round(p.size * PAGE_RATIOS.perItem)) })),
        { projectId: null, n: ws.projects.length * PAGE_RATIOS.workspacePerProject },
    ];
    const textRng = stream(env.seed, `${ws.slug}:page-texts`);
    const dek = await getTenantDek(ws.tenantId);
    const enc = (text: string) => encryptWithKey(dek, text);
    let total = 0;
    let comments = 0;
    let vectors = 0;
    for (const tree of trees) {
        const { pages, contents, texts } = treeRows(env, ws, rng, tree.projectId, planPageTree(rng, tree.n), textRng, enc);
        // guardrail-allow: n+1 — one tree per transaction, bounded by the workspace's projects.
        await bulk.$transaction(async (tx) => {
            await tx.page.createMany({ data: pages });
            await tx.pageContent.createMany({ data: contents });
            if (texts.comments.length) await tx.comment.createMany({ data: texts.comments });
            for (let i = 0; i < texts.sources.length; i += SEED_BULK_MAX) {
                vectors += await PageSearchVectorRepository.insertBulkForSeed(tx, { tenantId: ws.tenantId }, texts.sources.slice(i, i + SEED_BULK_MAX));
            }
        }, { timeout: 120_000 });
        total += pages.length;
        comments += texts.comments.length;
    }
    const busy = await seedBusyPage(env, bulk, ws);
    env.log(`${ws.slug}: ${total} pages, ${comments + busy} page comments (${busy} on the busy page), ${vectors + busy} page search vectors`);
    return total;
}

/** The busy page's comments (module docblock; decision 525), from a stream of their own. */
async function seedBusyPage(env: SeedEnv, bulk: PrismaClient, ws: SeedWorkspace): Promise<number> {
    const rng = stream(env.seed, `${ws.slug}:busy-page`);
    const [page] = await bulk.$queryRaw<Array<{ id: string; createdAt: Date }>>`
        SELECT "id", "createdAt" FROM "Page" WHERE "tenantId" = ${ws.tenantId} AND "projectId" = ${ws.projects[0]!.id} AND "deletedAt" IS NULL
        ORDER BY "id" LIMIT 1`;
    if (!page) throw new Error('seed: the first project has no live page for the busy page');
    const dek = await getTenantDek(ws.tenantId);
    const enc = (text: string) => encryptWithKey(dek, text);
    const comments: Prisma.CommentCreateManyInput[] = [];
    const sources: Array<{ pageId: string; commentId: string; plaintext: string }> = [];
    for (let i = 0; i < PAGE_RATIOS.busyPageComments; i++) {
        const id = rng.id();
        const text = sanitizePlainText(commentBody(rng));
        // A comment a few minutes after the last, from the page's creation on, never after the anchor.
        const at = new Date(Math.min(env.anchor.getTime() - 1_000, page.createdAt.getTime() + (i + 1) * 7 * 60_000));
        comments.push({
            id,
            tenantId: ws.tenantId,
            pageId: page.id,
            authorUserId: rng.pick(ws.writers).userId,
            body: enc(text),
            bodyJson: enc(itemTextDocument(text)),
            createdAt: at,
            updatedAt: at,
        });
        sources.push({ pageId: page.id, commentId: id, plaintext: text });
    }
    await bulk.$transaction(
        async (tx) => {
            await tx.comment.createMany({ data: comments });
            for (let i = 0; i < sources.length; i += SEED_BULK_MAX) {
                await PageSearchVectorRepository.insertBulkForSeed(tx, { tenantId: ws.tenantId }, sources.slice(i, i + SEED_BULK_MAX));
            }
        },
        { timeout: 120_000 },
    );
    return comments.length;
}
