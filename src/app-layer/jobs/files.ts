/**
 * The file jobs (sub-phase 4.4a; docs/porting/maps/4.4.md, "Jobs";
 * docs/files.md).
 *
 *   - `file-check` (on demand): one upload's check (`checkUpload`), as the
 *     workspace's system user, at most `FILE_CHECK_CONCURRENCY` (2) at once
 *     in a worker process. A retry is queued with its delay; the sweep is the
 *     backstop.
 *   - `file-check-sweep` (every 15 minutes): re-queues uploads finished but
 *     unclaimed for 10 minutes and PENDING files whose next attempt (or a
 *     lapsed lease) is due. Idempotent: a check that is not due does nothing.
 *   - `file-removal` (every 15 minutes): drains the removal queue.
 *   - `attachment-purge` (03:25 UTC): the purge, per live workspace holding
 *     stored files.
 *
 * Written fresh for Islestone.
 */
import { buildTenantSystemJobContext, resolveMemberContext } from '../context-system';
import { FileRepository } from '../repositories/FileRepository';
import { purgeWorkspaceAttachments, type AttachmentPurgeCounts } from '../usecases/attachment-purge';
import { afterFileCheck, type AfterCheckDeps } from '../usecases/attachment-effects';
import { afterChecklistRecordPdfCheck } from '../usecases/checklist-record-send';
import { ITEM_FILE_READS } from '../usecases/attachment';
import { recheckHeldFile, type FileRecheckOutcome } from '../usecases/file-allow';
import { checkUpload, type FileCheckOutcome } from '../usecases/file-check';
import { pageFileReads } from '../usecases/page-attachment';
import { drainFileRemovals, type FileRemovalResult } from '../usecases/file-removal';
import { makeFileThumbnail, type FileThumbnailOutcome } from '../usecases/file-thumbnail';
import { expireWorkspaceUploads } from '../usecases/file-upload-expiry';
import { enqueue } from './queue';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { attachmentPurgeDays, fileCheckConcurrency } from '@/lib/files/config';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';

/** An upload finished this long ago that no check claimed is queued again. */
export const UNCLAIMED_AFTER_MS = 10 * 60 * 1000;

// ─── file-check ─────────────────────────────────────────────────────

/** What a check's continuation queues: an image's thumbnail, and a checklist record's send or re-render (4.5c). */
function followUps(tenantId: string): AfterCheckDeps {
    return {
        enqueueThumbnail: async (id) => {
            await enqueue('file-thumbnail', { tenantId, storedFileId: id });
        },
        afterRecordPdf: async (recordId, outcome) => {
            const ctx = await buildTenantSystemJobContext({ tenantId, job: 'checklist-record-pdf' });
            await afterChecklistRecordPdfCheck(ctx, recordId, outcome, {
                enqueueRerender: async (id) => {
                    await enqueue('checklist-record-pdf', { tenantId, recordId: id, rerender: true });
                },
                enqueueSend: async (id) => {
                    await enqueue('checklist-record-send', { tenantId, recordId: id });
                },
            });
        },
    };
}

let running = 0;
const waiting: Array<() => void> = [];

/** The in-process bound on checks at once (`FILE_CHECK_CONCURRENCY`). */
async function withCheckSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (running >= fileCheckConcurrency()) await new Promise<void>((resolve) => waiting.push(resolve));
    running += 1;
    try {
        return await fn();
    } finally {
        running -= 1;
        waiting.shift()?.();
    }
}

export async function processFileCheck(payload: { tenantId: string; uploadId: string }): Promise<FileCheckOutcome> {
    return runJob('file-check', () =>
        withCheckSlot(async () => {
            const ctx = await buildTenantSystemJobContext({ tenantId: payload.tenantId, job: 'file-check' });
            return checkUpload(ctx, payload.uploadId, {
                scheduleRetry: async (uploadId, at) => {
                    await enqueue('file-check', { tenantId: payload.tenantId, uploadId }, { delay: Math.max(0, at.getTime() - Date.now()) });
                },
                afterCheck: (storedFileId, outcome) =>
                    outcome === 'CLEAN' || outcome === 'QUARANTINED' || outcome === 'UNCHECKED'
                        ? afterFileCheck(ctx, storedFileId, outcome, followUps(payload.tenantId))
                        : Promise.resolve(),
            });
        }),
    );
}

// ─── file-check-sweep ───────────────────────────────────────────────

export interface FileCheckSweepResult {
    queued: number;
}

export async function processFileCheckSweep(options: { tenantId?: string; now?: Date } = {}): Promise<FileCheckSweepResult> {
    return runJob('file-check-sweep', async () => {
        const now = options.now ?? new Date();
        const due = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) =>
            FileRepository.checksDue(db, now, new Date(now.getTime() - UNCLAIMED_AFTER_MS)),
        );
        const seen = new Set<string>();
        let queued = 0;
        for (const row of due) {
            if (seen.has(row.uploadId) || (options.tenantId && row.tenantId !== options.tenantId)) continue;
            seen.add(row.uploadId);
            // guardrail-allow: n+1 — one enqueue per due check, bounded by the sweep's two pages of 500
            await enqueue('file-check', { tenantId: row.tenantId, uploadId: row.uploadId });
            queued += 1;
        }
        logger.info('file check sweep finished', { component: 'jobs', queued });
        return { queued };
    });
}

// ─── file-removal ───────────────────────────────────────────────────

export async function processFileRemoval(options: { tenantId?: string } = {}): Promise<FileRemovalResult> {
    return runJob('file-removal', () => drainFileRemovals(options));
}

// ─── attachment-purge ───────────────────────────────────────────────

export interface AttachmentPurgeResult extends AttachmentPurgeCounts {
    tenants: number;
}

export async function processAttachmentPurge(options: { tenantId?: string; now?: Date; windowDays?: number } = {}): Promise<AttachmentPurgeResult> {
    return runJob('attachment-purge', async () => {
        const now = options.now ?? new Date();
        const windowDays = options.windowDays ?? attachmentPurgeDays();
        const tenantIds = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => FileRepository.workspacesWithFiles(db, options.tenantId));
        const result: AttachmentPurgeResult = { tenants: 0, heldAttachments: 0, deletedAttachments: 0, files: 0, bytes: 0 };
        for (const tenantId of tenantIds) {
            const ctx = await buildTenantSystemJobContext({ tenantId, job: 'attachment-purge' });
            const r = await purgeWorkspaceAttachments(ctx, now, windowDays);
            result.tenants += 1;
            result.heldAttachments += r.heldAttachments;
            result.deletedAttachments += r.deletedAttachments;
            result.files += r.files;
            result.bytes += r.bytes;
        }
        logger.info('attachment purge finished', { component: 'jobs', ...result, windowDays });
        return result;
    });
}

// ─── file-thumbnail (4.4b) ──────────────────────────────────────────

export async function processFileThumbnail(payload: { tenantId: string; storedFileId: string }): Promise<FileThumbnailOutcome> {
    return runJob('file-thumbnail', async () => {
        const ctx = await buildTenantSystemJobContext({ tenantId: payload.tenantId, job: 'file-thumbnail' });
        return makeFileThumbnail(ctx, payload.storedFileId);
    });
}

// ─── file-recheck (4.4c) ────────────────────────────────────────────

/**
 * One held file's re-check, as the person who asked, re-resolved now: someone
 * who has left the workspace, or who no longer sees the file's parent,
 * changes nothing (`REFUSED`, `NOT_HELD`). Never as the system user. Shares
 * the checks' slots, so re-checks and checks together stay within
 * `FILE_CHECK_CONCURRENCY`.
 */
export async function processFileRecheck(payload: { tenantId: string; storedFileId: string; attachmentId: string; requestedByUserId: string }): Promise<FileRecheckOutcome | 'REFUSED'> {
    return runJob('file-recheck', () =>
        withCheckSlot(async () => {
            const ctx = await resolveMemberContext({ tenantId: payload.tenantId, userId: payload.requestedByUserId, job: 'file-recheck', discriminator: payload.storedFileId });
            if (!ctx) {
                logger.info('file recheck refused: the person who asked is no longer an active member', { component: 'jobs', storedFileId: payload.storedFileId });
                return 'REFUSED' as const;
            }
            const outcome = await recheckHeldFile(ctx, payload.attachmentId, (parent) => (parent.pageId ? pageFileReads(parent.pageId) : ITEM_FILE_READS), {
                afterClean: async (storedFileId) => {
                    const system = await buildTenantSystemJobContext({ tenantId: payload.tenantId, job: 'file-recheck' });
                    await afterFileCheck(system, storedFileId, 'CLEAN', followUps(payload.tenantId));
                },
            });
            logger.info('file recheck finished', { component: 'jobs', storedFileId: payload.storedFileId, outcome });
            return outcome;
        }),
    );
}

// ─── file-upload-expiry (4.4b) ──────────────────────────────────────

export interface FileUploadExpiryResult {
    tenants: number;
    uploads: number;
    bytes: number;
}

export async function processFileUploadExpiry(options: { tenantId?: string; now?: Date } = {}): Promise<FileUploadExpiryResult> {
    return runJob('file-upload-expiry', async () => {
        const now = options.now ?? new Date();
        const tenantIds = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => FileRepository.workspacesWithExpiredUploads(db, now));
        const result: FileUploadExpiryResult = { tenants: 0, uploads: 0, bytes: 0 };
        for (const tenantId of tenantIds) {
            if (options.tenantId && tenantId !== options.tenantId) continue;
            const ctx = await buildTenantSystemJobContext({ tenantId, job: 'file-upload-expiry' });
            const r = await expireWorkspaceUploads(ctx, now);
            result.tenants += 1;
            result.uploads += r.uploads;
            result.bytes += r.bytes;
        }
        logger.info('upload expiry finished', { component: 'jobs', ...result });
        return result;
    });
}
