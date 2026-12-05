/**
 * The work-item references a page holds (sub-phase 4.1c; docs/pages.md,
 * "Mentions, embeds and links"; owner decision 353): the refs read's answer
 * and the item detail's "Mentioned in pages". Client-safe shapes and limits.
 * Written fresh for Islestone.
 */
import type { PageKind, WorkflowStateCategory } from '@prisma/client';

import type { ReviewSummary } from '@/app-layer/domain/review-steps';

/** At most this many ids in one refs read (`GET /work-items/refs?ids=`). */
export const WORK_ITEM_REFS_MAX = 100;

/** At most this many pages and canvases in "Mentioned in pages and canvases" (`GET /work-items/:id/pages`). */
export const MENTIONING_PAGES_MAX = 50;

/**
 * One chip: the item's current key, title, state, assignee, due date and
 * review mark; or `access: 'none'`, the same for a missing, deleted or
 * invisible item (a reader learns nothing from the difference).
 */
export type WorkItemRef =
    | {
          id: string;
          access: 'read';
          key: string;
          title: string;
          stateName: string;
          stateCategory: WorkflowStateCategory;
          assigneeId: string | null;
          /** `YYYY-MM-DD`, date-only. */
          dueDate: string | null;
          review: ReviewSummary | null;
      }
    | { id: string; access: 'none' };

/** A page or canvas that names an item, as the caller may read it. */
export interface MentioningPage {
    id: string;
    title: string;
    /** A text page names the item in its text; a canvas holds a work item shape of it (4.2c). */
    kind: PageKind;
    projectId: string | null;
    /** When the page first named the item (ISO). */
    firstSeenAt: string;
}

export interface MentioningPages {
    pages: MentioningPage[];
    /** False when the caller does not read pages (`pages.view`): the list is empty for them. */
    readsPages: boolean;
}

/** The refs read's query: the ids, comma-separated. */
export function parseRefIds(raw: string | null | undefined, max: number): string[] | null {
    if (!raw) return [];
    const ids = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
    if (ids.length > max || ids.some((id) => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) return null;
    return ids;
}
