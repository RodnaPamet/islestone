/**
 * The file check (sub-phase 4.4a; docs/porting/maps/4.4.md, "The upload path",
 * step 4; ADR 0017; owner decisions 450, 454, 462 and 463; docs/files.md,
 * "The check").
 *
 * One run handles one upload, as the workspace's system user, in this order;
 * nothing that reads or writes bytes runs inside a transaction:
 *
 *   1. **Claim** (one transaction): the upload locked; a parent gone since
 *      the upload started ends it `PARENT_GONE` and returns its reservation;
 *      otherwise a `StoredFile` row is made `PENDING` with its `Attachment`
 *      and the upload names it. A file already claimed is taken again only
 *      through its lease (`nextCheckAt`), so two runs never check one file
 *      at once.
 *   2. **Detection** on the first 4,100 bytes (`file-type`; plain text when
 *      the head is UTF-8 with no control bytes). A refused type, extension
 *      or script (decision 454) ends the upload `TYPE_REFUSED`: the
 *      attachment and the file are deleted (audited `ATTACHMENT_REMOVED`) and
 *      the reservation returned. The browser's declared type is never read.
 *   3. **The scan**: the staged bytes streamed once to clamd (INSTREAM),
 *      hashed on the way. `FOUND` is `QUARANTINED`; the scanner's limit or
 *      encryption alert is `UNCHECKED` at once; no answer is retried after
 *      1, 5 and 30 minutes, 2 and 6 hours, then `UNCHECKED`. No scanner is no
 *      answer: a file is never marked clean without one.
 *   4. **Store**: the bytes streamed again into the store, under `files/`
 *      when CLEAN and `held/` otherwise (a held key is never signed or
 *      streamed, decision 462); the store's hash must equal the scan's.
 *   5. **Promote** (one transaction, the usage row locked first): the check's
 *      answer written once while the file is still PENDING, the reservation
 *      moved to the stored bytes, a held file's upload marked, and the audit
 *      entry (`ATTACHMENT_ADDED`, `FILE_QUARANTINED` or `FILE_UNCHECKED`;
 *      ids, byte counts and the check, never the name, type or hash).
 *   6. The staged file is deleted.
 *
 * A file deleted while it was checked (its parent purged) is noticed at the
 * promotion: the object just written is deleted and nothing else changes.
 *
 * Written fresh for Islestone; the claim, "hash before scan" and "no scan in
 * a transaction" follow inflect-compliance's `av-rescan.ts` (pattern only).
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat, unlink } from 'node:fs/promises';

import type { FileCheck } from '@prisma/client';

import { logEvent } from '../events/audit';
import { bindUploadInTx, isCommentDraft, makePendingFileInTx, parentColumnsOf } from './attachment-bind';
import { ChecklistRecordRepository } from '../repositories/ChecklistRecordRepository';
import { FileRepository, type FileUploadRow, type StoredFileRow } from '../repositories/FileRepository';
import type { RequestContext } from '../types';
import { runInTenantContext } from '@/lib/db-context';
import { EMBEDDED_IMAGE_CONTENT_TYPES } from '@/lib/files/attachments';
import { stagedUploadPath } from '@/lib/files/config';
import { scanTimeoutMs, type FileScanner, type ScanVerdict } from '@/lib/files/clamd';
import { DETECTION_HEAD_BYTES, detectContentType, refusedFile } from '@/lib/files/detect';
import { promote, release, remove } from '@/lib/files/limits';
import { resolveScanner } from '@/lib/files/scanner';
import { logger } from '@/lib/observability/logger';
import { configuredStorageName, getStorageByName, storedFileKey, type FileStorage } from '@/lib/storage';

/** The waits before each retry of a check that gave no answer (minutes). */
export const CHECK_RETRY_MINUTES = [1, 5, 30, 120, 360] as const;
/** A lease on a check outlasts the scan's timeout by this much. */
const LEASE_MARGIN_MS = 15 * 60 * 1000;

export type FileCheckOutcome =
    | 'NO_STORAGE'
    | 'NOT_FOUND'
    | 'NOT_FINISHED'
    | 'DONE_ALREADY'
    | 'LEASED'
    | 'PARENT_GONE'
    | 'TYPE_REFUSED'
    | 'RETRY'
    | 'LOST'
    | 'GONE'
    | Exclude<FileCheck, 'PENDING'>;

export interface FileCheckDeps {
    /** The scanner; `resolveScanner()` when absent (`null`: none configured). */
    scanner?: FileScanner | null;
    /** The store; the configured provider when absent. */
    storage?: FileStorage;
    now?: () => Date;
    /** Ask for the next attempt at `at`; the sweep is the backstop when this is not given or fails. */
    scheduleRetry?: (uploadId: string, at: Date) => Promise<void>;
    /** After a promotion committed (4.4b): the bells, the watchers and the thumbnail (`afterFileCheck`). */
    afterCheck?: (storedFileId: string, outcome: Exclude<FileCheck, 'PENDING'>) => Promise<void>;
}

function leaseUntil(now: Date, byteCount: bigint): Date {
    return new Date(now.getTime() + scanTimeoutMs(Number(byteCount)) + LEASE_MARGIN_MS);
}

async function readHead(path: string): Promise<Uint8Array> {
    const handle = await open(path, 'r');
    try {
        const buffer = Buffer.alloc(DETECTION_HEAD_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, DETECTION_HEAD_BYTES, 0);
        return buffer.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
}

async function stagedSize(path: string): Promise<number | null> {
    try {
        const s = await stat(path);
        return s.isFile() ? s.size : null;
    } catch {
        return null;
    }
}

/** The staged bytes and, since 4.4b, tus's record of the upload beside them (`<id>.json`). */
async function removeStaged(path: string): Promise<void> {
    for (const p of [path, `${path}.json`]) {
        await unlink(p).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOENT') logger.warn('file check: staged file not deleted', { component: 'files', code: err.code });
        });
    }
}

/** Scan the staged bytes once, hashing them on the way. */
async function scanStaged(scanner: FileScanner, path: string, byteCount: number): Promise<{ verdict: ScanVerdict; sha256: string; bytesRead: number }> {
    const hash = createHash('sha256');
    let bytesRead = 0;
    async function* hashed(): AsyncIterable<Buffer> {
        for await (const chunk of createReadStream(path, { highWaterMark: 256 * 1024 })) {
            const buf = chunk as Buffer;
            hash.update(buf);
            bytesRead += buf.length;
            yield buf;
        }
    }
    const verdict = await scanner.scan(hashed(), byteCount);
    return { verdict, sha256: hash.digest('hex'), bytesRead };
}

interface Claimed {
    upload: FileUploadRow;
    file: StoredFileRow;
}

type ClaimResult = { kind: 'claimed'; claimed: Claimed } | { kind: 'stop'; outcome: FileCheckOutcome };

async function claim(ctx: RequestContext, uploadId: string, now: Date): Promise<ClaimResult> {
    const storageName = configuredStorageName();
    return runInTenantContext(ctx, async (db) => {
        const upload = await FileRepository.lockUpload(db, ctx, uploadId);
        if (!upload) return { kind: 'stop', outcome: 'NOT_FOUND' };
        if (upload.failure) return { kind: 'stop', outcome: 'DONE_ALREADY' };
        if (!upload.completedAt) return { kind: 'stop', outcome: 'NOT_FINISHED' };

        if (upload.storedFileId) {
            const file = await FileRepository.findFile(db, ctx, upload.storedFileId);
            if (!file || file.check !== 'PENDING') return { kind: 'stop', outcome: 'DONE_ALREADY' };
            const leased = await FileRepository.leaseCheck(db, ctx, file.id, now, leaseUntil(now, file.byteCount));
            if (leased !== 1) return { kind: 'stop', outcome: 'LEASED' };
            return { kind: 'claimed', claimed: { upload, file } };
        }

        if (!storageName) return { kind: 'stop', outcome: 'NO_STORAGE' };
        if (!(await parentIsLive(db, ctx, upload))) {
            const usage = await FileRepository.lockUsage(db, ctx);
            await FileRepository.setUsage(db, ctx, release(usage, upload.byteCount));
            await FileRepository.failUpload(db, ctx, upload.id, 'PARENT_GONE');
            return { kind: 'stop', outcome: 'PARENT_GONE' };
        }
        // An upload its finish did not bind (4.4b binds at the finish): the
        // same path, leased for this run.
        const file = await makePendingFileInTx(db, ctx, upload, storageName, leaseUntil(now, upload.byteCount));
        if (!file) throw new Error('file check: the locked upload could not be claimed');
        if (!isCommentDraft(upload)) {
            await bindUploadInTx(db, ctx, {
                storedFileId: file.id,
                createdByUserId: upload.uploadedByUserId,
                fileName: upload.fileName,
                parent: parentColumnsOf(upload),
                fileCheck: file.check,
                byteCount: file.byteCount,
            });
        }
        return { kind: 'claimed', claimed: { upload: { ...upload, storedFileId: file.id }, file } };
    });
}

async function parentIsLive(db: Parameters<typeof FileRepository.workItemIsLive>[0], ctx: RequestContext, upload: FileUploadRow): Promise<boolean> {
    switch (upload.parent) {
        case 'WORK_ITEM':
            return upload.workItemId !== null && FileRepository.workItemIsLive(db, ctx, upload.workItemId);
        case 'PAGE':
            return upload.pageId !== null && FileRepository.pageIsLive(db, ctx, upload.pageId);
        case 'COMMENT':
            // A draft (4.4b) names its item until the comment is posted.
            if (upload.commentId === null) {
                // A page comment's draft (4.4c) names its page.
                if (upload.pageId !== null) return FileRepository.pageIsLive(db, ctx, upload.pageId);
                return upload.workItemId !== null && FileRepository.workItemIsLive(db, ctx, upload.workItemId);
            }
            return FileRepository.commentIsLive(db, ctx, upload.commentId, upload);
        case 'INTAKE_REQUEST':
            return upload.intakeRequestId !== null && FileRepository.intakeRequestExists(db, ctx, upload.intakeRequestId);
        case 'CHECK_RESULT':
            // Evidence (4.5b): only while its result may still take a file (the record's row locked).
            return upload.checkResultId !== null && (await ChecklistRecordRepository.lockEvidenceTarget(db, ctx, upload.checkResultId))?.writable === true;
        case 'CHECKLIST_RECORD':
            // A completed checklist record's PDF (4.5c): its record must still be there, and completed.
            return upload.checklistRecordId !== null && (await ChecklistRecordRepository.isCompleted(db, ctx, upload.checklistRecordId));
    }
}

/** A refused type: the attachment and the file go, the reservation comes back. */
async function refuse(ctx: RequestContext, claimed: Claimed, reason: 'TYPE' | 'EXTENSION' | 'SCRIPT'): Promise<void> {
    await runInTenantContext(ctx, async (db) => {
        const usage = await FileRepository.lockUsage(db, ctx);
        const attachments = await FileRepository.attachmentsOfFile(db, ctx, claimed.file.id);
        await FileRepository.failUpload(db, ctx, claimed.upload.id, 'TYPE_REFUSED');
        await FileRepository.deleteAttachmentsOfFile(db, ctx, claimed.file.id);
        const deleted = await FileRepository.deleteUnattachedFile(db, ctx, claimed.file.id);
        await FileRepository.setUsage(db, ctx, release(usage, claimed.upload.byteCount));
        for (const attachment of attachments) {
            await logEvent(db, ctx, {
                action: 'ATTACHMENT_REMOVED',
                entityType: 'Attachment',
                entityId: attachment.id,
                details: 'An attachment was removed: its file type is refused',
                detailsJson: { category: 'entity_lifecycle', entityName: 'Attachment', operation: 'deleted', summary: 'type refused' },
                metadata: { parent: attachment.parent, storedFileId: claimed.file.id, uploadId: claimed.upload.id, reason: `TYPE_REFUSED:${reason}`, fileDeleted: deleted !== null },
            });
        }
    });
}

/**
 * The bytes are gone (the staged file missing after the retries): the
 * pending file and its attachment go, and the upload is let go for
 * `file-upload-expiry` (4.4b) to end; the sweep no longer takes it.
 */
async function lose(ctx: RequestContext, claimed: Claimed, now: Date): Promise<void> {
    await runInTenantContext(ctx, async (db) => {
        // The usage row first, as every file deletion takes it; the
        // reservation itself stays until the upload is ended (4.4b's expiry).
        await FileRepository.lockUsage(db, ctx);
        await FileRepository.releaseLostUpload(db, ctx, claimed.upload.id, now);
        await FileRepository.deleteAttachmentsOfFile(db, ctx, claimed.file.id);
        await FileRepository.deleteUnattachedFile(db, ctx, claimed.file.id);
    });
}

interface Finished {
    check: Exclude<FileCheck, 'PENDING'>;
    engine: string;
    contentType: string;
    signature?: string;
}

/** Write the bytes and promote; `GONE` when the file was deleted meanwhile. */
async function storeAndPromote(
    ctx: RequestContext,
    claimed: Claimed,
    staged: string,
    finished: Finished,
    scanHash: string | null,
    storage: FileStorage,
    now: Date,
): Promise<FileCheckOutcome | 'MISMATCH'> {
    const area = finished.check === 'CLEAN' ? 'files' : 'held';
    const key = storedFileKey({ tenantId: ctx.tenantId, storedFileId: claimed.file.id, createdAt: claimed.file.createdAt }, area);
    const written = await storage.write(key, createReadStream(staged), { contentType: finished.contentType, maxBytes: Number(claimed.file.byteCount) });
    if (BigInt(written.byteCount) !== claimed.file.byteCount || (scanHash !== null && written.sha256 !== scanHash)) {
        await storage.delete(key);
        return 'MISMATCH';
    }
    const promoted = await runInTenantContext(ctx, async (db) => {
        const usage = await FileRepository.lockUsage(db, ctx);
        const count = await FileRepository.finishCheck(db, ctx, claimed.file.id, {
            check: finished.check,
            storageKey: key,
            sha256: written.sha256,
            contentType: finished.contentType,
            checkEngine: finished.engine.slice(0, 200),
            checkedAt: now,
        });
        if (count !== 1) return false;
        await FileRepository.setUsage(db, ctx, promote(usage, claimed.file.byteCount));
        const attachments = await FileRepository.attachmentsOfFile(db, ctx, claimed.file.id);
        if (finished.check === 'CLEAN') {
            for (const attachment of attachments) {
                await logEvent(db, ctx, {
                    action: 'ATTACHMENT_ADDED',
                    entityType: 'Attachment',
                    entityId: attachment.id,
                    details: 'An attachment was added',
                    detailsJson: { category: 'entity_lifecycle', entityName: 'Attachment', operation: 'created' },
                    metadata: { parent: attachment.parent, storedFileId: claimed.file.id, byteCount: Number(claimed.file.byteCount), uploadedByUserId: claimed.file.uploadedByUserId },
                });
            }
        } else {
            await FileRepository.markUploadsHeld(db, ctx, claimed.file.id, finished.check);
            await logEvent(db, ctx, {
                action: finished.check === 'QUARANTINED' ? 'FILE_QUARANTINED' : 'FILE_UNCHECKED',
                entityType: 'StoredFile',
                entityId: claimed.file.id,
                details: finished.check === 'QUARANTINED' ? 'A file was quarantined by the malware check' : 'A file could not be checked for malware and is held',
                detailsJson: { category: 'status_change', entityName: 'StoredFile', fromStatus: 'PENDING', toStatus: finished.check },
                metadata: {
                    attachmentIds: attachments.map((a) => a.id),
                    byteCount: Number(claimed.file.byteCount),
                    uploadedByUserId: claimed.file.uploadedByUserId,
                    engine: finished.engine.slice(0, 200),
                    ...(finished.signature ? { signature: finished.signature.slice(0, 200) } : {}),
                },
            });
        }
        return true;
    });
    if (!promoted) {
        const still = await runInTenantContext(ctx, (db) => FileRepository.findFile(db, ctx, claimed.file.id));
        if (!still) await storage.delete(key);
        return 'GONE';
    }
    return finished.check;
}

/** Count an attempt that gave no answer; after the last, hold the file UNCHECKED (or lose it when its bytes are gone). */
async function retryOrHold(
    ctx: RequestContext,
    claimed: Claimed,
    staged: string,
    why: string,
    deps: Required<Pick<FileCheckDeps, 'now'>> & FileCheckDeps,
    storage: FileStorage | null,
): Promise<FileCheckOutcome> {
    const now = deps.now();
    const attempts = claimed.file.checkAttempts;
    if (attempts < CHECK_RETRY_MINUTES.length) {
        const at = new Date(now.getTime() + CHECK_RETRY_MINUTES[attempts]! * 60_000);
        await runInTenantContext(ctx, (db) => FileRepository.recordCheckRetry(db, ctx, claimed.file.id, at));
        logger.info('file check: no answer, retry scheduled', { component: 'files', storedFileId: claimed.file.id, attempt: attempts + 1, why });
        if (deps.scheduleRetry) {
            await deps.scheduleRetry(claimed.upload.id, at).catch((err: unknown) => {
                logger.warn('file check: retry not queued; the sweep will take it', { component: 'files', storedFileId: claimed.file.id, error: err instanceof Error ? err.message : 'unknown' });
            });
        }
        return 'RETRY';
    }
    const size = await stagedSize(staged);
    if (size === null || BigInt(size) !== claimed.file.byteCount || !storage) {
        await lose(ctx, claimed, now);
        logger.warn('file check: staged bytes lost after the last attempt', { component: 'files', storedFileId: claimed.file.id });
        return 'LOST';
    }
    const contentType = await detectContentType(await readHead(staged));
    const outcome = await storeAndPromote(ctx, claimed, staged, { check: 'UNCHECKED', engine: `no answer after ${attempts + 1} attempts (${why})`, contentType }, null, storage, now);
    if (outcome !== 'MISMATCH') await removeStaged(staged);
    if (outcome === 'UNCHECKED' && deps.afterCheck) await deps.afterCheck(claimed.file.id, outcome);
    return outcome === 'MISMATCH' ? 'RETRY' : outcome;
}

/** Check one upload (the `file-check` job's body), as the workspace's system user. */
export async function checkUpload(ctx: RequestContext, uploadId: string, input: FileCheckDeps = {}): Promise<FileCheckOutcome> {
    const deps = { ...input, now: input.now ?? (() => new Date()) };
    const claimedResult = await claim(ctx, uploadId, deps.now());
    if (claimedResult.kind === 'stop') {
        if (claimedResult.outcome === 'PARENT_GONE') await removeStaged(stagedUploadPath(uploadId));
        return claimedResult.outcome;
    }
    const claimed = claimedResult.claimed;
    const staged = stagedUploadPath(uploadId);
    const storage = input.storage ?? (configuredStorageName() ? getStorageByName(claimed.file.provider) : null);
    const scanner = input.scanner === undefined ? resolveScanner() : input.scanner;

    const size = await stagedSize(staged);
    if (size === null || BigInt(size) !== claimed.file.byteCount) return retryOrHold(ctx, claimed, staged, 'staged bytes unavailable', deps, storage);

    const head = await readHead(staged);
    const contentType = await detectContentType(head);
    // An embedded file (4.4c) is an image of a type that has a preview copy: anything else is refused as a type is.
    const notAnImage = claimed.upload.placement === 'EMBEDDED' && !(EMBEDDED_IMAGE_CONTENT_TYPES as readonly string[]).includes(contentType);
    const refused = refusedFile({ contentType, fileName: claimed.upload.fileName, head }) ?? (notAnImage ? ('TYPE' as const) : null);
    if (refused) {
        await refuse(ctx, claimed, refused);
        await removeStaged(staged);
        logger.info('file check: type refused', { component: 'files', storedFileId: claimed.file.id, reason: refused });
        return 'TYPE_REFUSED';
    }

    if (!scanner) return retryOrHold(ctx, claimed, staged, 'no scanner configured', deps, storage);
    if (!storage) return retryOrHold(ctx, claimed, staged, 'no store configured', deps, storage);

    const scan = await scanStaged(scanner, staged, size);
    if (scan.verdict.kind === 'ERROR') return retryOrHold(ctx, claimed, staged, 'scanner error', deps, storage);
    if (scan.bytesRead !== size) return retryOrHold(ctx, claimed, staged, 'staged bytes changed', deps, storage);

    const verdict = scan.verdict;
    const finished: Finished =
        verdict.kind === 'CLEAN'
            ? { check: 'CLEAN', engine: verdict.engine, contentType }
            : verdict.kind === 'FOUND'
              ? { check: 'QUARANTINED', engine: verdict.engine, contentType, signature: verdict.signature }
              : { check: 'UNCHECKED', engine: verdict.engine, contentType, signature: verdict.signature };

    let outcome: FileCheckOutcome | 'MISMATCH';
    try {
        outcome = await storeAndPromote(ctx, claimed, staged, finished, scan.sha256, storage, deps.now());
    } catch (err) {
        logger.warn('file check: store write failed', { component: 'files', storedFileId: claimed.file.id, error: err instanceof Error ? err.name : 'unknown' });
        return retryOrHold(ctx, claimed, staged, 'store write failed', deps, storage);
    }
    if (outcome === 'MISMATCH') return retryOrHold(ctx, claimed, staged, 'staged bytes changed', deps, storage);
    await removeStaged(staged);
    logger.info('file check finished', { component: 'files', storedFileId: claimed.file.id, check: outcome, byteCount: Number(claimed.file.byteCount) });
    if ((outcome === 'CLEAN' || outcome === 'QUARANTINED' || outcome === 'UNCHECKED') && deps.afterCheck) await deps.afterCheck(claimed.file.id, outcome);
    return outcome;
}

/** Usage arithmetic the purge shares: a deleted file's bytes leave the counter it was counted on. */
export function usageAfterRemoval(usage: { byteCount: bigint; reservedByteCount: bigint }, deleted: Array<{ byteCount: bigint; check: FileCheck }>) {
    let next = usage;
    for (const row of deleted) next = row.check === 'PENDING' ? release(next, row.byteCount) : remove(next, row.byteCount);
    return next;
}
