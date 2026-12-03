'use client';

/**
 * A canvas page's body area (sub-phase 4.2a; decision 376; `docs/canvas.md`).
 *
 * The editor (`CanvasEditor.tsx`, the only file that loads tldraw) comes in
 * through `next/dynamic` with `ssr: false`, so none of tldraw's code is in any
 * route's first load (`scripts/first-load-js.mjs` holds that in CI), behind
 * an error boundary that says the canvas could not load. In 4.2a the canvas
 * opens empty and read-only: there is nothing to save to until 4.2b's binding
 * to the collaboration server. Under the `md` width it says so in the words
 * of decision 391 ("Open on a larger screen to edit").
 *
 * The frame is a fixed height in the page's own scroll container; nothing of
 * Islestone's sits over the canvas, and its bottom-right corner, where
 * tldraw's watermark is, is never covered or clipped (ADR 0001 D3).
 *
 * Written fresh for Islestone.
 */
import dynamic from 'next/dynamic';
import { useTranslations } from 'next-intl';
import { Component, type ReactNode } from 'react';

import { Skeleton } from '@inflect/ui/components/ui/skeleton';
import { useTheme } from '@/components/theme/ThemeProvider';

const CanvasEditor = dynamic(() => import('./CanvasEditor'), {
    ssr: false,
    loading: () => <Skeleton className="h-full w-full" />,
});

class CanvasBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
    override state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    override render() {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

export function CanvasBody({ pageId }: { pageId: string }) {
    const t = useTranslations('pages.canvas');
    const { theme } = useTheme();
    return (
        <div className="space-y-tight" data-testid="canvas-body" data-page-id={pageId}>
            <p role="status" className="text-xs text-content-muted" data-testid="canvas-body-status">
                <span className="hidden md:inline">{t('readOnly')}</span>
                <span className="md:hidden">{t('smallScreen')}</span>
            </p>
            <section aria-label={t('label')} className="h-[65vh] min-h-[24rem] w-full rounded-md border border-border-default">
                <CanvasBoundary
                    fallback={<p className="p-6 text-sm text-content-muted">{t('failedToLoad')}</p>}
                >
                    <CanvasEditor theme={theme === 'dark' ? 'dark' : 'light'} readOnly />
                </CanvasBoundary>
            </section>
        </div>
    );
}
