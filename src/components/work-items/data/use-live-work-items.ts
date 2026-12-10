'use client';

/**
 * The live views' seam for work items (sub-phase 4.3b; owner decisions 429
 * and 430; docs/live-updates.md, "The live views"). Every read that shows
 * work items (the list and each board column, the detail, the timeline, the
 * calendar, a page's chips) calls it while mounted: it hears the work-item
 * notices and hands each to `live-work-items.ts`, loaded with a dynamic
 * `import()` the first time one arrives, so no page's first load carries the
 * placement. Several mounted reads hear the same notice; the handler takes
 * it once.
 *
 * Written fresh for Islestone.
 */
import { useSWRConfig } from 'swr';

import { useChangeNotices } from '@/components/live/live-updates';
import type { ChangeNoticeKind } from '@/lib/live/notice-schema';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

/** The kinds the work-item views place or re-read on. */
export const WORK_ITEM_NOTICE_KINDS: readonly ChangeNoticeKind[] = ['workItem', 'workItemOrder', 'workItemPart', 'resync', 'project', 'cycle', 'milestone'];

const loadHandler = () => import('./live-work-items');

export function useLiveWorkItems(enabled = true): void {
    const apiUrl = useTenantApiUrl();
    const { mutate, cache } = useSWRConfig();
    useChangeNotices(enabled ? WORK_ITEM_NOTICE_KINDS : [], (notice) => {
        void loadHandler()
            .then((m) => m.hearWorkItemNotice(notice, { apiUrl, mutate, cache }))
            .catch(() => {
                // The chunk did not load: the reads revalidate on focus, as before 4.3b.
            });
    });
}
