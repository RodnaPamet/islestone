'use client';

/**
 * The detail's "Attachments" section (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Attachments on items, comments and pages"; decisions 453, 456 and 460), on
 * the Overview of the page and the sheet.
 *
 *   - The item's own files (`useWorkItemAttachments`): each with its state,
 *     preview, download and, where the server allows it, "Remove" through the
 *     undo toast (`useAttachmentRemoval`).
 *   - "Attach files" and a drop on the section start uploads
 *     (`useUploads`, Uppy's tus client loaded on the first choice) only where
 *     the server said the caller may attach (`viewer.attach`): the item's
 *     `work_items.edit`, a live project, the workspace's switch on. Once a
 *     file finishes it is already attached, as "Checking for malware…": the
 *     list is read again and polls until the check ends.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useId, useRef, useState, type DragEvent } from 'react';

import { Button } from '@inflect/ui/components/ui/button';

import { useAttachmentRemoval, useWorkItemAttachments } from '../data/use-attachments';
import { useUploads } from '../data/use-uploads';
import { memberLabel, useMembers } from '../data/use-work-config';
import { AttachmentList, UploadingRows } from './AttachmentList';

export function useMemberNameOf() {
    const tName = useTranslations('workItems');
    const { byId } = useMembers();
    return useCallback((userId: string | null) => (userId ? memberLabel(byId.get(userId)) ?? tName('detail.formerMember') : tName('detail.formerMember')), [byId, tName]);
}

export function AttachmentsPanel({ workItemId }: { workItemId: string }) {
    const tAttach = useTranslations('workItems.attachments');
    const headingId = useId();
    const inputId = useId();
    const { data, error, mutate } = useWorkItemAttachments(workItemId);
    const { remove } = useAttachmentRemoval(workItemId);
    const nameOf = useMemberNameOf();
    const input = useRef<HTMLInputElement>(null);
    const [dragging, setDragging] = useState(false);
    const uploads = useUploads({
        workItemId,
        parent: 'WORK_ITEM',
        // The file is attached by now: read the list again, then forget the finished row.
        onUploaded: () => {
            void mutate().then(() => uploads.clearDone());
        },
    });

    const mayAttach = data?.viewer.attach === true;
    const attachments = data?.attachments ?? [];

    const onDrop = (e: DragEvent<HTMLElement>) => {
        if (!mayAttach) return;
        e.preventDefault();
        setDragging(false);
        void uploads.add(Array.from(e.dataTransfer.files));
    };

    return (
        <section
            aria-labelledby={headingId}
            className={`space-y-default rounded-md ${dragging ? 'outline outline-2 outline-border-emphasis' : ''}`}
            onDragOver={(e) => {
                if (!mayAttach || !Array.from(e.dataTransfer.types).includes('Files')) return;
                e.preventDefault();
                setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
        >
            <div className="flex items-center justify-between gap-compact">
                <h2 id={headingId} className="text-sm font-semibold text-content-emphasis">
                    {tAttach('heading')}
                    {attachments.length > 0 ? ` (${attachments.length})` : ''}
                </h2>
                {mayAttach && (
                    <>
                        <input
                            ref={input}
                            id={inputId}
                            type="file"
                            multiple
                            className="sr-only"
                            tabIndex={-1}
                            aria-label={tAttach('attach')}
                            onChange={(e) => {
                                const chosen = Array.from(e.target.files ?? []);
                                e.target.value = '';
                                void uploads.add(chosen);
                            }}
                        />
                        <Button variant="secondary" size="sm" text={tAttach('attach')} onClick={() => input.current?.click()} />
                    </>
                )}
            </div>
            {error && <p role="alert">{tAttach('loadFailed')}</p>}
            <UploadingRows files={uploads.files} onDismiss={uploads.dismiss} />
            <AttachmentList attachments={attachments} nameOf={nameOf} onRemove={(a) => remove(a)} onChanged={() => void mutate()} label={tAttach('heading')} />
            {data && attachments.length === 0 && uploads.files.length === 0 && (
                <p className="text-sm text-content-muted">{mayAttach ? tAttach('emptyCanAttach') : tAttach('empty')}</p>
            )}
        </section>
    );
}
