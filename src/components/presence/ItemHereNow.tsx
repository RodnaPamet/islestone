'use client';

/**
 * "Here now" on an item's detail, page and sheet (sub-phase 4.3c; decision
 * 433). Loaded on demand (`next/dynamic`) by the detail, so the provider's
 * code is not in any route's first load.
 *
 * Written fresh for Islestone.
 */
import type { PresenceDoing } from '@/lib/collab/presence';

import { HereNow } from './HereNow';
import { useItemPresence } from './use-item-presence';

export default function ItemHereNow({ workItemId, doing }: { workItemId: string; doing: PresenceDoing }) {
    const people = useItemPresence(workItemId, doing);
    return <HereNow people={people} />;
}
