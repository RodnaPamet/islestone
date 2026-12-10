'use client';

/**
 * Uploads in flight (sub-phase 4.4b; docs/porting/maps/4.4.md, "The upload
 * path (4.4b)"; decision 453): Uppy's headless core with its tus plugin,
 * loaded on demand the first time a person chooses a file, so neither
 * reaches a page's first load. One Uppy per section (an item's attachments,
 * a comment's composer), never a dashboard or a drop UI of Uppy's own: the
 * section draws its rows from {@link UploadingFile}.
 *
 *   - The creation goes to `POST /api/t/<slug>/uploads` with the metadata
 *     the route reads (`filename`, `parent`, `workItemId`, or `checkResultId`
 *     for a check result's evidence, 4.5b), and nothing else
 *     Uppy would add; the chunks follow the `Location` the server answered.
 *   - Chunks of {@link UPLOAD_CHUNK_BYTES} (under the proxy's 10 MB body
 *     limit), retried after {@link UPLOAD_RETRY_DELAYS_MS}; a refusal
 *     (4xx but 409's conflict of offsets, 423 and 429) is never retried.
 *   - A finished upload names its id (the `Location`'s last segment): an
 *     item's file is already attached when it finishes; a comment's draft is
 *     bound when the comment is posted (`uploadIds`).
 *   - Stopping a file in flight is Uppy's own `DELETE` of the upload, which
 *     returns the reservation; a stopped or failed file leaves the list.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Body, Meta, Uppy } from '@uppy/core';
import { ATTACHMENT_ID_HEADER, UPLOAD_CHUNK_BYTES, UPLOAD_RETRY_DELAYS_MS } from '@/lib/files/attachments';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

/** One file the person chose, as the section shows it. */
export interface UploadingFile {
    /** Uppy's id for the file (not the upload's). */
    id: string;
    name: string;
    byteCount: number;
    /** 0 to 1. */
    progress: number;
    status: 'uploading' | 'done' | 'failed';
    /** The upload's id once it finished (a comment's draft is bound by it). */
    uploadId: string | null;
    /** Why it failed, in words the person can act on. */
    error: string | null;
}

/** Where a page's upload goes (4.4c): its Attachments panel, an image in its content, or a comment being written. */
export type PageUploadTarget = 'LISTED' | 'EMBEDDED' | 'COMMENT';

/** What an upload is for: an item (4.4b), a page (4.4c) or a check result's evidence (4.5b). Each has its own route and metadata. */
export type UploadParent =
    | { workItemId: string; parent: 'WORK_ITEM' | 'COMMENT' }
    | { pageId: string; target: PageUploadTarget }
    | { checkResultId: string; parent: 'CHECK_RESULT' };

export type UseUploadsOptions = UploadParent & {
    /** A file finished (an item's or a page's file is attached by now; `attachmentId` names it). */
    onUploaded?: (uploadId: string, attachmentId: string | null) => void;
};

/** The creation route and the metadata it reads, for a parent. */
export function uploadRouteOf(parent: UploadParent): { path: string; meta: Record<string, string>; fields: string[] } {
    if ('pageId' in parent) {
        return { path: `/pages/${encodeURIComponent(parent.pageId)}/uploads`, meta: { target: parent.target }, fields: ['filename', 'target'] };
    }
    // Evidence (4.5b; owner decision 539): the shared upload route, naming the result and no item.
    if ('checkResultId' in parent) {
        return { path: '/uploads', meta: { parent: parent.parent, checkResultId: parent.checkResultId }, fields: ['filename', 'parent', 'checkResultId'] };
    }
    return { path: '/uploads', meta: { parent: parent.parent, workItemId: parent.workItemId }, fields: ['filename', 'parent', 'workItemId'] };
}

type UppyInstance = Uppy<Meta, Body>;

/** The refusal the server named, read from tus's error (its `originalResponse`), or `null`. */
export function refusalOf(error: unknown): { status: number; code: string | null; message: string | null } | null {
    const response = (error as { originalResponse?: { getStatus?: () => number; getBody?: () => string } } | null)?.originalResponse;
    if (!response?.getStatus) return null;
    const status = response.getStatus();
    let code: string | null = null;
    let message: string | null = null;
    try {
        const body = JSON.parse(response.getBody?.() ?? '') as { error?: { code?: unknown; message?: unknown; details?: { reason?: unknown } } };
        const reason = body.error?.details?.reason;
        code = typeof reason === 'string' ? reason : typeof body.error?.code === 'string' ? body.error.code : null;
        message = typeof body.error?.message === 'string' ? body.error.message : null;
    } catch {
        // tus answers some refusals in plain text.
    }
    return { status, code, message };
}

/** The upload's id from the `Location` the server answered (`…/uploads/<id>`). */
export function uploadIdOf(uploadURL: string | undefined): string | null {
    if (!uploadURL) return null;
    const last = uploadURL.split('?')[0]!.replace(/\/+$/, '').split('/').pop();
    return last ? decodeURIComponent(last) : null;
}

/** Whether tus should try a failed request again: never a refusal the server meant. */
export function shouldRetry(status: number | null): boolean {
    if (status === null) return true;
    if (status === 409 || status === 423 || status === 429) return true;
    return status >= 500;
}

/** One Uppy with its tus plugin for a route, loaded on demand; `attachmentOf` answers the attachment a finished upload made. */
export async function createUploader(endpoint: string, route: { meta: Record<string, string>; fields: string[] }): Promise<{ uppy: UppyInstance; attachmentOf: (uploadURL: string | undefined) => string | null }> {
    const [{ default: UppyClass }, { default: Tus }] = await Promise.all([import('@uppy/core'), import('@uppy/tus')]);
    const uppy: UppyInstance = new UppyClass<Meta, Body>({ autoProceed: true, allowMultipleUploadBatches: true, meta: route.meta });
    /** The attachment each finished upload made, by the upload's URL (the last chunk's response names it). */
    const attached = new Map<string, string>();
    uppy.use(Tus, {
        endpoint,
        chunkSize: UPLOAD_CHUNK_BYTES,
        retryDelays: [...UPLOAD_RETRY_DELAYS_MS],
        // Only what the route reads; never Uppy's `name`, `type` or a relative path.
        allowedMetaFields: route.fields,
        removeFingerprintOnSuccess: true,
        onShouldRetry: (err) => shouldRetry(refusalOf(err)?.status ?? null),
        onAfterResponse: (req, res) => {
            const attachmentId = res.getHeader(ATTACHMENT_ID_HEADER);
            const uploadId = uploadIdOf(req.getURL());
            if (attachmentId && uploadId) attached.set(uploadId, attachmentId);
        },
    });
    return { uppy, attachmentOf: (uploadURL) => attached.get(uploadIdOf(uploadURL) ?? '') ?? null };
}

export function useUploads(options: UseUploadsOptions) {
    const { onUploaded } = options;
    const route = uploadRouteOf(options);
    const routeKey = `${route.path} ${JSON.stringify(route.meta)}`;
    const t = useTranslations('workItems.attachments');
    const apiUrl = useTenantApiUrl();
    const [files, setFiles] = useState<UploadingFile[]>([]);
    const uppyRef = useRef<UppyInstance | null>(null);
    const loading = useRef<Promise<UppyInstance> | null>(null);
    const onUploadedRef = useRef(onUploaded);
    useEffect(() => {
        onUploadedRef.current = onUploaded;
    }, [onUploaded]);

    const patch = useCallback((id: string, change: Partial<UploadingFile>) => {
        setFiles((current) => current.map((f) => (f.id === id ? { ...f, ...change } : f)));
    }, []);

    const errorText = useCallback(
        (error: unknown): string => {
            const refusal = refusalOf(error);
            if (!refusal) return t('uploadFailed');
            if (refusal.status === 413 || refusal.code === 'FILE_TOO_LARGE') return t('tooLarge');
            if (refusal.code === 'FILE_LIMIT_REACHED') return t('workspaceFull');
            if (refusal.code === 'TOO_MANY_ATTACHMENTS') return t('tooMany');
            if (refusal.code === 'ATTACHMENTS_OFF') return t('attachmentsOff');
            if (refusal.code === 'PROJECT_ARCHIVED') return t('archived');
            if (refusal.status === 503 || refusal.code === 'FILE_STORAGE_OFF' || refusal.code === 'FILE_CHECKS_UNAVAILABLE') return t('unavailable');
            return refusal.message ?? t('uploadFailed');
        },
        [t],
    );

    const load = useCallback(async (): Promise<UppyInstance> => {
        if (uppyRef.current) return uppyRef.current;
        if (!loading.current) {
            loading.current = (async () => {
                const { uppy, attachmentOf } = await createUploader(apiUrl(route.path), route);
                uppy.on('upload-progress', (file, progress) => {
                    if (!file || !progress.bytesTotal) return;
                    patch(file.id, { progress: Math.min(1, (progress.bytesUploaded ?? 0) / progress.bytesTotal) });
                });
                uppy.on('upload-success', (file, response) => {
                    if (!file) return;
                    const uploadId = uploadIdOf(response.uploadURL);
                    patch(file.id, { status: 'done', progress: 1, uploadId });
                    if (uploadId) onUploadedRef.current?.(uploadId, attachmentOf(response.uploadURL));
                });
                uppy.on('upload-error', (file, error) => {
                    if (!file) return;
                    patch(file.id, { status: 'failed', error: errorText(error) });
                });
                uppyRef.current = uppy;
                return uppy;
            })();
        }
        return loading.current!;
        // `routeKey` names the route and its metadata: one Uppy per parent.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [apiUrl, routeKey, patch, errorText]);

    useEffect(
        () => () => {
            uppyRef.current?.destroy();
            uppyRef.current = null;
            loading.current = null;
        },
        [],
    );

    /** Start uploading the chosen files. */
    const add = useCallback(
        async (chosen: readonly File[]) => {
            if (chosen.length === 0) return;
            const uppy = await load();
            for (const file of chosen) {
                try {
                    const id = uppy.addFile({ name: file.name, type: file.type || 'application/octet-stream', data: file, meta: { filename: file.name } });
                    setFiles((current) => [...current, { id, name: file.name, byteCount: file.size, progress: 0, status: 'uploading', uploadId: null, error: null }]);
                } catch {
                    // Uppy refuses the same file twice in one batch; the first one is already listed.
                }
            }
        },
        [load],
    );

    /** Stop a file in flight (tus DELETE returns the reservation), or forget a finished or failed one. */
    const dismiss = useCallback((id: string) => {
        const uppy = uppyRef.current;
        if (uppy?.getFile(id)) uppy.removeFile(id);
        setFiles((current) => current.filter((f) => f.id !== id));
    }, []);

    /** Forget every finished file (a comment was posted with them). */
    const clearDone = useCallback(() => {
        const uppy = uppyRef.current;
        setFiles((current) => {
            for (const f of current) if (f.status === 'done' && uppy?.getFile(f.id)) uppy.removeFile(f.id);
            return current.filter((f) => f.status !== 'done');
        });
    }, []);

    return useMemo(
        () => ({
            files,
            add,
            dismiss,
            clearDone,
            busy: files.some((f) => f.status === 'uploading'),
            finishedUploadIds: files.flatMap((f) => (f.status === 'done' && f.uploadId ? [f.uploadId] : [])),
        }),
        [files, add, dismiss, clearDone],
    );
}
