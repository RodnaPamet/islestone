'use client';

/**
 * "Here now" beside a page's title (sub-phase 4.3c; decisions 433 and 434):
 * the people in the page's own collaboration document, read from its
 * awareness, so a page needs no presence room. A page's carets show where
 * each person is, so the row names who is here, dimmed when away, and not
 * what they are doing.
 *
 * Loaded on demand by the page's view, once the page's provider exists.
 *
 * Written fresh for Islestone.
 */
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useEffect, useState } from 'react';

import { hereNowPeople, type HereNowPeople } from '@/lib/collab/presence';
import { useCurrentUserId } from '@/lib/tenant-context-provider';

import { HereNow } from './HereNow';

export default function PageHereNow({ provider }: { provider: HocuspocusProvider }) {
    const viewerUserId = useCurrentUserId();
    const [people, setPeople] = useState<HereNowPeople>({ shown: [], more: [] });
    useEffect(() => {
        const awareness = provider.awareness;
        if (!awareness) return;
        const read = () => setPeople(hereNowPeople(awareness.getStates() as Map<number, Record<string, unknown>>, viewerUserId, { withDoing: false }));
        read();
        awareness.on('change', read);
        return () => awareness.off('change', read);
    }, [provider, viewerUserId]);
    return <HereNow people={people} />;
}
