'use client';

/**
 * "Here now", loaded on demand (sub-phase 4.3c; decision 433): the item's and
 * the page's rows live in modules this one brings in through `React.lazy`,
 * so neither the provider's code nor the presence room's is in a route's
 * first load (`scripts/first-load-js.mjs` holds the figures in CI).
 * `React.lazy` rather than `next/dynamic`, as the item detail's page panels
 * (`lazy-page-panels.tsx`), so the routes that do not already carry
 * `next/dynamic`'s runtime do not grow by it. Nothing shows while a chunk
 * loads, and nothing if it cannot: "Here now" is an aid, and the rest of the
 * view is untouched.
 *
 * Written fresh for Islestone.
 */
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { Component, lazy, Suspense, type ReactNode } from 'react';

import type { PresenceDoing } from '@/lib/collab/presence';

const ItemHereNow = lazy(() => import('./ItemHereNow'));
const PageHereNow = lazy(() => import('./PageHereNow'));

class QuietBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    override state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    override render() {
        return this.state.failed ? null : this.props.children;
    }
}

export function LazyItemHereNow({ workItemId, doing }: { workItemId: string; doing: PresenceDoing }) {
    return (
        <QuietBoundary>
            <Suspense fallback={null}>
                <ItemHereNow workItemId={workItemId} doing={doing} />
            </Suspense>
        </QuietBoundary>
    );
}

export function LazyPageHereNow({ provider }: { provider: HocuspocusProvider }) {
    return (
        <QuietBoundary>
            <Suspense fallback={null}>
                <PageHereNow provider={provider} />
            </Suspense>
        </QuietBoundary>
    );
}
