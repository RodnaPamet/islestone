/**
 * Evidence of a check result (sub-phase 4.5b; docs/porting/maps/4.5.md,
 * "Evidence"; owner decision 477; ADR 0017's parent `CHECK_RESULT`).
 *
 * A file is uploaded through 4.4b's path naming the result (`startUpload`
 * asks `checklists.record`), checked like any file, and read through
 * `GET /files/:id` under `checklists.view` and the record's project.
 * Here: a result's files, and a file's removal. Evidence changes only while
 * the record is Started and the result's section is open and not signed
 * (the trigger `check_result_attachment_frozen` holds it for every writer).
 * Evidence names are not searched (decision 477).
 *
 * Written fresh for Islestone.
 */
import { assertCanReadChecklists, assertCanRecordChecklists, mayRecordChecklists } from '../policies/checklist.policies';
import { visibleProjects } from '../policies/project-visibility';
import { ChecklistRecordRepository } from '../repositories/ChecklistRecordRepository';
import { FileRepository } from '../repositories/FileRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import type { RequestContext } from '../types';
import { assertEvidenceTarget, attachmentDataOf, removeLockedAttachmentInTx } from './attachment';
import { ATTACHMENTS_PER_CHECK_RESULT } from '@/lib/checklists/record-types';
import { runInTenantContext } from '@/lib/db-context';
import { notFound } from '@/lib/errors/types';
import type { AttachmentData } from '@/lib/files/attachments';
import { configuredStorageName } from '@/lib/storage';

export interface CheckResultEvidenceData {
    /** The result the files belong to; `null` while the check has no result (nothing can be attached yet). */
    checkResultId: string | null;
    attachments: AttachmentData[];
    viewer: { attach: boolean };
}

/** `GET /checklist-records/:id/results/:checkId/attachments` (`checklists.view`). */
export async function listCheckResultEvidence(ctx: RequestContext, recordId: string, checkId: string): Promise<CheckResultEvidenceData> {
    assertCanReadChecklists(ctx);
    return runInTenantContext(ctx, async (db) => {
        const header = await ChecklistRecordRepository.header(db, ctx, await visibleProjects(ctx, db), recordId);
        if (!header) throw notFound('Checklist record not found');
        const result = await ChecklistRecordRepository.resultOf(db, ctx, recordId, checkId);
        if (!result) return { checkResultId: null, attachments: [], viewer: { attach: false } };
        const rows = await FileRepository.listCheckResultAttachments(db, ctx, result.id, ATTACHMENTS_PER_CHECK_RESULT);
        const parties = await MembershipRepository.partiesOf(db, ctx, [...new Set(rows.map((r) => r.createdByUserId).filter((id): id is string => id !== null))]);
        const names = new Map(parties.map((p) => [p.userId, p.name]));
        let writable = false;
        if (header.status === 'STARTED' && header.projectArchivedAt === null && result.removedInVersionNumber === null && mayRecordChecklists(ctx)) {
            const [sections, checks, signOffs] = await Promise.all([
                ChecklistRecordRepository.versionSections(db, ctx, header.versionId),
                ChecklistRecordRepository.versionChecks(db, ctx, header.versionId),
                ChecklistRecordRepository.signOffs(db, ctx, recordId, { live: true }),
            ]);
            const section = sections.find((s) => s.id === checks.find((c) => c.id === checkId)?.sectionId);
            const position = new Map(sections.map((s) => [s.id, s.position]));
            const signed = signOffs.some((o) => o.sectionId === section?.id && o.signedAt !== null);
            const waiting = signOffs.some((o) => o.signedAt === null && section !== undefined && (position.get(o.sectionId) ?? Infinity) < section.position);
            writable = section !== undefined && !signed && !waiting;
        }
        const settings = await FileRepository.getSettings(db, ctx);
        const open = configuredStorageName() !== null && (settings?.attachmentsOn ?? true);
        return { checkResultId: result.id, attachments: rows.map((r) => attachmentDataOf(ctx, r, names, writable)), viewer: { attach: open && writable } };
    });
}

/** `DELETE /checklist-records/:id/results/:checkId/attachments/:attachmentId` (`checklists.record`). */
export async function removeCheckResultEvidence(ctx: RequestContext, recordId: string, checkId: string, attachmentId: string, now: Date = new Date()): Promise<{ removed: true }> {
    assertCanRecordChecklists(ctx);
    return runInTenantContext(ctx, async (db) => {
        const result = await ChecklistRecordRepository.resultOf(db, ctx, recordId, checkId);
        if (!result) throw notFound('Attachment not found');
        const target = await assertEvidenceTarget(db, ctx, result.id);
        if (!(await FileRepository.lockAttachment(db, ctx, attachmentId))) throw notFound('Attachment not found');
        const row = await FileRepository.findAttachment(db, ctx, attachmentId);
        if (!row || row.parent !== 'CHECK_RESULT' || row.checkResultId !== result.id) throw notFound('Attachment not found');
        await removeLockedAttachmentInTx(db, ctx, row, now);
        ChecklistRecordRepository.touched(db, ctx, { id: target.recordId, projectId: target.projectId, version: target.version });
        return { removed: true as const };
    });
}
