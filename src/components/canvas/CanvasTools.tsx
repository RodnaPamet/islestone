'use client';

/**
 * The canvas's own tools beside its work-item bar (sub-phase 4.2d;
 * `docs/canvas.md`, "Tidy up" and "Export"; owner decisions 381 and 384):
 *
 *   - "Tidy up": left to right or top to bottom, of the selection when it
 *     holds two shapes or more, else of the whole canvas (the menu says
 *     which). Offered where the server's `canvasAffordances.tidyUp` says so,
 *     and only while the canvas takes the person's edits.
 *   - "Export": PNG or SVG, light or dark, of the selection when there is
 *     one, else of the whole canvas. Offered to every reader
 *     (`canvasAffordances.export`).
 *
 * The editor does the work (`auto-layout-host.ts`, `export/canvas-export.ts`,
 * each loaded on demand); this bar only asks. No tldraw here.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Popover } from '@/components/ui/popover';

import type { CanvasExportFormat, CanvasExportTheme } from './export/canvas-export';

export type TidyUpDirection = 'LR' | 'TB';

export function CanvasTools({
    tidyUp,
    exportable,
    editable,
    selectedShapes,
    onTidyUp,
    onExport,
}: {
    /** "Tidy up" is offered (`canvasAffordances.tidyUp`). */
    tidyUp: boolean;
    /** Export is offered (`canvasAffordances.export`). */
    exportable: boolean;
    /** The canvas takes the person's edits now (the binding's mode). */
    editable: boolean;
    /** How many shapes (not connectors) are selected. */
    selectedShapes: number;
    onTidyUp: (direction: TidyUpDirection) => void;
    onExport: (format: CanvasExportFormat, theme: CanvasExportTheme) => void;
}) {
    const tTools = useTranslations('pages.canvas.tools');
    const [tidyOpen, setTidyOpen] = useState(false);
    const [exportOpen, setExportOpen] = useState(false);
    if (!tidyUp && !exportable) return null;
    const tidiesSelection = selectedShapes >= 2;
    const exportsSelection = selectedShapes >= 1;
    return (
        <div role="toolbar" aria-label={tTools('toolbar')} className="flex flex-wrap items-center gap-tight" data-testid="canvas-tools">
            {tidyUp && (
                <Popover
                    openPopover={tidyOpen}
                    setOpenPopover={setTidyOpen}
                    align="start"
                    side="bottom"
                    popoverContentClassName="w-64 p-1"
                    content={
                        <Popover.Menu aria-label={tTools('tidyUp')}>
                            <p className="px-2.5 py-1.5 text-xs text-content-muted">{tidiesSelection ? tTools('tidySelection', { count: selectedShapes }) : tTools('tidyCanvas')}</p>
                            {(['LR', 'TB'] as const).map((direction) => (
                                <Popover.Item
                                    key={direction}
                                    onClick={() => {
                                        setTidyOpen(false);
                                        onTidyUp(direction);
                                    }}
                                    data-testid={`canvas-tidy-${direction.toLowerCase()}`}
                                >
                                    {direction === 'LR' ? tTools('leftToRight') : tTools('topToBottom')}
                                </Popover.Item>
                            ))}
                        </Popover.Menu>
                    }
                >
                    <Button variant="secondary" text={tTools('tidyUp')} disabled={!editable} aria-haspopup="menu" aria-expanded={tidyOpen} data-testid="canvas-tidy-up" />
                </Popover>
            )}
            {exportable && (
                <Popover
                    openPopover={exportOpen}
                    setOpenPopover={setExportOpen}
                    align="start"
                    side="bottom"
                    popoverContentClassName="w-64 p-1"
                    content={
                        <Popover.Menu aria-label={tTools('export')}>
                            <p className="px-2.5 py-1.5 text-xs text-content-muted">{exportsSelection ? tTools('exportSelection', { count: selectedShapes }) : tTools('exportCanvas')}</p>
                            {(['png', 'svg'] as const).flatMap((format) =>
                                (['light', 'dark'] as const).map((theme) => (
                                    <Popover.Item
                                        key={`${format}-${theme}`}
                                        onClick={() => {
                                            setExportOpen(false);
                                            onExport(format, theme);
                                        }}
                                        data-testid={`canvas-export-${format}-${theme}`}
                                    >
                                        {tTools('exportAs', { format: format.toUpperCase(), theme: theme === 'light' ? tTools('light') : tTools('dark') })}
                                    </Popover.Item>
                                )),
                            )}
                        </Popover.Menu>
                    }
                >
                    <Button variant="secondary" text={tTools('export')} aria-haspopup="menu" aria-expanded={exportOpen} data-testid="canvas-export" />
                </Popover>
            )}
        </div>
    );
}
