'use client';

/**
 * A PDF's first pages drawn in the browser (sub-phase 4.4b; decision 461).
 * The only importer of `pdfjs-dist`, loaded with its own chunk when a person
 * opens a PDF's preview, so the library never reaches a page's first load
 * (`tests/guards/attachments-client-seams.test.ts`).
 *
 *   - The document is read from the read route's `?as=preview` (same-origin,
 *     `connect-src 'self'`), the worker from the app's own origin
 *     (`PDF_WORKER_SRC`, `worker-src 'self'`).
 *   - pdf.js 6 has no eval path to turn off (the `isEvalSupported` option of
 *     decision 461 is gone from the library), and the preview draws no
 *     annotation layer: no scripting, no form, and no link is clickable; a
 *     person follows a link by downloading the file.
 *   - No standard fonts, CMaps or wasm decoders are served: a PDF that needs
 *     them draws with the browser's fallbacks or fails, and a failure shows
 *     "Download".
 *   - At most {@link PDF_PREVIEW_PAGES} pages, each at most 1,600 pixels wide.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { PDF_WORKER_SRC } from '@/lib/files/pdf-assets';

/** The pages a preview draws; the rest are the download's. */
export const PDF_PREVIEW_PAGES = 5;

const MAX_WIDTH_PX = 1_600;

type PdfState = { kind: 'loading' } | { kind: 'ready'; pages: number; total: number } | { kind: 'failed' };

export default function PdfPages({ url, title, fallback }: { url: string; title: string; fallback: ReactNode }) {
    const tPdf = useTranslations('workItems.attachments');
    const container = useRef<HTMLDivElement>(null);
    const [state, setState] = useState<PdfState>({ kind: 'loading' });

    useEffect(() => {
        let cancelled = false;
        let destroy: (() => Promise<void>) | null = null;
        void (async () => {
            try {
                const pdfjs = await import('pdfjs-dist');
                pdfjs.GlobalWorkerOptions.workerSrc = PDF_WORKER_SRC;
                const task = pdfjs.getDocument({ url, enableXfa: false, disableAutoFetch: true });
                destroy = () => task.destroy();
                const doc = await task.promise;
                if (cancelled) return;
                const count = Math.min(doc.numPages, PDF_PREVIEW_PAGES);
                const host = container.current;
                if (!host) return;
                host.replaceChildren();
                for (let n = 1; n <= count; n++) {
                    // guardrail-allow: n+1 — one page of at most PDF_PREVIEW_PAGES, drawn in order.
                    const page = await doc.getPage(n);
                    if (cancelled) return;
                    const base = page.getViewport({ scale: 1 });
                    const width = Math.min(host.clientWidth || 800, MAX_WIDTH_PX);
                    const viewport = page.getViewport({ scale: Math.max(0.1, width / base.width) * (window.devicePixelRatio || 1) });
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.floor(viewport.width);
                    canvas.height = Math.floor(viewport.height);
                    canvas.style.width = '100%';
                    canvas.setAttribute('role', 'img');
                    canvas.setAttribute('aria-label', tPdf('pdfPage', { page: n, total: doc.numPages, name: title }));
                    canvas.className = 'mb-2 border border-border-subtle';
                    host.appendChild(canvas);
                    await page.render({ canvas, viewport }).promise;
                }
                if (!cancelled) setState({ kind: 'ready', pages: count, total: doc.numPages });
            } catch {
                if (!cancelled) setState({ kind: 'failed' });
            }
        })();
        return () => {
            cancelled = true;
            void destroy?.();
        };
    }, [url, title, tPdf]);

    if (state.kind === 'failed') return <>{fallback}</>;
    return (
        <div>
            {state.kind === 'loading' && <p className="text-sm text-content-muted">{tPdf('previewLoading')}</p>}
            <div ref={container} className="max-h-[70vh] overflow-auto" />
            {state.kind === 'ready' && state.total > state.pages && (
                <p className="mt-2 text-xs text-content-muted">{tPdf('pdfMorePages', { shown: state.pages, total: state.total })}</p>
            )}
        </div>
    );
}
