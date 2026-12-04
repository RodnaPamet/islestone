/**
 * A text field's draft beside the server's text (sub-phase 4.3b; docs/live-
 * updates.md, "The live views"). With change notices the item under an open
 * detail changes while a person types: the draft follows the server only
 * while it is not being changed, and a kept draft is saved on the version it
 * started from, so a change someone else made meanwhile comes back as the
 * versioned write's conflict ("changed by someone else"), never overwritten.
 *
 * Pure. Written fresh for Islestone.
 */
import type { WorkItemRow } from '@/lib/work-items/types';

/** The server's text a draft was started from, and the item's version then. */
export interface DraftBase {
    text: string;
    version: number;
}

/**
 * The server's text changed (or arrived): a draft equal to what it started
 * from (or none yet) takes the new text and base; a changed draft is kept,
 * with its old base. `text` is the draft's new value, or `null` to keep it.
 */
export function followDraft(base: DraftBase | null, draft: string, server: DraftBase): { base: DraftBase; text: string | null } {
    if (base === null || draft === base.text) return { base: server, text: server.text === draft ? null : server.text };
    if (draft === server.text) return { base: server, text: null };
    return { base, text: null };
}

/**
 * The row a draft's save is sent on: the version and text it started from,
 * when the server's has moved since (so the write's conflict rule decides);
 * the row itself otherwise.
 */
export function draftBasis(row: WorkItemRow, field: 'title' | 'description', base: DraftBase | null): WorkItemRow {
    if (!base || base.version === row.version) return row;
    return { ...row, version: base.version, [field]: field === 'description' && base.text === '' ? null : base.text };
}
