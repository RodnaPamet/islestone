'use client';

/**
 * An electrical design's drawing on its print view (sub-phase 4.6d; owner
 * decision 408; `docs/electrical.md`, "Tables, export and print"): the
 * stored projection's records drawn read-only by the versions view's
 * preview (`CanvasVersionPreview`: a scratch document in this tab, no
 * provider, nothing connected, sent or stored), loaded on demand with the
 * workspace's provider (`ElectricalPrintCanvas`) so the print view's first
 * load carries neither tldraw nor the provider. It is `React.lazy`, never
 * `next/dynamic`, whose runtime would grow the route's first load (4.1g's
 * rule), and it is mounted only in the browser: the server renders the
 * placeholder, so tldraw is never rendered there. The browser prints what it
 * draws; the tables beside it are the server's.
 *
 * Written fresh for Islestone.
 */
import { lazy, Suspense, useSyncExternalStore } from 'react';

import { Skeleton } from '@inflect/ui/components/ui/skeleton';

import type { ElectricalPrintCanvasProps } from './ElectricalPrintCanvas';

const ElectricalPrintCanvas = lazy(() => import('./ElectricalPrintCanvas'));

const noSubscription = () => () => {};

export function ElectricalPrintDrawing(props: ElectricalPrintCanvasProps) {
    // True in the browser, false while the server renders: the drawing is the browser's.
    const inBrowser = useSyncExternalStore(
        noSubscription,
        () => true,
        () => false,
    );
    const placeholder = <Skeleton className="h-[36rem] w-full" />;
    return (
        <div data-testid="electrical-print-drawing">
            {inBrowser ? (
                <Suspense fallback={placeholder}>
                    <ElectricalPrintCanvas {...props} />
                </Suspense>
            ) : (
                placeholder
            )}
        </div>
    );
}
