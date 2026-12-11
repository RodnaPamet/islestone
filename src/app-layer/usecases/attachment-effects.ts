/**
 * What follows a file's check (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Notifications and live updates", "Jobs"; ADR 0017; owner decisions 458,
 * 462 and 463). Run by the `file-check` job after the check's promotion has
 * committed, as the workspace's system user:
 *
 *   - CLEAN: the item's watchers hear `attached` (once per uploader, item
 *     and hour: an upload batch rings once), never the uploader; an image
 *     that has a preview is queued for `file-thumbnail`;
 *   - QUARANTINED or UNCHECKED: the `FILE_QUARANTINED` / `FILE_UNCHECKED`
 *     bell to the uploader, or to the workspace's Owners when the uploader
 *     is no longer an active member. Never the file's name. An intake
 *     email's file (4.4d) was uploaded by the workspace's system user, so
 *     its bell goes to the Owners, worded as an email's file and linked to
 *     the request (or to the item it was copied to).
 *   - A checklist record's PDF (4.5c), whatever the outcome: only the
 *     record's continuation (`afterRecordPdf`), never a bell here.
 *
 * A failure here is logged and never undoes the check: the file's state is
 * already committed and shown.
 *
 * Written fresh for Islestone.
 */
import { formatKey } from '../domain/work-item-key';
import { runInTenantContext } from '@/lib/db-context';
import { previewKindOf } from '@/lib/files/attachments';
import { logger } from '@/lib/observability/logger';
import { tenantIntakeRequestPath } from '@/lib/intake/paths';
import { tenantPagePath } from '@/lib/pages/paths';
import { isTenantSystemUserId } from '@/lib/tenant-system-user';
import { tenantWorkItemPath } from '@/lib/work-item-paths';

import { createFileHeldNotifications } from '../notifications/file-held';
import { FileRepository } from '../repositories/FileRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { ringSignOffsAfterEvidence } from './checklist-record';
import { emitWatcherActivity } from './work-item-shared';

export interface AfterCheckDeps {
    /** Queue the thumbnail of an available image (`file-thumbnail`). */
    enqueueThumbnail?: (storedFileId: string) => Promise<void>;
    /**
     * A checklist record's PDF was checked (4.5c): its continuation queues
     * the send, or the one re-render of a PDF that could not be checked
     * (`afterChecklistRecordPdfCheck`). Nobody else hears of a PDF's check:
     * no watcher, no held-file bell (the record's people hear when it is sent).
     */
    afterRecordPdf?: (recordId: string, outcome: 'CLEAN' | 'QUARANTINED' | 'UNCHECKED') => Promise<void>;
    now?: () => Date;
}

/** The discriminator of an `attached` watcher bell: one per uploader, item and hour. */
export function attachedDiscriminator(uploaderId: string, at: Date): string {
    return `${uploaderId}:${at.toISOString().slice(0, 13)}`;
}

export async function afterFileCheck(
    ctx: RequestContext,
    storedFileId: string,
    outcome: 'CLEAN' | 'QUARANTINED' | 'UNCHECKED',
    deps: AfterCheckDeps = {},
): Promise<void> {
    try {
        const facts = await runInTenantContext(ctx, (db) => FileRepository.checkFollowUp(db, ctx, storedFileId));
        if (!facts) return;
        const slugged: RequestContext = { ...ctx, tenantSlug: ctx.tenantSlug ?? facts.tenantSlug ?? undefined };
        if (facts.checklistRecordIds.length > 0) {
            for (const recordId of facts.checklistRecordIds) await deps.afterRecordPdf?.(recordId, outcome);
            return;
        }
        if (outcome === 'CLEAN') {
            if (previewKindOf(facts.contentType) === 'image' && deps.enqueueThumbnail) await deps.enqueueThumbnail(storedFileId);
            const at = (deps.now ?? (() => new Date()))();
            // Evidence of a check result (4.5b): its section may now be ready for its signer.
            await ringSignOffsAfterEvidence(slugged, storedFileId);
            await emitWatcherActivity(
                slugged,
                facts.workItemIds.map((workItemId) => ({
                    workItemId,
                    kind: 'attached' as const,
                    discriminator: attachedDiscriminator(facts.uploadedByUserId, at),
                    detail: 'new attachment',
                    skipUserIds: [facts.uploadedByUserId],
                })),
            );
            return;
        }
        await runInTenantContext(ctx, async (db) => {
            const active = await MembershipRepository.listActiveUserIds(db, ctx, [facts.uploadedByUserId]);
            const toUploader = active.has(facts.uploadedByUserId);
            const userIds = toUploader
                ? [facts.uploadedByUserId]
                : (await MembershipRepository.activeMembershipsBySeniority(db, ctx, 50)).filter((m) => m.role === 'OWNER').map((m) => m.userId);
            const items = await WorkItemRepository.listForFanOut(db, ctx, facts.workItemIds.slice(0, 1));
            const item = items[0];
            // A page's file (4.4c): the bell links to the page and says "a page".
            const pageId = item ? null : (facts.pageIds[0] ?? null);
            // An intake email's file (4.4d): nobody attached it; the request is its place until it is copied.
            const fromIntakeEmail = isTenantSystemUserId(facts.uploadedByUserId) && facts.intakeRequestIds.length > 0;
            const requestId = item || pageId ? null : (facts.intakeRequestIds[0] ?? null);
            await createFileHeldNotifications(db, {
                tenantId: ctx.tenantId,
                type: outcome === 'QUARANTINED' ? 'FILE_QUARANTINED' : 'FILE_UNCHECKED',
                storedFileId,
                userIds,
                toUploader,
                workItem: item ? { id: item.id, key: formatKey(item.project.keyPrefix, item.number) } : null,
                onPage: pageId !== null,
                fromIntakeEmail,
                linkUrl: !slugged.tenantSlug
                    ? null
                    : item
                      ? tenantWorkItemPath(slugged.tenantSlug, item.id)
                      : pageId
                        ? tenantPagePath(slugged.tenantSlug, pageId)
                        : requestId
                          ? tenantIntakeRequestPath(slugged.tenantSlug, requestId)
                          : null,
            });
        });
    } catch (err) {
        logger.warn('file check follow-up failed', { component: 'files', storedFileId, outcome, error: err instanceof Error ? err.name : 'unknown' });
    }
}
