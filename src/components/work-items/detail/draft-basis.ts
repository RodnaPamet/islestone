/**
 * A text field's draft beside the server's text (sub-phase 4.3b; docs/live-
 * updates.md, "The live views"). With change notices the item under an open
 * detail changes while a person types: the draft follows the server only
 * while it is not being changed, and a kept draft is saved on the version it
 * started from, so a change someone else made meanwhile comes back as the
 * versioned write's conflict ("changed by someone else"), never overwritten.
 *
 * The title's draft is a string; the description's is an item-text document
 * (4.1g), compared by its content (`same`), never by object identity.
 *
 * Pure. Written fresh for Islestone.
 */
import type { WorkItemRow } from '@/lib/work-items/types';

/** The server's text a draft was started from, and the item's version then. */
export interface DraftBase<T = string> {
    text: T;
    version: number;
}

/**
 * The server's text changed (or arrived): a draft equal to what it started
 * from (or none yet) takes the new text and base; a changed draft is kept,
 * with its old base. `text` is the draft's new value, or `null` to keep it
 * (`adopted` says which, since a document's value may itself be `null`).
 */
export function followDraft<T>(
    base: DraftBase<T> | null,
    draft: T,
    server: DraftBase<T>,
    same: (a: T, b: T) => boolean = Object.is,
): { base: DraftBase<T>; text: T | null; adopted: boolean } {
    if (base === null || same(draft, base.text)) {
        const adopted = !same(server.text, draft);
        return { base: server, text: adopted ? server.text : null, adopted };
    }
    if (same(draft, server.text)) return { base: server, text: null, adopted: false };
    return { base, text: null, adopted: false };
}

/**
 * The row a draft's save is sent on: the version and text it started from,
 * when the server's has moved since (so the write's conflict rule decides);
 * the row itself otherwise.
 */
export function draftBasis<T>(row: WorkItemRow, field: 'title' | 'description', base: DraftBase<T> | null): WorkItemRow {
    if (!base || base.version === row.version) return row;
    return { ...row, version: base.version, [field]: field === 'description' && base.text === '' ? null : base.text };
}
