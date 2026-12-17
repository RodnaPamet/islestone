'use client';

/**
 * The item detail's two page panels, loaded on demand (sub-phase 4.1c;
 * decision 481). "Link a page" (in the Links tab's add row) and "Mentioned in
 * pages" (under the Links tab) live in `page-panels.tsx`, which this module
 * brings in through `React.lazy`, so neither they nor the page reads they make
 * are in a work-item route's first load (`scripts/first-load-js.mjs` holds the
 * figures in CI). `React.lazy` rather than `next/dynamic`: the panels are safe
 * to render on the server, and `next/dynamic`'s own runtime would add about
 * 1 KB of gzip to the routes that do not already carry it (My Work, Workload,
 * an item's page), which is the growth this module exists to avoid. Each shows
 * a placeholder while it loads and, behind an error boundary as the canvas
 * has, a sentence if its chunk cannot load; the rest of the detail is
 * untouched.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { Component, lazy, Suspense, type ReactNode } from 'react';

const PageLinkPicker = lazy(() => import('./page-panels').then((m) => ({ default: m.PageLinkPicker })));
const MentionedInPagesPanel = lazy(() => import('./page-panels').then((m) => ({ default: m.MentionedInPagesPanel })));
// Sub-phase 4.5b: the item's records, with their start dialog, loaded the same way.
// Sub-phase 5.5a: the changes an import kept, under the Activity, loaded the same way.
const ImportedChanges = lazy(() => import('./imported-changes').then((m) => ({ default: m.ImportedChanges })));
const WorkItemChecklistRecords = lazy(() => import('@/components/checklists/record/WorkItemChecklistRecords').then((m) => ({ default: m.WorkItemChecklistRecords })));

/** The placeholder while a panel's chunk loads: the shape of a control, nothing to read. */
function Loading({ className }: { className: string }) {
    return <div aria-hidden="true" data-testid="page-panel-loading" className={`animate-pulse rounded-md bg-bg-muted ${className}`} />;
}

class PagePanelBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
    override state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    override render() {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

function Failed() {
    const tPagePanel = useTranslations('workItems');
    return (
        <p role="alert" className="text-sm text-content-muted">
            {tPagePanel('detail.pagePanelFailed')}
        </p>
    );
}

/** "Link a page" (decision 353), loaded when the Links tab's add row shows. */
export function LazyPageLinkPicker({ workItemId }: { workItemId: string }) {
    return (
        <PagePanelBoundary fallback={<Failed />}>
            <Suspense fallback={<Loading className="h-9 w-48" />}>
                <PageLinkPicker workItemId={workItemId} />
            </Suspense>
        </PagePanelBoundary>
    );
}

/** "Mentioned in pages" (decision 353), loaded when the Links tab opens. */
export function LazyMentionedInPagesPanel({ workItemId }: { workItemId: string }) {
    return (
        <PagePanelBoundary fallback={<Failed />}>
            <Suspense fallback={<Loading className="h-6 w-64" />}>
                <MentionedInPagesPanel workItemId={workItemId} />
            </Suspense>
        </PagePanelBoundary>
    );
}

/**
 * The item's "Checklist records" section (4.5b, decision 479), loaded when the
 * Overview shows. It draws nothing while it loads or when its chunk cannot
 * load: the section is absent for an item with no record anyway.
 */
export function LazyWorkItemChecklistRecords({ workItemId, project }: { workItemId: string; project: { id: string; name: string; keyPrefix: string } | null }) {
    return (
        <PagePanelBoundary fallback={null}>
            <Suspense fallback={null}>
                <WorkItemChecklistRecords workItemId={workItemId} project={project} />
            </Suspense>
        </PagePanelBoundary>
    );
}

/** The changes an import kept on the item (5.5a), under the Activity; nothing while it loads. */
export function LazyImportedChanges({ workItemId }: { workItemId: string }) {
    return (
        <PagePanelBoundary fallback={<Failed />}>
            <Suspense fallback={null}>
                <ImportedChanges workItemId={workItemId} />
            </Suspense>
        </PagePanelBoundary>
    );
}
