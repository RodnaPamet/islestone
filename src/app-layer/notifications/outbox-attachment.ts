/**
 * An outbox row's attachment, resolved when the row is SENT (sub-phase 4.5c;
 * docs/porting/maps/4.5.md, "Notifications and sending the PDF"; owner
 * decision 475).
 *
 * Only the `CHECKLIST_RECORD_COMPLETED` email names one (a CHECK and a
 * trigger on `NotificationOutbox.attachmentId`), and only a checklist
 * record's GENERATED PDF. When `processOutbox` sends the row:
 *
 *   - the PDF is attached only when its file check is CLEAN (an Owner's
 *     allowance of a held file never makes it attachable), its object is
 *     under `files/` and present, and its byte count is at most
 *     `CHECKLIST_PDF_EMAIL_MAX_BYTES` (10 MB: Resend documents 40 MB per
 *     email after Base64, which grows a file by about a third, and many
 *     receiving servers refuse mail above 25 MB);
 *   - otherwise the email goes without it and says so ("too large" when a
 *     CLEAN PDF is over the bound, "not available" for anything else: held,
 *     still checking, removed, or missing from the store).
 *
 * The bytes are streamed from the provider that wrote them into the
 * transport; they never enter the outbox row or a log line, and neither does
 * the file's name.
 *
 * Written fresh for Islestone.
 */
import type { Readable } from 'node:stream';

import type { PrismaClient } from '@prisma/client';

import { runWithAuditContext } from '@/lib/audit-context';
import { getStorageByName, isHeldKey, assertTenantKey } from '@/lib/storage';

import { CHECKLIST_PDF_NOTE, CHECKLIST_PDF_NOTE_MARKER, type ChecklistPdfNote } from './email/checklist-record-completed';

/** The largest PDF a completed checklist record's email carries (decision 475). */
export const CHECKLIST_PDF_EMAIL_MAX_BYTES = 10 * 1024 * 1024;

export interface ResolvedOutboxAttachment {
    note: ChecklistPdfNote;
    attachment: { filename: string; content: Readable; contentType: string } | null;
}

/** What `processOutbox` needs of a row: never its bytes. */
export interface OutboxAttachmentRef {
    tenantId: string;
    attachmentId: string | null;
}

type AttachmentDb = Pick<PrismaClient, 'attachment'>;

/** Decide the attachment of one row now. Throws only when the store itself fails (the row is retried). */
export async function resolveOutboxAttachment(db: AttachmentDb, row: OutboxAttachmentRef): Promise<ResolvedOutboxAttachment> {
    if (!row.attachmentId) return { note: 'unavailable', attachment: null };
    const attachmentId = row.attachmentId;
    // The file's name is encrypted under the workspace's key: the read runs
    // in the row's workspace's audit context (`source` as every tenant
    // context sets it: 'job' is a KEK-only bypass), or the name decrypts to nothing.
    const found = await runWithAuditContext({ tenantId: row.tenantId, source: 'api' }, async () =>
        db.attachment.findFirst({
            where: { id: attachmentId, tenantId: row.tenantId, parent: 'CHECKLIST_RECORD', placement: 'GENERATED', deletedAt: null },
            select: { storedFile: { select: { fileName: true, check: true, storageKey: true, byteCount: true, provider: true } } },
        }),
    );
    const file = found?.storedFile;
    if (!file || file.check !== 'CLEAN' || !file.storageKey || isHeldKey(file.storageKey) || !file.fileName) return { note: 'unavailable', attachment: null };
    if (file.byteCount > BigInt(CHECKLIST_PDF_EMAIL_MAX_BYTES)) return { note: 'tooLarge', attachment: null };
    assertTenantKey(file.storageKey, row.tenantId);
    const storage = getStorageByName(file.provider);
    const head = await storage.head(file.storageKey);
    if (!head || BigInt(head.byteCount) !== file.byteCount) return { note: 'unavailable', attachment: null };
    return { note: 'attached', attachment: { filename: file.fileName, content: storage.readStream(file.storageKey), contentType: 'application/pdf' } };
}

/** The body with the marker's last occurrence replaced by the note (HTML-escaped where it lands in HTML). */
export function withAttachmentNote(body: string, note: ChecklistPdfNote, html: boolean): string {
    const at = body.lastIndexOf(CHECKLIST_PDF_NOTE_MARKER);
    if (at === -1) return body;
    const sentence = html ? CHECKLIST_PDF_NOTE[note].replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : CHECKLIST_PDF_NOTE[note];
    return body.slice(0, at) + sentence + body.slice(at + CHECKLIST_PDF_NOTE_MARKER.length);
}
