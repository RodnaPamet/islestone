'use client';

/**
 * An item's attachments (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Attachments on items, comments and pages"), read through
 * `use-tenant-swr.ts` at the route's own path: the item's own files, each
 * with its state (checking, available, held) and whether the caller may
 * remove it, and whether the caller may attach (`viewer`, asked on the
 * server). While a file is being checked the read is repeated every three
 * seconds; the item's `attachments` change notice re-reads it too
 * (`live-work-items.ts`).
 *
 * Removing a file, the item's or a comment's, goes through the undo toast
 * (`tests/guards/undo-toast-coverage.test.ts`): the row leaves the list at
 * once and the DELETE is sent when the window closes.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo } from 'react';

import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { ApiClientError, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import type { AttachmentData, WorkItemAttachmentsData } from '@/lib/files/attachments';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

export const attachmentsPath = (itemId: string) => `/work-items/${encodeURIComponent(itemId)}/attachments`;

/** Read again while a file is being checked, so its state turns without a reload. */
export const CHECKING_POLL_MS = 3_000;

/**
 * The item's attachments. While any is being checked the read is repeated
 * every {@link CHECKING_POLL_MS}: a timer of its own, because SWR asks a
 * function `refreshInterval` only when it mounts, before the first answer.
 */
export function useWorkItemAttachments(itemId: string | null) {
    const read = useTenantSWR<WorkItemAttachmentsData>(itemId ? attachmentsPath(itemId) : null);
    const checking = read.data?.attachments.some((a) => a.state === 'checking') === true;
    const { mutate } = read;
    useEffect(() => {
        if (!checking) return;
        const timer = setInterval(() => void mutate(), CHECKING_POLL_MS);
        return () => clearInterval(timer);
    }, [checking, mutate]);
    return read;
}

/**
 * Remove an item's file, or a comment's (`commentId`), through the undo
 * toast. `onRemoved` runs once the DELETE succeeded (the caller re-reads
 * what shows the file); `hide` and `restore` let a comment's list take the
 * row away at once and put it back on undo.
 */
export function useAttachmentRemoval(itemId: string) {
    const t = useTranslations('workItems.attachments');
    const apiUrl = useTenantApiUrl();
    const toast = useToast();
    const triggerUndo = useToastWithUndo();
    const { mutate } = useWorkItemAttachments(itemId);

    const remove = useCallback(
        (attachment: AttachmentData, opts: { hide?: () => void; restore?: () => void; onRemoved?: () => void } = {}) => {
            const path =
                attachment.commentId === null
                    ? `${attachmentsPath(itemId)}/${encodeURIComponent(attachment.id)}`
                    : `/work-items/${encodeURIComponent(itemId)}/comments/${encodeURIComponent(attachment.commentId)}/attachments/${encodeURIComponent(attachment.id)}`;
            let before: WorkItemAttachmentsData | undefined;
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
                    toast.error(err instanceof ApiClientError && err.reason ? err.reason : t('removeFailed'));
                },
            });
        },
        [itemId, mutate, triggerUndo, t, apiUrl, toast],
    );

    return useMemo(() => ({ remove }), [remove]);
}
