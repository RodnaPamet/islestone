/**
 * Item text on the server (sub-phase 4.1g; docs/porting/maps/4.1.md, "Rich
 * text in work items (4.1g; decision 340)"; docs/work-items.md, "Rich text
 * (4.1g)"; owner decisions 340 and 368 to 374).
 *
 * A work item's description, an item comment's body and an item template's
 * description are one format: an item-text document (`src/lib/pages/item-text.ts`),
 * stored encrypted as JSON (`WorkItem.descriptionJson`, `Comment.bodyJson`,
 * `WorkItemTemplate.descriptionJson`) beside its plain-text projection in the
 * existing column (`description`, `body`), written together in one statement
 * (`tests/guards/item-text-columns-together.test.ts`).
 *
 * Two doors:
 *
 *   - `itemTextFromInput`: what a request, a template or a projection brings.
 *     A document is validated and sanitised (`sanitizeRichTextDocument`, 400
 *     `RICH_TEXT_INVALID` naming the path); a plain string is accepted for
 *     good and converted by its lines (decisions 370 and 372), its `<@userId>`
 *     tokens mention people only for a person's own write (decision 374, the
 *     caller's `mentions`). The projection is always computed here, never
 *     taken from the caller. A text with nothing a reader would see is `null`.
 *   - `itemTextFromStored`: a stored row as a document. A row whose document
 *     is missing (not converted yet), unreadable, or whose projection is not
 *     the stored text (written by the previous image during a roll, which
 *     knew only the text column) is read from its text through the converter,
 *     a token becoming a mention only where the source's `Mention` rows name
 *     the person (decision 370). So no text is shown from a stale document;
 *     the row is written again on its next write or by the conversion job.
 *
 * Written fresh for Islestone.
 */
import { mentionIdsOf } from '../domain/mention';
import { ValidationError } from '@/lib/errors/types';
import { EVERY_TOKEN, NO_MENTIONS, normaliseItemPlainText, plainTextToItemText, type MentionAllowance } from '@/lib/pages/convert-plain-text';
import { itemTextHasContent, itemTextPlainText, type ItemTextDocument } from '@/lib/pages/item-text';
import { sanitizeRichTextDocument } from '@/lib/security/sanitize';

export { EVERY_TOKEN, NO_MENTIONS, type MentionAllowance };

/** What a request may send as item text: a document, a plain string, or nothing. */
export type ItemTextInput = string | ItemTextDocument | Readonly<Record<string, unknown>> | null | undefined;

/** Item text ready to store: the document, its JSON and its projection, and the people its nodes name. */
export interface ItemText {
    document: ItemTextDocument;
    /** The JSON stored in the `…Json` column (encrypted by the manifest). */
    json: string;
    /** The plain-text projection stored in the text column. */
    plainText: string;
    /** The people the document's mention nodes name (`mentionIdsOf`). */
    mentionIds: string[];
}

/** The noun a refusal names. */
export type ItemTextField = 'description' | 'comment';

function ready(document: ItemTextDocument): ItemText {
    return { document, json: JSON.stringify(document), plainText: itemTextPlainText(document), mentionIds: mentionIdsOf(document) };
}

/**
 * A request's (or a template's, or a projection's) item text, validated and
 * ready to store; `null` when it holds nothing a reader would see. A
 * malformed document is 400 `RICH_TEXT_INVALID` with its path and problem,
 * never its text.
 */
export function itemTextFromInput(raw: ItemTextInput | unknown, opts: { field: ItemTextField; mentions?: MentionAllowance }): ItemText | null {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'string') {
        const doc = plainTextToItemText(raw, opts.mentions ?? NO_MENTIONS);
        return doc ? ready(doc) : null;
    }
    const result = sanitizeRichTextDocument(raw);
    if (!result.ok) {
        const noun = opts.field === 'comment' ? "The comment's text" : 'The description';
        throw new ValidationError(`${noun} is not valid at ${result.refusal.path}: ${result.refusal.problem}`, {
            reason: 'RICH_TEXT_INVALID',
            path: result.refusal.path,
            problem: result.refusal.problem,
        });
    }
    return itemTextHasContent(result.document) ? ready(result.document) : null;
}

/** A stored document, or `null` when the JSON is not one (never thrown: the text is read instead). */
function parseStoredDocument(json: string): ItemTextDocument | null {
    try {
        const parsed: unknown = JSON.parse(json);
        if (parsed && typeof parsed === 'object' && (parsed as { type?: unknown }).type === 'doc' && Array.isArray((parsed as { content?: unknown }).content)) {
            return parsed as ItemTextDocument;
        }
    } catch {
        // Unreadable: read from the text.
    }
    return null;
}

/**
 * Does a document's projection match the stored text? A row the new image or
 * the conversion job wrote holds the projection exactly; the map compares
 * after the converter's whitespace normalisation, so that is accepted too
 * (both sides normalised: a code block's own blank lines and trailing spaces
 * must not make a formatted row read as stale). A row the previous image
 * wrote during a roll holds other words.
 */
function projectsTo(doc: ItemTextDocument, text: string): boolean {
    const projection = itemTextPlainText(doc);
    return projection === text || normaliseItemPlainText(projection) === normaliseItemPlainText(text);
}

/** Is the stored document the one the stored text projects (`projectsTo`)? */
export function storedItemTextIsCurrent(text: string | null, json: string | null): boolean {
    if (!text) return json === null;
    if (json === null) return false;
    const doc = parseStoredDocument(json);
    return doc !== null && projectsTo(doc, text);
}

/**
 * A stored row's document: its JSON while it is current, else its text
 * converted, a token a mention only where `recorded` (the source's `Mention`
 * rows) names the person. `null` for a row with no text.
 */
export function itemTextFromStored(text: string | null | undefined, json: string | null | undefined, recorded: Iterable<string> = []): ItemTextDocument | null {
    if (!text) return null;
    if (json) {
        const doc = parseStoredDocument(json);
        if (doc && projectsTo(doc, text)) return doc;
    }
    const allowed = new Set(recorded);
    return plainTextToItemText(text, (id) => allowed.has(id));
}

/** The person's own plain string names people by its tokens (decision 374); anyone else's names nobody. */
export function tokenAllowance(personWrite: boolean): MentionAllowance {
    return personWrite ? EVERY_TOKEN : NO_MENTIONS;
}
