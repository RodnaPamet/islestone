'use client';

/**
 * A file's preview (sub-phase 4.4b; docs/porting/maps/4.4.md, "Downloads and
 * previews"; decisions 459 and 461), loaded on demand when a person opens it.
 *
 *   - An image is the read route's `?as=preview`, the stripped copy the
 *     thumbnail job made (never the original), in an `<img>`.
 *   - A PDF is drawn by pdf.js in the browser (`PdfPages`, loaded with its own
 *     chunk), its first pages to `<canvas>`; no frame, no `<object>`. Any
 *     failure, the library's or the file's, falls back to "Download".
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { Component, lazy, Suspense, type ReactNode } from 'react';

import { Modal } from '@/components/ui/modal';
import type { AttachmentData } from '@/lib/files/attachments';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { useFilePaths } from '../data/file-paths';

const PdfPages = lazy(() => import('./PdfPages'));

class PreviewBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
    override state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    override render() {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

export default function AttachmentPreview({ attachment, onClose }: { attachment: AttachmentData; onClose: () => void }) {
    const tPreview = useTranslations('workItems.attachments');
    const apiUrl = useTenantApiUrl();
    const paths = useFilePaths();
    const download = apiUrl(paths.read(attachment.id, 'download'));
    const fallback = (
        <p role="alert" className="text-sm text-content-muted">
            {tPreview('previewFailed')}{' '}
            <a href={download} className="underline">
                {tPreview('download')}
            </a>
        </p>
    );
    return (
        <Modal
            showModal
            setShowModal={(v) => {
                const next = typeof v === 'function' ? v(true) : v;
                if (!next) onClose();
            }}
            title={attachment.fileName}
            onClose={onClose}
            size="xl"
        >
            <Modal.Header title={attachment.fileName} />
            <Modal.Body>
                <PreviewBoundary fallback={fallback}>
                    {attachment.preview === 'image' ? (
                        // eslint-disable-next-line @next/next/no-img-element -- a same-origin stream behind the session; next/image's optimiser would fetch it without one
                        <img
                            src={apiUrl(paths.read(attachment.id, 'preview'))}
                            alt={attachment.fileName}
                            className="mx-auto max-h-[70vh] max-w-full object-contain"
                        />
                    ) : attachment.preview === 'pdf' ? (
                        <Suspense fallback={<p className="text-sm text-content-muted">{tPreview('previewLoading')}</p>}>
                            <PdfPages url={apiUrl(paths.read(attachment.id, 'preview'))} title={attachment.fileName} fallback={fallback} />
                        </Suspense>
                    ) : (
                        fallback
                    )}
                </PreviewBoundary>
                <p className="mt-2 text-right">
                    <a href={download} className="text-sm underline">
                        {tPreview('download')}
                    </a>
                </p>
            </Modal.Body>
        </Modal>
    );
}
