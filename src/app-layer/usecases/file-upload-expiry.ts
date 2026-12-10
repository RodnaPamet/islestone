/**
 * The upload expiry (sub-phase 4.4b; docs/porting/maps/4.4.md, "The upload
 * path", step 5; "Jobs", `file-upload-expiry`). Hourly, as each workspace's
 * system user: an upload older than 24 hours that nothing will finish (never
 * finished, a comment's draft never posted, or released as lost by the
 * check) is ended. Its reservation is returned, its staged bytes and tus's
 * `.json` deleted, a draft's pending or checked file removed (the removal
 * trigger records its objects), and the row deleted; one counts-only
 * `FILE_UPLOADS_EXPIRED` per workspace that had any. A finished, bound
 * upload is the check's, never the expiry's.
 *
 * Written fresh for Islestone.
 */
import { unlink } from 'node:fs/promises';

import { runInTenantContext } from '@/lib/db-context';
import { stagedUploadPath } from '@/lib/files/config';
import { release } from '@/lib/files/limits';
import { logger } from '@/lib/observability/logger';

import { logEvent } from '../events/audit';
import { FileRepository } from '../repositories/FileRepository';
import type { RequestContext } from '../types';
import { usageAfterRemoval } from './file-check';

export interface UploadExpiryCounts {
    uploads: number;
    bytes: number;
}

/** Remove an ended upload's staged bytes and tus's record of it (also a person's stop, `cancelUpload`). */
export async function removeStagedUpload(uploadId: string): Promise<void> {
    for (const path of [stagedUploadPath(uploadId), `${stagedUploadPath(uploadId)}.json`]) {
        await unlink(path).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOENT') logger.warn('upload expiry: staged file not deleted', { component: 'files', code: err.code });
        });
    }
}

/** At most this many pages a run per workspace (500 each). */
const MAX_PAGES = 20;

export async function expireWorkspaceUploads(ctx: RequestContext, now: Date): Promise<UploadExpiryCounts> {
    const counts: UploadExpiryCounts = { uploads: 0, bytes: 0 };
    for (let page = 0; page < MAX_PAGES; page++) {
        const ended = await runInTenantContext(ctx, async (db) => {
            let usage = await FileRepository.lockUsage(db, ctx);
            const uploads = await FileRepository.lockExpiredUploadsPage(db, ctx, now);
            if (uploads.length === 0) return [];
            const files: string[] = [];
            for (const u of uploads) {
                if (u.storedFileId) files.push(u.storedFileId);
                else usage = release(usage, u.byteCount);
            }
            await FileRepository.deleteUploads(db, ctx, uploads.map((u) => u.id));
            for (const fileId of files) {
                // guardrail-allow: n+1 — one delete per draft file, at most one page of 500
                const deleted = await FileRepository.deleteUnattachedFile(db, ctx, fileId);
                if (deleted) usage = usageAfterRemoval(usage, [deleted]);
            }
            await FileRepository.setUsage(db, ctx, usage);
            return uploads;
        });
        if (ended.length === 0) break;
        for (const u of ended) {
            // guardrail-allow: n+1 — one unlink pair per ended upload, at most one page of 500
            await removeStagedUpload(u.id);
            counts.uploads += 1;
            counts.bytes += Number(u.byteCount);
        }
    }
    if (counts.uploads > 0) {
        await runInTenantContext(ctx, (db) =>
            logEvent(db, ctx, {
                action: 'FILE_UPLOADS_EXPIRED',
                entityType: 'FileUpload',
                entityId: ctx.tenantId,
                details: `${counts.uploads} upload(s) expired`,
                detailsJson: { category: 'data_lifecycle', operation: 'purged', recordCount: counts.uploads, model: 'FileUpload' },
                metadata: { uploads: counts.uploads, bytes: counts.bytes },
            }),
        );
    }
    return counts;
}
