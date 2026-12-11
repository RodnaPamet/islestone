'use client';

/**
 * A canvas's versions, drawn (sub-phase 4.2d; `docs/canvas.md`, "Versions";
 * owner decision 395):
 *
 *   - `CanvasVersionPreview`: a version's records (as the versions read
 *     answers them, validated by the canvas schema) put into a scratch Yjs
 *     document in this tab and drawn by the editor's read-only `preview`
 *     variant, with no provider: nothing is connected, sent or stored.
 *   - `CanvasVersionCompare`: two versions picked as the text compare picks
 *     them (the shared `Combobox`), the newer drawn with an outline round each
 *     shape it added, moved or changed (`computeCanvasDiff`), and beside it
 *     the legend and the list of every change (`CanvasDiffOverlay`), removed
 *     shapes included.
 *
 * The editor is loaded with `next/dynamic` (`ssr: false`), as the canvas
 * page loads it, behind an error boundary that falls back to the list; the
 * versions page loads this file on demand, so neither tldraw nor this is in
 * its first load. Item shapes read their cards through the refs read for a
 * reader of work items (`readsItems`), "No access" otherwise.
 *
 * Written fresh for Islestone.
 */
import dynamic from 'next/dynamic';
import { useTranslations } from 'next-intl';
import { Component, useMemo, type ReactNode } from 'react';
import * as Y from 'yjs';

import { Card } from '@inflect/ui/components/ui/card';
import { Skeleton } from '@inflect/ui/components/ui/skeleton';
import { usePageVersionContent } from '@/components/pages/versions/use-page-versions';
import { useTheme } from '@/components/theme/ThemeProvider';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import type { CanvasKind } from '@/lib/canvas/kind';
import { computeCanvasDiff, type DiffClass } from '@/lib/canvas/diff';
import { CANVAS_RECORDS_MAP, type CanvasRecord } from '@/lib/canvas/schema';
import { useCurrentUserId } from '@/lib/tenant-context-provider';

import { CanvasDiffOverlay } from './CanvasDiffOverlay';

const CanvasEditor = dynamic(() => import('./CanvasEditor'), {
    ssr: false,
    loading: () => <Skeleton className="h-full w-full" />,
});

class PreviewBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
    override state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    override render() {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

const noop = () => undefined;

/** A version's records drawn read-only (module docblock). */
export function CanvasVersionPreview({
    records,
    readsItems,
    overlay = null,
    label,
    pageId,
    canvasKind = 'whiteboard',
    className = 'h-[55vh] min-h-[20rem]',
}: {
    /** The region's height (4.6d's print view sets its own). */
    className?: string;
    /** The canvas's page: its images are drawn from the page's preview route (4.4c). */
    pageId?: string;
    /** The canvas's kind (4.6a): the records it admits, so an electrical design's symbols are drawn. */
    canvasKind?: CanvasKind;
    records: readonly CanvasRecord[];
    readsItems: boolean;
    overlay?: ReadonlyMap<string, DiffClass> | null;
    /** The region's accessible name. */
    label: string;
}) {
    const tPreview = useTranslations('pages.versions.canvas');
    const { theme } = useTheme();
    const userId = useCurrentUserId();
    // One scratch document per set of records: a new version is a new canvas, never a merge into the last.
    const doc = useMemo(() => {
        const d = new Y.Doc();
        const map = d.getMap<unknown>(CANVAS_RECORDS_MAP);
        d.transact(() => {
            for (const record of records) map.set(record.id, record);
        });
        return d;
    }, [records]);
    return (
        <section aria-label={label} className={`${className} w-full rounded-md border border-border-default`} data-testid="canvas-version-preview">
            <PreviewBoundary fallback={<p className="p-4 text-sm text-content-muted">{tPreview('previewFailed')}</p>}>
                <CanvasEditor
                    key={records.length === 0 ? 'empty' : records[0]!.id + records.length}
                    theme={theme === 'dark' ? 'dark' : 'light'}
                    doc={doc}
                    provider={null}
                    userId={userId}
                    editable={false}
                    variant="preview"
                    onStatus={noop}
                    items={null}
                    readsItems={readsItems}
                    files={pageId ? { pageId, attach: false } : null}
                    overlay={overlay}
                    canvasKind={canvasKind}
                />
            </PreviewBoundary>
        </section>
    );
}

export interface CanvasVersionOption {
    id: string;
    label: string;
}

/** Two versions compared (module docblock). */
export function CanvasVersionCompare({
    pageId,
    options,
    fromId,
    toId,
    onChange,
    readsItems,
    canvasKind = 'whiteboard',
}: {
    pageId: string;
    canvasKind?: CanvasKind;
    options: ReadonlyArray<CanvasVersionOption>;
    fromId: string;
    toId: string;
    onChange: (sel: { fromId: string; toId: string }) => void;
    readsItems: boolean;
}) {
    const t = useTranslations('pages.versions.compare');
    const tCanvas = useTranslations('pages.versions.canvas');
    const from = usePageVersionContent(pageId, fromId);
    const to = usePageVersionContent(pageId, toId);
    const comboOptions = useMemo<ComboboxOption[]>(() => options.map((o) => ({ value: o.id, label: o.label })), [options]);
    const labelOf = (id: string) => options.find((o) => o.id === id)?.label ?? '';
    const sameVersion = fromId === toId;
    const base = from.data?.canvas?.records;
    const next = to.data?.canvas?.records;
    const diff = useMemo(() => (sameVersion || !base || !next ? null : computeCanvasDiff(base, next)), [base, next, sameVersion]);

    return (
        <Card elevation="inset" density="none" data-testid="canvas-version-compare">
            <div className="flex flex-wrap items-center gap-compact border-b border-border-default px-3 py-2 text-xs text-content-muted">
                <label className="inline-flex items-center gap-1.5" htmlFor="canvas-diff-from">
                    <span className="text-content-subtle">{t('from')}</span>
                </label>
                <div className="min-w-48" data-testid="canvas-diff-from">
                    <Combobox
                        id="canvas-diff-from"
                        buttonProps={{ 'aria-label': `${t('from')}: ${labelOf(fromId)}` }}
                        selected={comboOptions.find((o) => o.value === fromId) ?? null}
                        setSelected={(o) => o && onChange({ fromId: o.value, toId })}
                        options={comboOptions}
                        caret
                    />
                </div>
                <span aria-hidden>→</span>
                <label className="inline-flex items-center gap-1.5" htmlFor="canvas-diff-to">
                    <span className="text-content-subtle">{t('to')}</span>
                </label>
                <div className="min-w-48" data-testid="canvas-diff-to">
                    <Combobox
                        id="canvas-diff-to"
                        buttonProps={{ 'aria-label': `${t('to')}: ${labelOf(toId)}` }}
                        selected={comboOptions.find((o) => o.value === toId) ?? null}
                        setSelected={(o) => o && onChange({ fromId, toId: o.value })}
                        options={comboOptions}
                        caret
                    />
                </div>
                {sameVersion && <span className="text-content-subtle">{t('pickTwo')}</span>}
            </div>
            {sameVersion ? null : !diff || !base || !next ? (
                <div className="p-3" aria-busy="true">
                    <Skeleton className="h-16 w-full" />
                </div>
            ) : (
                <div className="grid gap-default p-3 lg:grid-cols-[1fr_minmax(16rem,22rem)]">
                    <CanvasVersionPreview pageId={pageId} canvasKind={canvasKind} records={next} readsItems={readsItems} overlay={diff.shapes} label={tCanvas('compareDrawing', { to: labelOf(toId) })} />
                    <CanvasDiffOverlay diff={diff} base={base} next={next} />
                </div>
            )}
        </Card>
    );
}
