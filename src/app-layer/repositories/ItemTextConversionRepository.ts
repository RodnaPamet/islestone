/**
 * The rich-text conversion's reads and writes (sub-phase 4.1g;
 * docs/porting/maps/4.1.md, "Converting what exists"; docs/work-items.md,
 * "Rich text (4.1g)"; owner decisions 340, 369, 370 and 373).
 *
 * The `rich-text-conversion` job converts every stored description, item
 * comment and item-template description that has text and no document. This
 * repository is the only module that reads its pages and writes its rows:
 *
 *   - **Pages.** A keyset walk by id, `CONVERSION_PAGE_SIZE` rows a page, each
 *     page reading only its own rows (issue #79's rule) on the partial
 *     indexes `WorkItem_rich_text_pending` and `Comment_rich_text_pending`
 *     (migration `20270108120000_rich_text_items`), which a converted row
 *     leaves: a converted workspace's walk reads nothing. Deleted items and
 *     deleted comments are converted too, so a restore needs nothing.
 *   - **Reads.** The decrypted text through the client (the encryption
 *     extension), and the stored ciphertext beside it in SQL, which the write
 *     is conditional on.
 *   - **Writes.** One raw `UPDATE … FROM unnest(…)` per page, conditional on
 *     the document still missing and the text column still holding the
 *     ciphertext read: a row a person or a key rotation changed in between is
 *     left for the next run (the rotation sweeps' pattern). The values are
 *     encrypted here under the workspace's DEK (`tenantFieldEncrypter`), as the
 *     extension would. Raw, so the conversion is not an edit: it bumps no
 *     `version`, keeps `updatedAt`, and writes no audit-extension row per row;
 *     the usecase writes one counts-only `RICH_TEXT_CONVERTED` per workspace
 *     and run (decision 373). The text column is rewritten only where the
 *     converter's whitespace normalisation changed it; a text that holds
 *     nothing becomes NULL with no document.
 *
 * Every query names `tenantId`. Written fresh for Islestone.
 */
import { Prisma } from '@prisma/client';

import type { RequestContext } from '../types';
import type { LockedWorkItemIds } from './work-item-locks';
import type { PrismaTx } from '@/lib/db-context';
import type { TenantFieldEncrypter } from '@/lib/security/tenant-field-encryption';

/** Rows of one kind one page reads and writes. */
export const CONVERSION_PAGE_SIZE = 500;

export interface ConversionPage<T> {
    rows: T[];
    /** The last id read when the page was full, else `null` (the walk ended). */
    next: string | null;
}

/** One row's converted values, before encryption. */
export interface ConvertedText {
    id: string;
    /** The stored ciphertext the write is conditional on. */
    cipher: string;
    /** The document's JSON, or `null` for a text that held nothing (the text column is cleared). */
    json: string | null;
    /** The projection to store in the text column, or `null` to keep the stored text as it is. */
    text: string | null;
}

function pageOf<T extends { id: string }>(rows: T[]): ConversionPage<T> {
    return { rows, next: rows.length === CONVERSION_PAGE_SIZE ? rows[rows.length - 1]!.id : null };
}

/** The arrays an `UPDATE … FROM unnest(…)` takes, each value encrypted. */
function columns(rows: readonly ConvertedText[], encrypt: TenantFieldEncrypter) {
    return {
        ids: rows.map((r) => r.id),
        ciphers: rows.map((r) => r.cipher),
        jsons: rows.map((r) => (r.json === null ? null : encrypt(r.json))),
        texts: rows.map((r) => (r.text === null ? null : encrypt(r.text))),
        clears: rows.map((r) => r.json === null),
    };
}

export class ItemTextConversionRepository {
    // ── Descriptions ──────────────────────────────────────────────────

    /** The next page of items with a description and no document, deleted ones included. */
    static async pendingDescriptionPage(db: PrismaTx, ctx: RequestContext, afterId: string | null): Promise<ConversionPage<{ id: string }>> {
        const after = afterId === null ? Prisma.empty : Prisma.sql`AND w."id" > ${afterId}`;
        const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT w."id"
              FROM "WorkItem" w
             WHERE w."tenantId" = ${ctx.tenantId}
               AND w."descriptionJson" IS NULL
               AND w."description" IS NOT NULL
               ${after}
             ORDER BY w."id" ASC
             LIMIT ${CONVERSION_PAGE_SIZE}`);
        return pageOf(rows);
    }

    /** The locked items' stored text, decrypted and as ciphertext, still without a document. */
    static async descriptions(db: PrismaTx, ctx: RequestContext, ids: LockedWorkItemIds): Promise<Array<{ id: string; text: string; cipher: string }>> {
        const list = [...ids];
        if (list.length === 0) return [];
        const ciphers = await db.$queryRaw<Array<{ id: string; cipher: string }>>(Prisma.sql`
            SELECT w."id", w."description" AS "cipher"
              FROM "WorkItem" w
             WHERE w."tenantId" = ${ctx.tenantId}
               AND w."id" = ANY(${list}::text[])
               AND w."descriptionJson" IS NULL
               AND w."description" IS NOT NULL`);
        if (ciphers.length === 0) return [];
        // Deleted items are read too, BY DESIGN (a restore needs nothing); this
        // read feeds only the converter, never a person.
        const plain = await db.workItem.findMany({
            where: { tenantId: ctx.tenantId, id: { in: ciphers.map((c) => c.id) } },
            take: CONVERSION_PAGE_SIZE,
            select: { id: true, description: true },
        });
        const text = new Map(plain.map((p) => [p.id, p.description] as const));
        return ciphers.flatMap((c) => {
            const t = text.get(c.id);
            return typeof t === 'string' ? [{ id: c.id, text: t, cipher: c.cipher }] : [];
        });
    }

    /** Write a page of converted descriptions; returns the ids written. */
    static async writeDescriptions(
        db: PrismaTx,
        ctx: RequestContext,
        locked: LockedWorkItemIds,
        rows: readonly ConvertedText[],
        encrypt: TenantFieldEncrypter,
    ): Promise<string[]> {
        const held = new Set(locked);
        const mine = rows.filter((r) => held.has(r.id));
        if (mine.length === 0) return [];
        const c = columns(mine, encrypt);
        const written = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE "WorkItem" w
               SET "descriptionJson" = v."json",
                   "description" = CASE WHEN v."clear" THEN NULL ELSE COALESCE(v."text", w."description") END
              FROM unnest(${c.ids}::text[], ${c.ciphers}::text[], ${c.jsons}::text[], ${c.texts}::text[], ${c.clears}::boolean[])
                   AS v("id", "cipher", "json", "text", "clear")
             WHERE w."tenantId" = ${ctx.tenantId}
               AND w."id" = v."id"
               AND w."descriptionJson" IS NULL
               AND w."description" = v."cipher"
            RETURNING w."id"`);
        return written.map((r) => r.id);
    }

    // ── Item comments ─────────────────────────────────────────────────

    /** The next page of item comments with a body and no document, deleted ones included. */
    static async pendingCommentPage(db: PrismaTx, ctx: RequestContext, afterId: string | null): Promise<ConversionPage<{ id: string; workItemId: string }>> {
        const after = afterId === null ? Prisma.empty : Prisma.sql`AND c."id" > ${afterId}`;
        const rows = await db.$queryRaw<Array<{ id: string; workItemId: string }>>(Prisma.sql`
            SELECT c."id", c."workItemId"
              FROM "Comment" c
             WHERE c."tenantId" = ${ctx.tenantId}
               AND c."bodyJson" IS NULL
               AND c."workItemId" IS NOT NULL
               ${after}
             ORDER BY c."id" ASC
             LIMIT ${CONVERSION_PAGE_SIZE}`);
        return pageOf(rows);
    }

    /**
     * Lock a page's comments in id order, after their items (the caller locked
     * those first), and read their stored body decrypted and as ciphertext.
     * Only comments of the locked items, still without a document.
     */
    static async lockComments(
        db: PrismaTx,
        ctx: RequestContext,
        items: LockedWorkItemIds,
        ids: readonly string[],
    ): Promise<Array<{ id: string; workItemId: string; text: string; cipher: string }>> {
        const itemIds = [...items];
        if (ids.length === 0 || itemIds.length === 0) return [];
        const ciphers = await db.$queryRaw<Array<{ id: string; workItemId: string; cipher: string }>>(Prisma.sql`
            SELECT c."id", c."workItemId", c."body" AS "cipher"
              FROM "Comment" c
             WHERE c."tenantId" = ${ctx.tenantId}
               AND c."id" = ANY(${[...ids]}::text[])
               AND c."workItemId" = ANY(${itemIds}::text[])
               AND c."bodyJson" IS NULL
             ORDER BY c."id"
               FOR UPDATE`);
        if (ciphers.length === 0) return [];
        const plain = await db.comment.findMany({
            where: { tenantId: ctx.tenantId, id: { in: ciphers.map((c) => c.id) } },
            take: CONVERSION_PAGE_SIZE,
            select: { id: true, body: true },
        });
        const text = new Map(plain.map((p) => [p.id, p.body] as const));
        return ciphers.flatMap((c) => {
            const t = text.get(c.id);
            return typeof t === 'string' ? [{ id: c.id, workItemId: c.workItemId, text: t, cipher: c.cipher }] : [];
        });
    }

    /**
     * Write a page of converted comments of locked items; returns the ids
     * written. A comment's body is NOT NULL, so the caller gives a body that
     * held nothing an empty document and an empty text, never `json: null`.
     */
    static async writeComments(
        db: PrismaTx,
        ctx: RequestContext,
        items: LockedWorkItemIds,
        rows: ReadonlyArray<ConvertedText & { workItemId: string }>,
        encrypt: TenantFieldEncrypter,
    ): Promise<string[]> {
        const held = new Set(items);
        const mine = rows.filter((r) => held.has(r.workItemId) && r.json !== null);
        // (`json: null` is refused above: a comment is never left without a body.)
        if (mine.length === 0) return [];
        const c = columns(mine, encrypt);
        const written = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE "Comment" w
               SET "bodyJson" = v."json",
                   "body" = COALESCE(v."text", w."body")
              FROM unnest(${c.ids}::text[], ${c.ciphers}::text[], ${c.jsons}::text[], ${c.texts}::text[])
                   AS v("id", "cipher", "json", "text")
             WHERE w."tenantId" = ${ctx.tenantId}
               AND w."id" = v."id"
               AND w."workItemId" IS NOT NULL
               AND w."bodyJson" IS NULL
               AND w."body" = v."cipher"
            RETURNING w."id"`);
        return written.map((r) => r.id);
    }

    // ── Item templates ────────────────────────────────────────────────

    /**
     * The next page of item templates with a description and no document,
     * locked in id order. A project holds at most a few hundred templates, so
     * the walk reads the tenant index.
     */
    static async lockPendingTemplatePage(
        db: PrismaTx,
        ctx: RequestContext,
        afterId: string | null,
    ): Promise<ConversionPage<{ id: string; text: string; cipher: string }>> {
        const after = afterId === null ? Prisma.empty : Prisma.sql`AND t."id" > ${afterId}`;
        const ciphers = await db.$queryRaw<Array<{ id: string; cipher: string }>>(Prisma.sql`
            SELECT t."id", t."description" AS "cipher"
              FROM "WorkItemTemplate" t
             WHERE t."tenantId" = ${ctx.tenantId}
               AND t."descriptionJson" IS NULL
               AND t."description" IS NOT NULL
               ${after}
             ORDER BY t."id" ASC
             LIMIT ${CONVERSION_PAGE_SIZE}
               FOR UPDATE`);
        if (ciphers.length === 0) return { rows: [], next: null };
        const plain = await db.workItemTemplate.findMany({
            where: { tenantId: ctx.tenantId, id: { in: ciphers.map((c) => c.id) } },
            take: CONVERSION_PAGE_SIZE,
            select: { id: true, description: true },
        });
        const text = new Map(plain.map((p) => [p.id, p.description] as const));
        const rows = ciphers.flatMap((c) => {
            const t = text.get(c.id);
            return typeof t === 'string' ? [{ id: c.id, text: t, cipher: c.cipher }] : [];
        });
        return { rows, next: ciphers.length === CONVERSION_PAGE_SIZE ? ciphers[ciphers.length - 1]!.id : null };
    }

    /** Write a page of converted item-template descriptions (locked by the page read); returns the ids written. */
    static async writeTemplates(db: PrismaTx, ctx: RequestContext, rows: readonly ConvertedText[], encrypt: TenantFieldEncrypter): Promise<string[]> {
        if (rows.length === 0) return [];
        const c = columns(rows, encrypt);
        const written = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE "WorkItemTemplate" w
               SET "descriptionJson" = v."json",
                   "description" = CASE WHEN v."clear" THEN NULL ELSE COALESCE(v."text", w."description") END
              FROM unnest(${c.ids}::text[], ${c.ciphers}::text[], ${c.jsons}::text[], ${c.texts}::text[], ${c.clears}::boolean[])
                   AS v("id", "cipher", "json", "text", "clear")
             WHERE w."tenantId" = ${ctx.tenantId}
               AND w."id" = v."id"
               AND w."descriptionJson" IS NULL
               AND w."description" = v."cipher"
            RETURNING w."id"`);
        return written.map((r) => r.id);
    }
}
