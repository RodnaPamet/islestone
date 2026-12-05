'use client';

/**
 * A canvas compare's legend and list of changes (sub-phase 4.2d;
 * `docs/canvas.md`, "Versions"; owner decision 395): the counts by class, a
 * colour key matching the outlines drawn on the newer version
 * (`CanvasEditor`'s `overlay`), and every added, removed, moved and changed
 * shape and connector, one line each, with its kind and its text. A removed
 * shape is not drawn (the newer version no longer holds it), so the list is
 * where it is shown. The list is the record; the drawing is a picture.
 *
 * Adapted from inflect-compliance (`src/components/processes/CanvasDiffOverlay.tsx`
 * at 5528464, BUSL-1.1; PROVENANCE.md): the summary chips, the colour key and
 * the per-row classification are inflect's; the modal, the snapshot fetch and
 * the process-map rows are not taken (the versions view holds both versions,
 * and the rows are a canvas's shapes and connectors).
 */
import { useTranslations } from 'next-intl';
import { useMemo } from 'react';

import type { CanvasDiff, DiffClass } from '@/lib/canvas/diff';
import { CANVAS_SHAPE_KIND, shapeText, type CanvasRecord, type CanvasShapeRecord, type CanvasShapeType } from '@/lib/canvas/schema';

const TONE: Record<Exclude<DiffClass, 'unchanged'>, string> = {
    added: 'text-content-success',
    removed: 'text-content-error',
    moved: 'text-content-info',
    modified: 'text-content-warning',
};
const ORDER: ReadonlyArray<Exclude<DiffClass, 'unchanged'>> = ['added', 'removed', 'moved', 'modified'];

export interface CanvasDiffRow {
    id: string;
    cls: Exclude<DiffClass, 'unchanged'>;
    kind: 'shape' | 'connector';
    shapeType: CanvasShapeType | null;
    text: string;
}

/** The changed records as rows, in the classes' order, then by text and id. */
export function canvasDiffRows(diff: CanvasDiff, base: Iterable<CanvasRecord>, next: Iterable<CanvasRecord>): CanvasDiffRow[] {
    const byId = new Map<string, CanvasRecord>();
    for (const r of base) byId.set(r.id, r);
    for (const r of next) byId.set(r.id, r);
    const rows: CanvasDiffRow[] = [];
    const add = (id: string, cls: DiffClass, kind: CanvasDiffRow['kind']) => {
        if (cls === 'unchanged') return;
        const record = byId.get(id);
        const shape = record && record.typeName === 'shape' ? (record as CanvasShapeRecord) : null;
        rows.push({ id, cls, kind, shapeType: shape ? (shape.type as CanvasShapeType) : null, text: shape ? shapeText(shape).replace(/\s+/g, ' ').trim().slice(0, 120) : '' });
    };
    for (const [id, cls] of diff.shapes) add(id, cls, 'shape');
    for (const [id, cls] of diff.bindings) add(id, cls, 'connector');
    return rows.sort((a, b) => ORDER.indexOf(a.cls) - ORDER.indexOf(b.cls) || (a.text < b.text ? -1 : a.text > b.text ? 1 : a.id < b.id ? -1 : 1));
}

export function CanvasDiffOverlay({ diff, base, next }: { diff: CanvasDiff; base: readonly CanvasRecord[]; next: readonly CanvasRecord[] }) {
    const t = useTranslations('pages.versions.canvas');
    const rows = useMemo(() => canvasDiffRows(diff, base, next), [base, diff, next]);
    const s = diff.summary;
    const counts: Record<Exclude<DiffClass, 'unchanged'>, number> = {
        added: s.shapesAdded + s.bindingsAdded,
        removed: s.shapesRemoved + s.bindingsRemoved,
        moved: s.shapesMoved,
        modified: s.shapesModified + s.bindingsModified,
    };
    const kindLabel = (row: CanvasDiffRow) =>
        row.kind === 'connector' ? t('kind.CONNECTOR') : row.shapeType ? t(`kind.${CANVAS_SHAPE_KIND[row.shapeType]}`) : t('kind.SHAPE');
    if (rows.length === 0) {
        return (
            <p className="text-sm text-content-muted" data-testid="canvas-diff-empty">
                {t('noChanges')}
            </p>
        );
    }
    return (
        <div className="space-y-compact" data-testid="canvas-diff-overlay">
            <ul className="flex flex-wrap gap-tight text-xs" data-testid="canvas-diff-summary" aria-label={t('legend')}>
                {ORDER.map((cls) => (
                    <li key={cls} className={`inline-flex items-center gap-1 rounded-md border border-border-subtle px-2 py-1 ${TONE[cls]}`} data-diff={cls}>
                        <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full bg-current" />
                        {t(`class.${cls}`, { count: counts[cls] })}
                    </li>
                ))}
            </ul>
            <h3 className="text-sm font-semibold text-content-emphasis">{t('changes')}</h3>
            <ul className="max-h-80 space-y-tight overflow-auto text-sm" data-testid="canvas-diff-list">
                {rows.map((row) => (
                    <li key={`${row.kind}-${row.id}`} className="flex flex-wrap gap-tight" data-testid="canvas-diff-row" data-diff={row.cls}>
                        <span className={`font-medium ${TONE[row.cls]}`}>{t(`row.${row.cls}`)}</span>
                        <span className="text-content-muted">{kindLabel(row)}</span>
                        {row.text && <span className="min-w-0 break-words text-content-default">{row.text}</span>}
                    </li>
                ))}
            </ul>
        </div>
    );
}
