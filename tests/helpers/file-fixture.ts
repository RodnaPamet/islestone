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
import { FakeScanner } from '@/lib/files/fake-scanner';

/** The smallest file `file-type` reads as `application/pdf`. */
export const TINY_PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1');

/** A 1×1 PNG. */
export const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c636000010000050001' + '0d0a2db40000000049454e44ae426082',
    'hex',
);

/** An upload reserved and staged, finished, not yet checked. */
export async function stagedUploadOf(ctx: RequestContext, input: { workItemId: string; commentId?: string | null; bytes: Buffer; fileName: string; completed?: boolean }) {
    const upload = await reserveUpload(ctx, {
        parent: input.commentId === undefined ? 'WORK_ITEM' : 'COMMENT',
        workItemId: input.workItemId,
        commentId: input.commentId ?? null,
        pageId: null,
        intakeRequestId: null,
        placement: 'LISTED',
        fileName: input.fileName,
        byteCount: BigInt(input.bytes.length),
        completed: input.completed ?? true,
    });
    await fs.mkdir(path.dirname(stagedUploadPath(upload.id)), { recursive: true });
    await fs.writeFile(stagedUploadPath(upload.id), input.bytes);
    return upload;
}

/** An available (CLEAN) attachment of an item, or of one of its comments. */
export async function availableAttachment(
    ctx: RequestContext,
    input: { workItemId: string; commentId?: string | null; bytes?: Buffer; fileName?: string },
): Promise<{ attachmentId: string; storedFileId: string; uploadId: string }> {
    const upload = await stagedUploadOf(ctx, { ...input, bytes: input.bytes ?? TINY_PDF, fileName: input.fileName ?? 'matrix.pdf' });
    const outcome = await checkUpload(ctx, upload.id, { scanner: new FakeScanner() });
    if (outcome !== 'CLEAN') throw new Error(`file fixture: the check answered ${outcome}`);
    return runInTenantContext(ctx, async (db) => {
        const row = await FileRepository.findUpload(db, ctx, upload.id);
        const storedFileId = row!.storedFileId!;
        const attachments = await FileRepository.attachmentsOfFile(db, ctx, storedFileId);
        return { attachmentId: attachments[0]!.id, storedFileId, uploadId: upload.id };
    });
}
