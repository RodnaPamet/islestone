'use client';

/**
 * The chunk an electrical design's print view loads for its drawing
 * (sub-phase 4.6d; `docs/electrical.md`, "Tables, export and print"): the
 * workspace's `TenantProvider`, so the drawing's item keys read through the
 * refs read as they do on the page, around the versions view's read-only
 * preview. Loaded only by `ElectricalPrintDrawing`, through `next/dynamic`,
 * so neither the provider nor the preview is in the print route's first load.
 *
 * Written fresh for Islestone.
 */
import { CanvasVersionPreview } from '@/components/canvas/CanvasVersionView';
import type { CanvasRecord } from '@/lib/canvas/schema';
import { TenantProvider, type TenantContextValue } from '@/lib/tenant-context-provider';

export interface ElectricalPrintCanvasProps {
    tenant: TenantContextValue;
    records: CanvasRecord[];
    pageId: string;
    readsItems: boolean;
    label: string;
}

export default function ElectricalPrintCanvas({ tenant, records, pageId, readsItems, label }: ElectricalPrintCanvasProps) {
    return (
        <TenantProvider value={tenant}>
            <CanvasVersionPreview
                records={records}
                pageId={pageId}
                readsItems={readsItems}
                label={label}
                canvasKind="electricalDesign"
                className="h-[36rem] print:h-[17cm] print:break-inside-avoid"
            />
        </TenantProvider>
    );
}
