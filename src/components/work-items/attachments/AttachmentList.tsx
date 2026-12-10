'use client';

/**
 * Attached files as a list (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Attachments on items, comments and pages", "Downloads and previews";
 * decisions 458 to 461). Shared by the detail's Attachments section and each
 * comment's files.
 *
 * Each row names the file, its size, who attached it and when, and its state:
 * "Checking for malware…" while the check runs, "Held" for a file the check
 * quarantined or could not check (no bytes are ever served for it), or, once
 * available, its thumbnail (an image the thumbnail job reached), "Preview"
 * where one exists (PNG, JPEG, GIF, WebP and PDF) and "Download". "Remove"
 * shows only where the server said the caller may (`removable`). The bytes are
 * always the read route's (`/api/t/<slug>/files/<id>?as=…`), same-origin; a
 * download is a 302 to a short-lived signed URL the page never sees.
 *
 * Uploads in flight are listed above the files with their progress and a
 * "Stop" button (`UploadingRows`).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { lazy, Suspense, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import type { AttachmentData } from '@/lib/files/attachments';
import { formatBytes } from '@/lib/format-bytes';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { useFilePaths } from '../data/file-paths';
import type { UploadingFile } from '../data/use-uploads';

const AttachmentPreview = lazy(() => import('./AttachmentPreview'));
// A held file's two acts (4.4c) are rare: their buttons, requests and dialog load only for a row the server offers them on.
const HeldFileActions = lazy(() => import('./HeldFileActions'));

export function AttachmentList({
    attachments,
    nameOf,
    onRemove,
    onChanged,
    label,
}: {
    attachments: readonly AttachmentData[];
    /** A member's display name, or the "former member" wording. */
    nameOf: (userId: string | null) => string;
    onRemove?: (attachment: AttachmentData) => void;
    /** A held file was allowed or queued for another check: read the list again. */
    onChanged?: () => void;
    /** The list's accessible name. */
    label: string;
}) {
    const tFiles = useTranslations('workItems.attachments');
    const apiUrl = useTenantApiUrl();
    const paths = useFilePaths();
    const [previewing, setPreviewing] = useState<AttachmentData | null>(null);
    if (attachments.length === 0) return null;
    return (
        <>
            <ul className="space-y-tight" aria-label={label}>
                {attachments.map((a) => (
                    <li key={a.id} className="flex items-center gap-compact rounded-md border border-border-subtle p-2">
                        <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded bg-bg-muted text-xs text-content-muted" aria-hidden>
                            {a.state === 'available' && a.thumbnail ? (
                                // eslint-disable-next-line @next/next/no-img-element -- a same-origin stream behind the session; next/image's optimiser would fetch it without one
                                <img src={apiUrl(paths.read(a.id, 'thumbnail'))} alt="" className="size-10 object-cover" loading="lazy" />
                            ) : (
                                <span>{extensionOf(a.fileName)}</span>
                            )}
                        </div>
                        <div className="min-w-0 flex-1">
                            <p className="truncate text-sm text-content-emphasis" title={a.fileName}>
                                {a.fileName}
                            </p>
                            <p className="text-xs text-content-muted">
                                {formatBytes(a.byteCount)} · {a.createdBy ? (a.createdBy.name ?? nameOf(a.createdBy.id)) : nameOf(null)} · {formatDateTime(a.createdAt)}
                            </p>
                            {a.state === 'checking' && <p className="text-xs text-content-muted">{tFiles('checking')}</p>}
                            {a.state === 'held' && (
                                <p className="text-xs text-content-error">{a.held === 'unchecked' ? tFiles('heldUnchecked') : tFiles('heldQuarantined')}</p>
                            )}
                            {a.allowed && <p className="text-xs text-content-muted">{tFiles('allowedNote')}</p>}
                        </div>
                        <div className="flex shrink-0 items-center gap-tight">
                            {a.state === 'available' && a.preview && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    text={tFiles('preview')}
                                    aria-label={tFiles('previewNamed', { name: a.fileName })}
                                    onClick={() => setPreviewing(a)}
                                />
                            )}
                            {a.state === 'available' && (
                                <a
                                    href={apiUrl(paths.read(a.id, 'download'))}
                                    className="rounded px-2 py-1 text-sm text-content-default hover:bg-bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    aria-label={tFiles('downloadNamed', { name: a.fileName })}
                                >
                                    {tFiles('download')}
                                </a>
                            )}
                            {(a.recheckable || a.allowable) && (
                                <Suspense fallback={null}>
                                    <HeldFileActions attachment={a} onChanged={onChanged} />
                                </Suspense>
                            )}
                            {a.removable && onRemove && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    text={tFiles('remove')}
                                    aria-label={tFiles('removeNamed', { name: a.fileName })}
                                    onClick={() => onRemove(a)}
                                />
                            )}
                        </div>
                    </li>
                ))}
            </ul>
            {previewing && (
                <Suspense fallback={null}>
                    <AttachmentPreview attachment={previewing} onClose={() => setPreviewing(null)} />
                </Suspense>
            )}
        </>
    );
}

/** Uploads in flight, finished or failed, with progress and "Stop" or "Dismiss". */
export function UploadingRows({ files, onDismiss }: { files: readonly UploadingFile[]; onDismiss: (id: string) => void }) {
    const tUploads = useTranslations('workItems.attachments');
    if (files.length === 0) return null;
    return (
        <ul className="space-y-tight" aria-label={tUploads('uploading')}>
            {files.map((f) => (
                <li key={f.id} className="flex items-center gap-compact rounded-md border border-border-subtle p-2">
                    <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-content-emphasis" title={f.name}>
                            {f.name}
                        </p>
                        {f.status === 'uploading' && (
                            <progress
                                className="h-1 w-full"
                                max={100}
                                value={Math.round(f.progress * 100)}
                                aria-label={tUploads('progressNamed', { name: f.name })}
                            />
                        )}
                        {f.status === 'done' && <p className="text-xs text-content-muted">{tUploads('uploaded', { size: formatBytes(f.byteCount) })}</p>}
                        {f.status === 'failed' && (
                            <p role="alert" className="text-xs text-content-error">
                                {f.error}
                            </p>
                        )}
                    </div>
                    <Button
                        variant="ghost"
                        size="sm"
                        text={f.status === 'uploading' ? tUploads('stop') : tUploads('dismiss')}
                        aria-label={f.status === 'uploading' ? tUploads('stopNamed', { name: f.name }) : tUploads('dismissNamed', { name: f.name })}
                        onClick={() => onDismiss(f.id)}
                    />
                </li>
            ))}
        </ul>
    );
}

/** The extension in capitals for a file without a thumbnail ("PDF", "DOCX"), or nothing. */
export function extensionOf(fileName: string): string {
    const dot = fileName.lastIndexOf('.');
    if (dot <= 0 || dot === fileName.length - 1) return '';
    return fileName.slice(dot + 1, dot + 6).toUpperCase();
}
