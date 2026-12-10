'use client';

/**
 * A page's "Attachments" panel (sub-phase 4.4c; docs/porting/maps/4.4.md,
 * "Attachments on items, comments and pages"): the page's listed files with
 * their state, preview, download, "Remove" through the undo toast, and a
 * held file's "Check again" and "Allow this file" where the server offers
 * them. The same rows as an item's section (`AttachmentList`), read and
 * written through the page's own routes (`PageFilePathsProvider`). Images in
 * the page's content are not listed here: they live with the content.
 *
 * What the panel offers follows the read's `viewer`, asked on the server.
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useId, useRef, useState, type DragEvent } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { AttachmentList, UploadingRows } from '@/components/work-items/attachments/AttachmentList';
import { PageFilePathsProvider } from '@/components/work-items/data/page-file-paths';
import { useUploads } from '@/components/work-items/data/use-uploads';

import { usePageAttachmentRemoval, usePageAttachments } from './use-page-attachments';

export default function PageAttachmentsPanel({ pageId, nameOf }: { pageId: string; nameOf: (userId: string | null) => string }) {
    const tAttach = useTranslations('workItems.attachments');
    const headingId = useId();
    const { data, error, mutate } = usePageAttachments(pageId);
    const { remove } = usePageAttachmentRemoval(pageId);
    const input = useRef<HTMLInputElement>(null);
    const [dragging, setDragging] = useState(false);
    const uploads = useUploads({
        pageId,
        target: 'LISTED',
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
        <PageFilePathsProvider pageId={pageId}>
            <section
                aria-labelledby={headingId}
                data-testid="page-attachments"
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
        </PageFilePathsProvider>
    );
}
