/**
 * A test's view of item text (sub-phase 4.1g): the plain-text projection of a
 * description's or comment's document as the API answers it, so a suite that
 * asserts on words keeps asserting on words.
 */
import { itemTextPlainText, type ItemTextDocument } from '@/lib/pages/item-text';

export function textOf(doc: ItemTextDocument | null | undefined): string | null {
    return doc ? itemTextPlainText(doc) : null;
}
