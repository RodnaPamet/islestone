'use client';

/**
 * A page's files in the browser (sub-phase 4.4c; docs/porting/maps/4.4.md,
 * "Attachments on items, comments and pages"; `docs/files.md`, "Pages and
 * canvases (4.4c)"): one read of `GET /pages/:id/attachments` for the
 * Attachments panel, the images in the page's content or on its canvas
 * (`embedded`) and what the caller may do (`viewer`, asked on the server).
 *
 *   - The read is read again on the page's `attachments` change notice (a
 *     file attached, removed, checked or given its preview copy), and every
 *     few seconds while a file is still being checked, as an item's is.
 *   - Removing a listed file goes through the undo toast: hidden at once,
 *     the DELETE sent only when the window closes. An embedded image is never
 *     removed by a person (it lives with the content and its versions).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo } from 'react';

import { useLiveRevalidate } from '@/components/live/live-updates';
import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { CHECKING_POLL_MS } from '@/components/work-items/data/use-attachments';
import { ApiClientError, apiGet, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import type { AttachmentData, PageAttachmentsData } from '@/lib/files/attachments';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

export const pageAttachmentsPath = (pageId: string) => `/pages/${encodeURIComponent(pageId)}/attachments`;

const ATTACHMENT_KINDS = ['page'] as const;

/** Whether an embedded image can be drawn yet: available, with its preview copy made. */
export function embeddedImageReady(attachment: AttachmentData | undefined): boolean {
    return !!attachment && attachment.state === 'available' && attachment.preview === 'image' && attachment.thumbnail;
}

export function usePageAttachments(pageId: string | null) {
    const path = pageId ? pageAttachmentsPath(pageId) : null;
    useLiveRevalidate(ATTACHMENT_KINDS, (notice) => (path && notice.kind === 'page' && notice.op === 'attachments' && notice.pageId === pageId ? [`${path}$`] : null));
    const read = useTenantSWR<PageAttachmentsData>(path);
    // A file being checked, or a clean image whose preview copy is still being made.
    const waiting =
        read.data !== undefined &&
        (read.data.attachments.some((a) => a.state === 'checking') ||
            read.data.embedded.some((a) => a.state === 'checking' || (a.state === 'available' && a.preview === 'image' && !a.thumbnail)));
    const { mutate } = read;
    useEffect(() => {
        if (!waiting) return;
        const timer = setInterval(() => void mutate(), CHECKING_POLL_MS);
        return () => clearInterval(timer);
    }, [waiting, mutate]);
    return read;
}

/** Remove one of a page's listed files, or a page comment's, through the undo toast. */
export function usePageAttachmentRemoval(pageId: string) {
    const t = useTranslations('workItems.attachments');
    const apiUrl = useTenantApiUrl();
    const toast = useToast();
    const triggerUndo = useToastWithUndo();
    const { mutate } = useTenantSWR<PageAttachmentsData>(pageAttachmentsPath(pageId));

    const remove = useCallback(
        (attachment: AttachmentData, opts: { hide?: () => void; restore?: () => void; onRemoved?: () => void } = {}) => {
            const path =
                attachment.commentId === null
                    ? `${pageAttachmentsPath(pageId)}/${encodeURIComponent(attachment.id)}`
                    : `/pages/${encodeURIComponent(pageId)}/comments/${encodeURIComponent(attachment.commentId)}/attachments/${encodeURIComponent(attachment.id)}`;
            let before: PageAttachmentsData | undefined;
            if (attachment.commentId === null) {
                void mutate(
                    (current) => {
                        before = current;
                        return current ? { ...current, attachments: current.attachments.filter((a) => a.id !== attachment.id) } : current;
                    },
                    { revalidate: false },
                );
            }
            opts.hide?.();
            triggerUndo({
                message: t('removed', { name: attachment.fileName }),
                undoMessage: t('undo'),
                action: () => apiSend('DELETE', apiUrl(path)),
                undoAction: () => {
                    if (attachment.commentId === null) void mutate(before, { revalidate: false });
                    opts.restore?.();
                },
                onCommit: () => {
                    void mutate();
                    opts.onRemoved?.();
                },
                onError: (err) => {
                    if (attachment.commentId === null) void mutate(before, { revalidate: true });
                    opts.restore?.();
                    toast.error(err instanceof ApiClientError && err.message ? err.message : t('removeFailed'));
                },
            });
        },
        [pageId, mutate, triggerUndo, t, apiUrl, toast],
    );

    return useMemo(() => ({ remove }), [remove]);
}

/** How long a canvas waits for an uploaded image's check and preview copy before giving up. */
export const EMBEDDED_WAIT_MS = 90_000;
const EMBEDDED_WAIT_STEP_MS = 1_500;

/**
 * Wait until one embedded image can be drawn (a canvas places its shape only
 * then, so no reader ever meets an image that will not load): the page's
 * attachments read every {@link EMBEDDED_WAIT_STEP_MS} until the file is
 * available with its preview copy, held, or {@link EMBEDDED_WAIT_MS} passed.
 */
export async function waitForEmbeddedImage(
    apiUrl: (path: string) => string,
    pageId: string,
    attachmentId: string,
    options: { timeoutMs?: number; stepMs?: number } = {},
): Promise<{ outcome: 'ready'; attachment: AttachmentData } | { outcome: 'held' | 'timeout' | 'notAnImage' }> {
    const until = Date.now() + (options.timeoutMs ?? EMBEDDED_WAIT_MS);
    for (;;) {
        const data = await apiGet<PageAttachmentsData>(apiUrl(pageAttachmentsPath(pageId)));
        const attachment = data.embedded.find((a) => a.id === attachmentId);
        if (attachment?.state === 'held') return { outcome: 'held' };
        if (attachment && embeddedImageReady(attachment)) return { outcome: 'ready', attachment };
        // Refused as not an image: the file check removed it (it never leaves the list as available and unpreviewable).
        if (!attachment || (attachment.state === 'available' && attachment.preview !== 'image')) return { outcome: 'notAnImage' };
        if (Date.now() >= until) return { outcome: 'timeout' };
        await new Promise((resolve) => setTimeout(resolve, options.stepMs ?? EMBEDDED_WAIT_STEP_MS));
    }
}
