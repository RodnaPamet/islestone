/**
 * The rows read and the list's `ids` filter (sub-phase 4.3a; docs/live-updates.md,
 * "Placing a changed item"; owner decision 430): client-safe limits and the
 * rows read's answer. Written fresh for Islestone.
 */
import type { WorkItemRow } from './types';

/** At most this many ids in one rows read (`GET /work-items/rows?ids=`). */
export const WORK_ITEM_ROWS_MAX = 100;

/** At most this many ids in the list's `ids` filter (`GET /work-items?…&ids=`). */
export const WORK_ITEM_IDS_FILTER_MAX = 100;

/**
 * One answered id: the item's list row, or `access: 'none'`, the same for a
 * missing, deleted or invisible item (a reader learns nothing from the
 * difference). The client removes a `none` row from every list it holds.
 */
export type WorkItemRowAnswer = (WorkItemRow & { access: 'read' }) | { id: string; access: 'none' };
