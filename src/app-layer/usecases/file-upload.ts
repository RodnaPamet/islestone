/**
 * An upload's reservation and row (sub-phase 4.4a; docs/porting/maps/4.4.md,
 * "The upload path (4.4b)", steps 1 and 3; owner decision 453).
 *
 * 4.4a builds no upload route: the tus routes, `startUpload` and its parent
 * checks are 4.4b's. What 4.4a needs is the one write that reserves an
 * upload's bytes on the workspace's counter and records the `FileUpload` row
 * the check reads, so the check, the sweep and the purge can be driven end to
 * end. 4.4b's `startUpload` builds on `reserveUploadInTx`; nothing else
 * writes a `FileUpload` row.
 *
 *   - The name is sanitised (`sanitizePlainText`), NFC-normalised and cut to
 *     255 characters; it is encrypted by the manifest and never logged.
 *   - The reservation is taken under the usage row's lock (`lockUsage`), so
 *     two uploads that together pass the workspace's total leave exactly one
 *     reserved: 413 `FILE_TOO_LARGE` past the per-file limit, 413
 *     `FILE_LIMIT_REACHED` past the total.
 *
 * Written fresh for Islestone.
 */
import { FileRepository, type FileParentColumns, type FileUploadRow } from '../repositories/FileRepository';
import type { RequestContext } from '../types';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db-context';
import { AppError } from '@/lib/errors/types';
import { fileCeilings } from '@/lib/files/config';
import { effectiveLimits, reserve, reserveGenerated } from '@/lib/files/limits';
import { sanitizePlainText } from '@/lib/security/sanitize';

/** The longest stored file name, after NFC (docs/porting/maps/4.4.md, "StoredFile"). */
export const FILE_NAME_MAX = 255;
/** An upload left unfinished this long is ended by `file-upload-expiry` (4.4b). */
export const UPLOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** A stored file's name: sanitised, NFC, at most 255 characters, never empty. */
export function cleanFileName(raw: string): string {
    const clean = sanitizePlainText(raw).normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    const cut = Array.from(clean).slice(0, FILE_NAME_MAX).join('');
    return cut.length > 0 ? cut : 'file';
}

export interface ReserveUploadInput extends FileParentColumns {
    fileName: string;
    byteCount: bigint;
    /** Whether the last byte has arrived (tus `onUploadFinish`); the check reads only finished uploads. */
    completed: boolean;
}

/** A reservation the workspace's limits refused: past the per-file limit, or past the workspace's total. */
export type ReserveRefusal = 'TOO_LARGE' | 'LIMIT_REACHED';

/**
 * Reserve the bytes and write the row, in the caller's transaction, or say
 * which limit refused it (nothing written then). A GENERATED file (4.5c, the
 * checklist record's PDF) is reserved past the workspace's limits, never
 * past the deployment's per-file ceiling (`reserveGenerated`). An inbound
 * email's file (4.4d) is counted as any upload is, and a refusal is not an
 * error there: the file is dropped and counted.
 */
export async function tryReserveUploadInTx(
    db: PrismaTx,
    ctx: RequestContext,
    input: ReserveUploadInput,
    now: Date = new Date(),
): Promise<{ ok: true; upload: FileUploadRow } | { ok: false; reason: ReserveRefusal }> {
    const settings = await FileRepository.getSettings(db, ctx);
    const limits = effectiveLimits(fileCeilings(), settings);
    const usage = await FileRepository.lockUsage(db, ctx);
    const outcome = input.placement === 'GENERATED' ? reserveGenerated(usage, fileCeilings(), input.byteCount) : reserve(usage, limits, input.byteCount);
    if (!outcome.ok) return { ok: false, reason: outcome.reason };
    await FileRepository.setUsage(db, ctx, outcome.usage);
    const upload = await FileRepository.createUpload(db, ctx, {
        uploadedByUserId: ctx.userId,
        parent: input.parent,
        workItemId: input.workItemId,
        commentId: input.commentId,
        pageId: input.pageId,
        intakeRequestId: input.intakeRequestId,
        checkResultId: input.checkResultId ?? null,
        checklistRecordId: input.checklistRecordId ?? null,
        placement: input.placement,
        fileName: cleanFileName(input.fileName),
        byteCount: input.byteCount,
        expiresAt: new Date(now.getTime() + UPLOAD_LIFETIME_MS),
        completedAt: input.completed ? now : null,
    });
    return { ok: true, upload };
}

/** {@link tryReserveUploadInTx}, a refusal thrown as 413 `FILE_TOO_LARGE` or `FILE_LIMIT_REACHED`. */
export async function reserveUploadInTx(db: PrismaTx, ctx: RequestContext, input: ReserveUploadInput, now: Date = new Date()): Promise<FileUploadRow> {
    const result = await tryReserveUploadInTx(db, ctx, input, now);
    if (!result.ok) {
        throw result.reason === 'TOO_LARGE'
            ? new AppError('This file is larger than the workspace allows.', 'PAYLOAD_TOO_LARGE', 413, true, { reason: 'FILE_TOO_LARGE' })
            : new AppError('The workspace has no room for this file.', 'PAYLOAD_TOO_LARGE', 413, true, { reason: 'FILE_LIMIT_REACHED' });
    }
    return result.upload;
}

/** The same write in a transaction of its own. */
export async function reserveUpload(ctx: RequestContext, input: ReserveUploadInput, now?: Date): Promise<FileUploadRow> {
    return runInTenantContext(ctx, (db) => reserveUploadInTx(db, ctx, input, now));
}
