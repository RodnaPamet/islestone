/**
 * Converting stored plain text to item-text documents (sub-phase 4.1g;
 * docs/porting/maps/4.1.md, "Converting what exists"; docs/work-items.md,
 * "Rich text (4.1g)"; owner decisions 340, 369, 370 and 373).
 *
 * `convertItemTexts` converts one workspace's descriptions, item comments and
 * item-template descriptions that hold text and no document, each kind a
 * keyset walk in pages of `CONVERSION_PAGE_SIZE` (`ItemTextConversionRepository`),
 * each page in its own transaction and reading only its own rows:
 *
 *   - descriptions: the page's items locked in id order (`lockForWrite`),
 *     each text converted by its lines (`plainTextToItemText`), a
 *     `<@userId>` token a mention node only where the description's
 *     `Mention` row names the person (decision 370);
 *   - comments: the page's items locked first, then its comments (in id
 *     order), the same, by the comment's rows;
 *   - item templates: locked in id order, converted with no mentions (a
 *     template records none, decision 129).
 *
 * Each row is written with its document beside its text, the text rewritten
 * only where the converter's whitespace normalisation changed it, and each
 * description and comment's search vector replaced from the projection in the
 * same transaction, keeping its time (`{ keepTime: true }`, decision 250's
 * "recent"). The conversion is not an edit: it bumps no version, writes no
 * `editedAt` or `updatedAt`, records no mention, rings no bell and writes one
 * counts-only `RICH_TEXT_CONVERTED` per workspace and run (decision 373), and
 * nothing when nothing was left. The marked answer's lock (decision 113) is a
 * rule for people; a marked comment is converted like any other.
 *
 * A run converts at most `MAX_CONVERSION_PAGES` pages of each kind; the next
 * night continues. `requestRichTextConversion` is an admin's on-demand run for
 * their own workspace (`admin.manage`), audited, run by the job as that admin,
 * re-resolved when it runs.
 *
 * Written fresh for Islestone.
 */
import { logEvent } from '../events/audit';
import { enqueue } from '../jobs/queue';
import { assertCanManageWorkConfig } from '../policies/work-config.policies';
import { CONVERSION_PAGE_SIZE, ItemTextConversionRepository, type ConvertedText } from '../repositories/ItemTextConversionRepository';
import { MentionRepository } from '../repositories/MentionRepository';
import { SearchVectorRepository } from '../repositories/SearchVectorRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { plainTextToItemText, type MentionAllowance } from '@/lib/pages/convert-plain-text';
import { itemTextPlainText } from '@/lib/pages/item-text';
import { tenantFieldEncrypter, type TenantFieldEncrypter } from '@/lib/security/tenant-field-encryption';

/** Pages of each kind one run converts per workspace. */
export const MAX_CONVERSION_PAGES = 200;

/** An item comment's body is NOT NULL: one that held nothing becomes this document and an empty text. */
const EMPTY_COMMENT_JSON = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] });

export interface RichTextConversionResult {
    descriptions: number;
    comments: number;
    templates: number;
    /** False when a kind stopped at its page cap (the next run continues). */
    complete: boolean;
}

/** One text converted: the document's JSON and projection, and whether the text column changes. */
interface Converted {
    json: string | null;
    projection: string | null;
    /** The projection to write over the stored text, or `null` to keep it. */
    text: string | null;
}

function convert(text: string, mentions: MentionAllowance): Converted {
    const doc = plainTextToItemText(text, mentions);
    if (!doc) return { json: null, projection: null, text: null };
    const projection = itemTextPlainText(doc);
    // The words never change; only whitespace the normalisation dropped.
    return { json: JSON.stringify(doc), projection, text: projection === text ? null : projection };
}

function allowanceOf(rows: ReadonlyMap<string, ReadonlySet<string>>, key: string): MentionAllowance {
    const named = rows.get(key);
    return named ? (id) => named.has(id) : () => false;
}

/** Walk one kind to its end or its cap, a page a transaction. */
async function walk(
    ctx: RequestContext,
    step: (db: PrismaTx, cursor: string | null) => Promise<{ written: number; next: string | null }>,
): Promise<{ written: number; ended: boolean }> {
    let written = 0;
    let cursor: string | null = null;
    for (let pages = 0; pages < MAX_CONVERSION_PAGES; pages++) {
        const at: string | null = cursor;
        // guardrail-allow: n+1 — one transaction per bounded page of the keyset walk.
        const page: { written: number; next: string | null } = await runInTenantContext(ctx, (db) => step(db, at));
        written += page.written;
        cursor = page.next;
        if (cursor === null) return { written, ended: true };
    }
    return { written, ended: false };
}

async function descriptionsPage(db: PrismaTx, ctx: RequestContext, cursor: string | null, encrypt: TenantFieldEncrypter) {
    const page = await ItemTextConversionRepository.pendingDescriptionPage(db, ctx, cursor);
    const locked = await WorkItemRepository.lockForWrite(db, ctx, page.rows.map((r) => r.id));
    const rows = await ItemTextConversionRepository.descriptions(db, ctx, locked);
    const mentions = await MentionRepository.listForConversion(db, ctx, { workItemIds: rows.map((r) => r.id) });
    const converted = rows.map((r) => ({ id: r.id, cipher: r.cipher, ...convert(r.text, allowanceOf(mentions, r.id)) }));
    const written = new Set(
        await ItemTextConversionRepository.writeDescriptions(
            db,
            ctx,
            locked,
            converted.map((c): ConvertedText => ({ id: c.id, cipher: c.cipher, json: c.json, text: c.text })),
            encrypt,
        ),
    );
    for (const c of converted) {
        if (!written.has(c.id)) continue;
        // guardrail-allow: n+1 — one vector per converted description of a bounded page (CONVERSION_PAGE_SIZE).
        await SearchVectorRepository.replaceForSource(db, ctx, { workItemId: c.id, commentId: null }, c.projection, { keepTime: true });
    }
    return { written: written.size, next: page.next };
}

async function commentsPage(db: PrismaTx, ctx: RequestContext, cursor: string | null, encrypt: TenantFieldEncrypter) {
    const page = await ItemTextConversionRepository.pendingCommentPage(db, ctx, cursor);
    // Items first, in id order, then their comments (a write's lock order).
    const locked = await WorkItemRepository.lockForWrite(db, ctx, page.rows.map((r) => r.workItemId));
    const rows = await ItemTextConversionRepository.lockComments(db, ctx, locked, page.rows.map((r) => r.id));
    const mentions = await MentionRepository.listForConversion(db, ctx, { commentIds: rows.map((r) => r.id) });
    const converted = rows.map((r) => {
        const c = convert(r.text, allowanceOf(mentions, r.id));
        // A body that held nothing: an empty document and an empty text (the column is NOT NULL).
        const blank = c.json === null;
        return {
            id: r.id,
            workItemId: r.workItemId,
            cipher: r.cipher,
            json: blank ? EMPTY_COMMENT_JSON : c.json,
            text: blank ? (r.text === '' ? null : '') : c.text,
            projection: c.projection,
        };
    });
    const written = new Set(await ItemTextConversionRepository.writeComments(db, ctx, locked, converted, encrypt));
    for (const c of converted) {
        if (!written.has(c.id)) continue;
        // guardrail-allow: n+1 — one vector per converted comment of a bounded page (CONVERSION_PAGE_SIZE).
        await SearchVectorRepository.replaceForSource(db, ctx, { workItemId: c.workItemId, commentId: c.id }, c.projection, { keepTime: true });
    }
    return { written: written.size, next: page.next };
}

async function templatesPage(db: PrismaTx, ctx: RequestContext, cursor: string | null, encrypt: TenantFieldEncrypter) {
    const page = await ItemTextConversionRepository.lockPendingTemplatePage(db, ctx, cursor);
    // A template records no mentions (decision 129): its tokens stay text.
    const converted = page.rows.map((r): ConvertedText => {
        const c = convert(r.text, () => false);
        return { id: r.id, cipher: r.cipher, json: c.json, text: c.text };
    });
    const written = await ItemTextConversionRepository.writeTemplates(db, ctx, converted, encrypt);
    return { written: written.length, next: page.next };
}

/** Convert one workspace's stored text (see the module comment). */
export async function convertItemTexts(ctx: RequestContext, opts: { requested?: boolean } = {}): Promise<RichTextConversionResult> {
    const encrypt = await tenantFieldEncrypter(ctx.tenantId);
    const descriptions = await walk(ctx, (db, cursor) => descriptionsPage(db, ctx, cursor, encrypt));
    const comments = await walk(ctx, (db, cursor) => commentsPage(db, ctx, cursor, encrypt));
    const templates = await walk(ctx, (db, cursor) => templatesPage(db, ctx, cursor, encrypt));
    const result: RichTextConversionResult = {
        descriptions: descriptions.written,
        comments: comments.written,
        templates: templates.written,
        complete: descriptions.ended && comments.ended && templates.ended,
    };
    if (result.descriptions + result.comments + result.templates > 0 || opts.requested) {
        // Counts only: never a word of the text, never a row's id.
        await runInTenantContext(ctx, (db) =>
            logEvent(db, ctx, {
                action: 'RICH_TEXT_CONVERTED',
                entityType: 'WorkItem',
                entityId: ctx.tenantId,
                details: `Converted ${result.descriptions} description, ${result.comments} comment and ${result.templates} item template text(s) to rich text`,
                detailsJson: {
                    category: 'custom',
                    event: 'rich_text_converted',
                    descriptions: result.descriptions,
                    comments: result.comments,
                    templates: result.templates,
                    complete: result.complete,
                    pageSize: CONVERSION_PAGE_SIZE,
                },
            }),
        );
    }
    return result;
}

/**
 * An admin asks for the conversion of their workspace now (`POST
 * /api/t/:slug/admin/rich-text-conversion`, `admin.manage`). Audited here;
 * the job re-resolves the admin when it runs and refuses if they are gone.
 */
export async function requestRichTextConversion(ctx: RequestContext): Promise<{ queued: true; jobId: string | null }> {
    assertCanManageWorkConfig(ctx);
    await runInTenantContext(ctx, (db) =>
        logEvent(db, ctx, {
            action: 'RICH_TEXT_CONVERSION_REQUESTED',
            entityType: 'WorkItem',
            entityId: ctx.tenantId,
            details: "Requested the conversion of the workspace's descriptions and comments to rich text",
            detailsJson: { category: 'custom', event: 'rich_text_conversion_requested' },
        }),
    );
    const job = await enqueue('rich-text-conversion', { tenantId: ctx.tenantId, requestedByUserId: ctx.userId });
    return { queued: true, jobId: job.id ?? null };
}
