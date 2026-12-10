/**
 * Item text in a request (sub-phase 4.1g; docs/porting/maps/4.1.md, "The
 * API's shapes"; owner decisions 340 and 372).
 *
 * A work item's description, an item comment's body, an item template's
 * description and a page comment's body take either shape, for good:
 *   - an item-text document (`{ type: 'doc', content: [...] }`), parsed node
 *     by node, mark by mark and attribute by attribute by
 *     `sanitizeRichTextDocument` in the usecase, which refuses what the
 *     item-text set does not know with 400 `RICH_TEXT_INVALID` and the path
 *     (so the schema checks only that it is an object: one door, one refusal);
 *   - a plain string, capped at the field's old length and converted by its
 *     lines (decision 370's rule, never Markdown) into a document as the
 *     writer's own (decision 372).
 *
 * Client-safe (zod only). Written fresh for Islestone.
 */
import { z } from 'zod';

/** A document in a request: an object, checked node by node in the usecase. */
export const ItemTextDocumentInputSchema = z.record(z.string(), z.unknown());

/** Item text in a request: a document, or a plain string of at most `maxString` characters. */
export function itemTextInputSchema(maxString: number) {
    return z.union([z.string().max(maxString), ItemTextDocumentInputSchema]);
}
