'use client';

/**
 * A canvas page's body area (sub-phase 4.2a, editing since 4.2b; decisions
 * 376, 387 to 391; `docs/canvas.md`).
 *
 * The canvas rides the page's collaboration document (`usePageCollaboration`,
 * the text page's hook: the same token route, socket, reattach and access),
 * and the editor (`CanvasEditor.tsx`, the only file that loads tldraw) binds
 * a tldraw store to that document (`src/lib/canvas/yjs-binding.ts`). The
 * editor comes in through `next/dynamic` with `ssr: false`, so none of
 * tldraw's code is in any route's first load (`scripts/first-load-js.mjs`
 * holds that in CI), behind an error boundary that says the canvas could not
 * load and shows its text when a store has written one. It mounts once the
 * document has synced, so the binding starts from what the server holds.
 *
 * The status line says what the connection and the binding are doing, in
 * the server's words: connecting, offline, read only (the person's access),
 * saved by another version (the document's tldraw schema or revision is not
 * this client's), too large, "This canvas is full" with the count (the
 * binding held a cap, or the server refused a store past one), and how many
 * changes were not kept because the canvas schema refused them.
 *
 * Under the `md` width the canvas is the read-only preview (decision 391:
 * pan and zoom, "Open on a larger screen to edit"), the adapter's
 * `preview` variant over the same live document.
 *
 * Since 4.2c the page hands down, for a reader of work items, the view
 * configuration and what the canvas offers with them (`canvasAffordances`,
 * asked on the server); the editor's own chunk loads the work item cards,
 * the bar and its dialogs, so none of them is in the route's first load.
 *
 * The page's provider is handed up (`onProvider`), so "Here now" beside the
 * title reads the canvas's awareness, as a text page's does (4.3c).
 *
 * Since 4.2d the editor's tools offer "Tidy up" and PNG and SVG export where
 * `canvasAffordances` says so (to a reader of no work items too), and the
 * error boundary links to the canvas's versions beside its text.
 *
 * The frame is a fixed height in the page's own scroll container; nothing of
 * Islestone's sits over the canvas, and its bottom-right corner, where
 * tldraw's watermark is, is never covered or clipped (ADR 0001 D3).
 *
 * Written fresh for Islestone.
 */
import type { HocuspocusProvider } from '@hocuspocus/provider';
import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Component, useCallback, useEffect, useState, type ReactNode } from 'react';
import type * as Y from 'yjs';

import Link from 'next/link';

import { Skeleton } from '@inflect/ui/components/ui/skeleton';
import { useTheme } from '@/components/theme/ThemeProvider';
import { usePageCollaboration } from '@/components/pages/editor/use-page-collaboration';
import { usePageAttachments } from '@/components/pages/use-page-attachments';
import type { CanvasAffordances } from '@/lib/canvas/work-items';
import type { CanvasBindingStatus } from '@/lib/canvas/yjs-binding';
import { canvasKindOf, type CanvasKind } from '@/lib/canvas/kind';
import type { CanvasPageKind, CanvasStarter } from '@/lib/pages/types';
import type { WorkItemViewConfig } from '@/lib/work-items/types';
import { useCurrentUserId, useTenantHref } from '@/lib/tenant-context-provider';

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

/**
 * What the error boundary shows: that the canvas could not load and, from the
 * live document, its shapes' text in reading order (the store path's own
 * projection, loaded on demand so it is not in the route's first load).
 */
function CanvasTextFallback({ doc, versionsHref, kind }: { doc: Y.Doc; versionsHref: string; kind: CanvasKind }) {
    const tFallback = useTranslations('pages.canvas');
    const [texts, setTexts] = useState<string[]>([]);
    useEffect(() => {
        let gone = false;
        void import('@/lib/canvas/projection').then(({ projectCanvasDoc }) => {
            if (!gone) setTexts(projectCanvasDoc(doc, kind).texts);
        });
        return () => {
            gone = true;
        };
    }, [doc, kind]);
    return (
        <div className="space-y-tight p-6 text-sm text-content-muted" data-testid="canvas-failed">
            <p>{tFallback('failedToLoad')}</p>
            <p>
                <Link href={versionsHref} prefetch={false} className="underline" data-testid="canvas-failed-versions">
                    {tFallback('openVersions')}
                </Link>
            </p>
            {texts.length > 0 && (
                <>
                    <p>{tFallback('itsText')}</p>
                    <ul className="list-disc space-y-tight pl-6 text-content-default">
                        {texts.map((text, i) => (
                            <li key={i} className="whitespace-pre-wrap">
                                {text}
                            </li>
                        ))}
                    </ul>
                </>
            )}
        </div>
    );
}

/** At or above Tailwind's `md` (768px): the editor; below it, the read-only preview (decision 391). */
const MD_QUERY = '(min-width: 768px)';
function useAtLeastMd(): boolean {
    const [matches, setMatches] = useState(true);
    useEffect(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
        const query = window.matchMedia(MD_QUERY);
        const read = () => setMatches(query.matches);
        read();
        query.addEventListener('change', read);
        return () => query.removeEventListener('change', read);
    }, []);
    return matches;
}

export function CanvasBody({
    pageId,
    onProvider,
    work,
    affordances,
    projectId = null,
    title = '',
    canvasKind = null,
    electrical = false,
    starter = null,
}: {
    pageId: string;
    /** The canvas's title: an export's file name (4.2d). */
    title?: string;
    onProvider?: (provider: HocuspocusProvider | null) => void;
    /** The view configuration, for a reader of work items (4.2c); `null` otherwise: every item shape reads "No access". */
    work?: { config: WorkItemViewConfig } | null;
    /** What the canvas offers (`canvasAffordances`, asked on the server): its work-item acts, Tidy up and export. */
    affordances?: CanvasAffordances | null;
    /** A project canvas's project. */
    projectId?: string | null;
    /** The canvas's kind as stored (4.6a, decision 401); `null` reads as a whiteboard. */
    canvasKind?: CanvasPageKind | null;
    /** An electrical design canvas's side panel (4.6a, decision 411), asked on the server. */
    electrical?: boolean;
    /** A starter to draw when the canvas opens empty (4.6a, decision 412); the address's `?starter=` is dropped after. */
    starter?: CanvasStarter | null;
}) {
    const t = useTranslations('pages.canvas');
    const { theme } = useTheme();
    const userId = useCurrentUserId();
    const tenantHref = useTenantHref();
    const wide = useAtLeastMd();
    const kind = canvasKindOf(canvasKind);
    const pathname = usePathname();
    // Once drawn (or found not wanted), the starter leaves the address, so a reload never asks again.
    // Through the history API, which Next.js's router follows (no server round trip, nothing re-rendered).
    const onStarterPlaced = useCallback(() => window.history.replaceState(null, '', pathname), [pathname]);
    const { doc, provider, status, access, full: refusedFull } = usePageCollaboration(pageId);
    // Whether the person may add images here (4.4c), asked on the server with the page's files.
    const files = usePageAttachments(pageId);
    const [synced, setSynced] = useState(false);
    const [binding, setBinding] = useState<CanvasBindingStatus | null>(null);
    const live = status === 'forbidden' || status === 'tooLarge' ? null : provider;

    useEffect(() => {
        onProvider?.(live);
    }, [onProvider, live]);
    useEffect(() => () => onProvider?.(null), [onProvider]);
    // Mount the editor once the document first synced; a later disconnect keeps it.
    if (status === 'connected' && !synced) setSynced(true);

    const editable = wide && access === 'write' && (status === 'connected' || status === 'offline');
    const full = binding?.full ?? refusedFull;
    const notes: string[] = [];
    if (status === 'forbidden') notes.push(t('status.forbidden'));
    else if (status === 'tooLarge') notes.push(t('status.tooLarge'));
    else if (status === 'offline') notes.push(t('status.offline'));
    else if (status === 'connecting' && !synced) notes.push(t('status.connecting'));
    if (binding?.mode === 'otherVersion') notes.push(t('status.otherVersion'));
    else if (!wide) notes.push(t('smallScreen'));
    else if (access === 'read' && status !== 'forbidden') notes.push(t('status.readOnly'));
    if (full) notes.push(t('full', { count: full.count, cap: full.cap, limit: full.limit }));
    if (binding && binding.refused > 0) notes.push(t('refused', { count: binding.refused }));

    return (
        <div className="space-y-tight" data-testid="canvas-body" data-page-id={pageId} data-status={status} data-access={access ?? ''}>
            {notes.length > 0 && (
                <p role="status" className="text-xs text-content-muted" data-testid="canvas-body-status">
                    {notes.join(' ')}
                </p>
            )}
            {status === 'forbidden' ? null : (
                <section aria-label={t('label')} className="h-[65vh] min-h-[24rem] w-full rounded-md border border-border-default">
                    {synced && doc && provider ? (
                        <CanvasBoundary fallback={<CanvasTextFallback doc={doc} kind={kind} versionsHref={tenantHref(`/pages/${encodeURIComponent(pageId)}/versions`)} />}>
                            <CanvasEditor
                                theme={theme === 'dark' ? 'dark' : 'light'}
                                doc={doc}
                                provider={provider}
                                userId={userId}
                                editable={editable}
                                variant={wide ? 'editor' : 'preview'}
                                onStatus={setBinding}
                                items={work && affordances ? { config: work.config, affordances, pageId, projectId } : null}
                                tools={affordances ? { tidyUp: affordances.tidyUp, export: affordances.export, title } : null}
                                files={{ pageId, attach: files.data?.viewer.attach === true }}
                                canvasKind={kind}
                                electrical={
                                    kind === 'electricalDesign'
                                        ? { tools: electrical, starter, onStarterPlaced, printHref: electrical ? tenantHref(`/pages/${encodeURIComponent(pageId)}/print`) : null }
                                        : null
                                }
                            />
                        </CanvasBoundary>
                    ) : (
                        <Skeleton className="h-full w-full" />
                    )}
                </section>
            )}
        </div>
    );
}
