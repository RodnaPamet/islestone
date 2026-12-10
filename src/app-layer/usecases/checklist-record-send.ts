/**
 * Sending a completed checklist record (sub-phase 4.5c; docs/porting/maps/4.5.md,
 * "Notifications and sending the PDF"; owner decision 475; ADR 0018).
 *
 * No PDF library here: the module the file check's continuation reaches is
 * kept apart from the renderer (`checklist-record-pdf.ts`), so `pdfkit` is
 * loaded only by the job that renders (`tests/guards/pdf-renderer-seam.test.ts`).
 *
 *   - {@link afterChecklistRecordPdfCheck}: 4.4's `file-check` ended on a
 *     record's PDF. CLEAN or QUARANTINED: the send is queued. UNCHECKED: the
 *     PDF is rendered once more, and when the second one cannot be checked
 *     either, the send is queued (the email goes with a link).
 *   - {@link sendChecklistRecordCompleted}: once per record, as the
 *     workspace's system user, the recipients resolved now through
 *     `resolveListRecipients` (the record's list, `checklists.view`, its
 *     project; the starter and the signers beside it; members only, the
 *     workspace live): the `CHECKLIST_RECORD_COMPLETED` bell, then the email
 *     to whoever takes it at once, naming the PDF's attachment for
 *     `processOutbox` to resolve when it sends. Never the BCC mailbox.
 *     One counts-only `CHECKLIST_RECORD_SENT` entry; a second run finds it and
 *     sends nothing. A record with no PDF (no store, or the sweep's window
 *     passed without one; owner decision 554) is sent the same way with no
 *     attachment, and its email says the PDF is not available; a PDF filed
 *     after that send sends nothing more.
 *
 * The only writer of an outbox row with an attachment
 * (`tests/guards/outbox-attachment-seam.test.ts`).
 *
 * Written fresh for Islestone.
 */
import { logEvent } from '../events/audit';
import { createChecklistRecordCompletedNotifications, type ChecklistRecordCompletedNotice } from '../notifications/checklist';
import { enqueueEmail } from '../notifications/enqueue';
import { resolveListRecipients } from '../notifications/recipient-list';
import { memberDeliveries } from '../notifications/settings';
import { ChecklistRecordRepository } from '../repositories/ChecklistRecordRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import type { RequestContext } from '../types';
import { recordPage } from '@/lib/checklists/record-types';
import { runInTenantContext } from '@/lib/db-context';
import { logger } from '@/lib/observability/logger';

/** A record's PDFs, the removed one of a re-render included: the first render and its one re-render. */
export const PDF_RENDERS_MAX = 2;

export interface AfterPdfCheckDeps {
    /** Queue `checklist-record-pdf` again, as the re-render of a PDF that could not be checked. */
    enqueueRerender: (recordId: string) => Promise<void>;
    /** Queue `checklist-record-send`. */
    enqueueSend: (recordId: string) => Promise<void>;
}

export type AfterPdfCheckOutcome = 'SEND' | 'RERENDER' | 'NONE';

/**
 * What follows a record's PDF check. A failure is logged and never undoes
 * the check; the PDF sweep renders again what this did not.
 */
export async function afterChecklistRecordPdfCheck(
    ctx: RequestContext,
    recordId: string,
    outcome: 'CLEAN' | 'QUARANTINED' | 'UNCHECKED',
    deps: AfterPdfCheckDeps,
): Promise<AfterPdfCheckOutcome> {
    try {
        if (outcome === 'UNCHECKED') {
            const renders = await runInTenantContext(ctx, (db) => ChecklistRecordRepository.generatedPdfsOf(db, ctx, recordId));
            if (renders.length < PDF_RENDERS_MAX) {
                await deps.enqueueRerender(recordId);
                return 'RERENDER';
            }
        }
        await deps.enqueueSend(recordId);
        return 'SEND';
    } catch (err) {
        logger.warn('checklist record PDF follow-up failed', { component: 'checklists', recordId, outcome, error: err instanceof Error ? err.name : 'unknown' });
        return 'NONE';
    }
}

export type ChecklistRecordSendOutcome =
    | { outcome: 'SENT'; recipients: number; emails: number; attached: boolean }
    | { outcome: 'SENT_ALREADY' | 'NOT_COMPLETED' | 'NOT_FOUND' };

/** Ring and mail a completed record's people, once. `ctx` is the workspace's system user. */
export async function sendChecklistRecordCompleted(ctx: RequestContext, recordId: string): Promise<ChecklistRecordSendOutcome> {
    const result = await runInTenantContext(ctx, async (db): Promise<ChecklistRecordSendOutcome> => {
        const { sent } = await ChecklistRecordRepository.lockSendAndCheck(db, ctx, recordId);
        if (sent) return { outcome: 'SENT_ALREADY' };
        const header = await ChecklistRecordRepository.header(db, ctx, { kind: 'ALL' }, recordId);
        if (!header) return { outcome: 'NOT_FOUND' };
        if (header.status !== 'COMPLETED') return { outcome: 'NOT_COMPLETED' };
        const [results, signOffs, pdfs, workspace] = await Promise.all([
            ChecklistRecordRepository.results(db, ctx, recordId),
            ChecklistRecordRepository.signOffs(db, ctx, recordId, { live: true }),
            ChecklistRecordRepository.generatedPdfsOf(db, ctx, recordId),
            ChecklistRecordRepository.workspaceOf(db, ctx),
        ]);
        const pdf = pdfs.find((p) => p.deletedAt === null) ?? null;
        const counts = { passed: 0, failed: 0, notApplicable: 0, itemsOpened: 0 };
        for (const r of results) {
            if (r.removedInVersionNumber !== null) continue;
            if (r.value === 'PASSED') counts.passed++;
            else if (r.value === 'FAILED') counts.failed++;
            else counts.notApplicable++;
            if (r.workItemOpenedHere) counts.itemsOpened++;
        }
        // Members only, resolved now: the record's list, and the starter, the
        // person who completed it and the signers beside it, each once; the
        // workspace must be live.
        const people = await resolveListRecipients(db, ctx.tenantId, {
            listIds: header.recipientListId ? [header.recipientListId] : [],
            projectId: header.projectId,
            alsoUserIds: [header.startedByUserId, ...(header.completedByUserId ? [header.completedByUserId] : []), ...signOffs.flatMap((s) => (s.signedByUserId ? [s.signedByUserId] : []))],
            may: (p) => p.checklists.view,
        });
        const notice: ChecklistRecordCompletedNotice = {
            recordId,
            checklistName: header.checklistName,
            recordName: header.name,
            projectName: header.projectName,
            counts,
        };
        const linkPath = `/t/${workspace?.slug ?? ''}${recordPage(recordId)}`;
        const userIds = people.userIds.filter((id) => id !== ctx.userId);
        await createChecklistRecordCompletedNotifications(db, ctx.tenantId, notice, userIds, linkPath);
        const deliveries = await memberDeliveries(db, ctx.tenantId, 'CHECKLIST_RECORD_COMPLETED', userIds);
        const mailed = userIds.filter((id) => deliveries.get(id)?.email === 'IMMEDIATE');
        const contacts = await MembershipRepository.contactsOf(db, mailed);
        let emails = 0;
        for (const person of contacts) {
            if (!person.email) continue;
            // guardrail-allow: n+1 — one outbox row per recipient, bounded by the list's cap and the record's signers.
            const row = await enqueueEmail(db, {
                tenantId: ctx.tenantId,
                type: 'CHECKLIST_RECORD_COMPLETED',
                toEmail: person.email,
                entityId: recordId,
                requestId: ctx.requestId,
                payload: {
                    checklistName: header.checklistName,
                    recordName: header.name ?? undefined,
                    projectName: header.projectName,
                    counts,
                    linkPath,
                },
                ...(pdf ? { attachmentId: pdf.id } : {}),
            });
            if (row) emails++;
        }
        await logEvent(db, ctx, {
            action: 'CHECKLIST_RECORD_SENT',
            entityType: 'ChecklistRecord',
            entityId: recordId,
            details: 'A completed checklist record was sent to its people',
            detailsJson: { category: 'custom', event: 'checklist_record_sent' },
            metadata: { recipients: userIds.length, emails, attachmentId: pdf?.id ?? null, pdfCheck: pdf?.storedFile.check ?? null },
        });
        return { outcome: 'SENT', recipients: userIds.length, emails, attached: pdf !== null };
    });
    logger.info('checklist record sent', { component: 'checklists', recordId, ...result });
    return result;
}
