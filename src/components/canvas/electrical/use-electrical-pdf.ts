'use client';

/**
 * An electrical design's pack PDF in the browser (sub-phase 4.6g; owner
 * decisions 408 and 417; `docs/electrical.md`, "The documentation pack and
 * its PDF"): one read of `GET /pages/:id/electrical-pdf` (the live PDF,
 * whether the drawing changed since, and whether the caller may ask for one,
 * asked on the server) and the request (`POST`).
 *
 * The read is read again on the page's `attachments` change notice (a PDF
 * filed or checked), every few seconds while its check runs, and every few
 * seconds after a request until a PDF made after it arrives, at most
 * {@link PDF_WAIT_MS}; after that the panel says the PDF was not made.
 *
 * Written fresh for Islestone.
 */
import { useCallback, useEffect, useState } from 'react';

import { useLiveRevalidate } from '@/components/live/live-updates';
import { CHECKING_POLL_MS } from '@/components/work-items/data/use-attachments';
import { apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import type { AttachmentData } from '@/lib/files/attachments';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

/** `GET /pages/:pageId/electrical-pdf` (the usecase's `ElectricalPackPdfData`). */
export interface ElectricalPackPdfData {
    pdf: AttachmentData | null;
    stale: boolean;
    viewer: { request: boolean };
}

export const electricalPdfPath = (pageId: string) => `/pages/${encodeURIComponent(pageId)}/electrical-pdf`;

/** How long the panel waits for a PDF it asked for before it says it was not made. */
export const PDF_WAIT_MS = 3 * 60_000;
/** A PDF made this long before the request still counts as the one asked for (the clocks of the browser and the server differ). */
const CLOCK_SLACK_MS = 30_000;

const PDF_KINDS = ['page'] as const;

export type ElectricalPdfPhase = 'idle' | 'preparing' | 'notMade';

export function useElectricalPackPdf(pageId: string) {
    const path = electricalPdfPath(pageId);
    const apiUrl = useTenantApiUrl();
    useLiveRevalidate(PDF_KINDS, (notice) => (notice.kind === 'page' && notice.op === 'attachments' && notice.pageId === pageId ? [`${path}$`] : null));
    const read = useTenantSWR<ElectricalPackPdfData>(path);
    const [requestedAt, setRequestedAt] = useState<number | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const pdf = read.data?.pdf ?? null;
    const arrived = requestedAt !== null && pdf !== null && Date.parse(pdf.createdAt) >= requestedAt - CLOCK_SLACK_MS;
    const phase: ElectricalPdfPhase = requestedAt === null || arrived ? 'idle' : now - requestedAt < PDF_WAIT_MS ? 'preparing' : 'notMade';
    const waiting = phase === 'preparing' || pdf?.state === 'checking';
    const { mutate } = read;
    useEffect(() => {
        if (!waiting) return;
        const timer = setInterval(() => {
            setNow(Date.now());
            void mutate();
        }, CHECKING_POLL_MS);
        return () => clearInterval(timer);
    }, [waiting, mutate]);

    const request = useCallback(async () => {
        await apiSend('POST', apiUrl(path));
        const at = Date.now();
        setNow(at);
        setRequestedAt(at);
        void mutate();
    }, [apiUrl, path, mutate]);

    return { read, phase, request };
}
