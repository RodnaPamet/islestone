/**
 * Files for integration tests (sub-phase 4.4b): an upload reserved and
 * staged as a person's, then checked with the in-process scanner, so its file
 * is CLEAN in the configured local store and bound as an attachment by the
 * product's own path (`checkUpload`'s claim). The caller sets
 * `STORAGE_PROVIDER=local`, `FILE_STORAGE_PATH` and `FILE_UPLOAD_STAGING_PATH`.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { FileRepository } from '@/app-layer/repositories/FileRepository';
import type { RequestContext } from '@/app-layer/types';
import { checkUpload } from '@/app-layer/usecases/file-check';
import { reserveUpload } from '@/app-layer/usecases/file-upload';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { stagedUploadPath } from '@/lib/files/config';
import { eicarTestString, FakeScanner } from '@/lib/files/fake-scanner';

/** The smallest file `file-type` reads as `application/pdf`. */
export const TINY_PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1');

/** A 1×1 PNG. */
export const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c636000010000050001' + '0d0a2db40000000049454e44ae426082',
    'hex',
);

/** What a fixture's file hangs from: an item (or one of its comments), since 4.4c a page (or one of its comments), or since 4.5b a check result. */
export type FixtureParent =
    | { workItemId: string; commentId?: string | null }
    | { pageId: string; commentId?: string | null; placement?: 'LISTED' | 'EMBEDDED' }
    // Evidence of a check result (4.5b): it names the result and no item.
    | { checkResultId: string; workItemId?: null; commentId?: undefined }
    // A file an intake request holds (4.4d): kept from a verified sender's email, here reserved as the caller's.
    | { intakeRequestId: string; workItemId?: null; commentId?: undefined };

/** An upload reserved and staged, finished, not yet checked. */
export async function stagedUploadOf(ctx: RequestContext, input: FixtureParent & { bytes: Buffer; fileName: string; completed?: boolean }) {
    const onPage = 'pageId' in input;
    const evidenceOf = 'checkResultId' in input ? input.checkResultId : null;
    const requestOf = 'intakeRequestId' in input ? input.intakeRequestId : null;
    const upload = await reserveUpload(ctx, {
        parent: evidenceOf ? 'CHECK_RESULT' : requestOf ? 'INTAKE_REQUEST' : input.commentId === undefined || input.commentId === null ? (onPage ? 'PAGE' : 'WORK_ITEM') : 'COMMENT',
        workItemId: 'workItemId' in input ? (input.workItemId ?? null) : null,
        checkResultId: evidenceOf,
        commentId: input.commentId ?? null,
        pageId: onPage ? input.pageId : null,
        intakeRequestId: requestOf,
        placement: onPage ? (input.placement ?? 'LISTED') : 'LISTED',
        fileName: input.fileName,
        byteCount: BigInt(input.bytes.length),
        completed: input.completed ?? true,
    });
    await fs.mkdir(path.dirname(stagedUploadPath(upload.id)), { recursive: true });
    await fs.writeFile(stagedUploadPath(upload.id), input.bytes);
    return upload;
}

async function checkedAttachment(ctx: RequestContext, uploadId: string, want: 'CLEAN' | 'QUARANTINED') {
    const outcome = await checkUpload(ctx, uploadId, { scanner: new FakeScanner() });
    if (outcome !== want) throw new Error(`file fixture: the check answered ${outcome}, not ${want}`);
    return runInTenantContext(ctx, async (db) => {
        const row = await FileRepository.findUpload(db, ctx, uploadId);
        const storedFileId = row!.storedFileId!;
        const attachments = await FileRepository.attachmentsOfFile(db, ctx, storedFileId);
        return { attachmentId: attachments[0]!.id, storedFileId, uploadId };
    });
}

/** An available (CLEAN) attachment of an item or a page, or of one of their comments. */
export async function availableAttachment(
    ctx: RequestContext,
    input: FixtureParent & { bytes?: Buffer; fileName?: string },
): Promise<{ attachmentId: string; storedFileId: string; uploadId: string }> {
    const upload = await stagedUploadOf(ctx, { ...input, bytes: input.bytes ?? TINY_PDF, fileName: input.fileName ?? 'matrix.pdf' });
    return checkedAttachment(ctx, upload.id, 'CLEAN');
}

/** A held (QUARANTINED) attachment: the EICAR test file, which the in-process scanner names (4.4c: "Allow this file", the re-check). */
export async function heldAttachment(
    ctx: RequestContext,
    input: FixtureParent & { fileName?: string },
): Promise<{ attachmentId: string; storedFileId: string; uploadId: string }> {
    const upload = await stagedUploadOf(ctx, { ...input, bytes: Buffer.from(eicarTestString(), 'latin1'), fileName: input.fileName ?? 'held.txt' });
    return checkedAttachment(ctx, upload.id, 'QUARANTINED');
}
