/**
 * The attachment purge (sub-phase 4.4a; docs/porting/maps/4.4.md, "Jobs";
 * owner decisions 462 and 463; docs/files.md, "Removal").
 *
 * In one workspace, as its system user:
 *
 *   1. Held files (QUARANTINED, UNCHECKED) nobody allowed, checked more than
 *      30 days ago, lose their attachments (decisions 462 and 463).
 *   2. Attachments soft-deleted more than `ATTACHMENT_PURGE_DAYS` ago are
 *      deleted, in pages of 500 locked in id order.
 *   3. Stored files no attachment names are deleted (the removal trigger
 *      records their objects for `file-removal`), in pages of 500, the usage
 *      row locked first and decreased by their bytes (a PENDING file's from
 *      the reservation).
 *
 * One counts-only `FILES_REMOVED` entry when anything went. Written fresh
 * for Islestone.
 */
import { logEvent } from '../events/audit';
import { FileRepository } from '../repositories/FileRepository';
import type { RequestContext } from '../types';
import { usageAfterRemoval } from './file-check';
import { runInTenantContext } from '@/lib/db-context';
import { HELD_FILE_DAYS } from '@/lib/files/config';

const DAY_MS = 86_400_000;
/** At most this many pages of each step a run; the next night continues. */
const MAX_PAGES = 200;

export interface AttachmentPurgeCounts {
    heldAttachments: number;
    deletedAttachments: number;
    files: number;
    bytes: number;
}

export async function purgeWorkspaceAttachments(ctx: RequestContext, now: Date, windowDays: number): Promise<AttachmentPurgeCounts> {
    const counts: AttachmentPurgeCounts = { heldAttachments: 0, deletedAttachments: 0, files: 0, bytes: 0 };
    const heldBefore = new Date(now.getTime() - HELD_FILE_DAYS * DAY_MS);
    const deletedBefore = new Date(now.getTime() - windowDays * DAY_MS);

    for (let page = 0; page < MAX_PAGES; page += 1) {
        const n = await runInTenantContext(ctx, async (db) => {
            const ids = await FileRepository.heldFilesBefore(db, ctx, heldBefore);
            return FileRepository.deleteAttachmentsOfFiles(db, ctx, ids);
        });
        counts.heldAttachments += n;
        if (n === 0) break;
    }
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const n = await runInTenantContext(ctx, (db) => FileRepository.purgeDeletedAttachmentsPage(db, ctx, deletedBefore));
        counts.deletedAttachments += n;
        if (n === 0) break;
    }
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const deleted = await runInTenantContext(ctx, async (db) => {
            const usage = await FileRepository.lockUsage(db, ctx);
            const ids = await FileRepository.lockUnattachedFilesPage(db, ctx);
            const rows = await FileRepository.deleteUnattachedFiles(db, ctx, ids);
            if (rows.length > 0) await FileRepository.setUsage(db, ctx, usageAfterRemoval(usage, rows));
            return rows;
        });
        counts.files += deleted.length;
        counts.bytes += deleted.reduce((sum, row) => sum + Number(row.byteCount), 0);
        if (deleted.length === 0) break;
    }

    if (counts.files + counts.deletedAttachments + counts.heldAttachments > 0) {
        await runInTenantContext(ctx, (db) =>
            logEvent(db, ctx, {
                action: 'FILES_REMOVED',
                entityType: 'StoredFile',
                entityId: ctx.tenantId,
                details: `Removed ${counts.files} files and ${counts.deletedAttachments + counts.heldAttachments} attachments`,
                detailsJson: { category: 'data_lifecycle', operation: 'purged', recordCount: counts.files, model: 'StoredFile', graceDays: windowDays },
                metadata: { ...counts, windowDays, heldFileDays: HELD_FILE_DAYS },
            }),
        );
    }
    return counts;
}
