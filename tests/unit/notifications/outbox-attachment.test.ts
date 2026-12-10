/**
 * The outbox's attachment, decided when the email is sent (sub-phase 4.5c;
 * decision 475; `src/app-layer/notifications/outbox-attachment.ts`): a
 * record's PDF is attached only while its check is CLEAN (an allowed file
 * never), its bytes are in the store as recorded, and it is at most
 * `CHECKLIST_PDF_EMAIL_MAX_BYTES`; otherwise the email says why it links
 * instead. The marker in the body is replaced once, escaped for HTML.
 */
import { Readable } from 'node:stream';

import { CHECKLIST_PDF_EMAIL_MAX_BYTES, resolveOutboxAttachment, withAttachmentNote } from '@/app-layer/notifications/outbox-attachment';
import { CHECKLIST_PDF_NOTE, CHECKLIST_PDF_NOTE_MARKER } from '@/app-layer/notifications/email/checklist-record-completed';
import { resetStorageProviders, setStorageForTests, storedFileKey } from '@/lib/storage';
import type { FileStorage } from '@/lib/storage/types';

const TENANT = 'tenant-a';
const at = new Date('2026-12-10T10:00:00Z');
const FILES_KEY = storedFileKey({ tenantId: TENANT, storedFileId: 'sf-1', createdAt: at }, 'files');
const HELD_KEY = storedFileKey({ tenantId: TENANT, storedFileId: 'sf-1', createdAt: at }, 'held');

function store(byteCount: number | null): FileStorage {
    return {
        name: 'local',
        write: jest.fn(),
        readStream: jest.fn(() => Readable.from([Buffer.from('%PDF-1.7')])),
        createSignedDownloadUrl: jest.fn(),
        head: jest.fn(async () => (byteCount === null ? null : { byteCount })),
        delete: jest.fn(),
        copy: jest.fn(),
    } as unknown as FileStorage;
}

function db(file: Record<string, unknown> | null) {
    const findFirst = jest.fn(async () => (file ? { storedFile: { fileName: 'Night closing – Friday close.pdf', provider: 'LOCAL', ...file } } : null));
    return { db: { attachment: { findFirst } } as never, findFirst };
}

const CLEAN = { check: 'CLEAN', storageKey: FILES_KEY, byteCount: BigInt(1000) };

afterEach(() => resetStorageProviders());

describe('resolveOutboxAttachment', () => {
    it('attaches a CLEAN PDF of the record, streamed, named, read only as a record PDF of the row\'s workspace', async () => {
        const s = store(1000);
        setStorageForTests('local', s);
        const { db: d, findFirst } = db(CLEAN);
        const r = await resolveOutboxAttachment(d, { tenantId: TENANT, attachmentId: 'att-1' });
        expect(r.note).toBe('attached');
        expect(r.attachment).toMatchObject({ filename: 'Night closing – Friday close.pdf', contentType: 'application/pdf' });
        expect(r.attachment!.content).toBeInstanceOf(Readable);
        expect(findFirst).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: 'att-1', tenantId: TENANT, parent: 'CHECKLIST_RECORD', placement: 'GENERATED', deletedAt: null } }),
        );
    });

    it('links instead of a PDF above the bound', async () => {
        setStorageForTests('local', store(CHECKLIST_PDF_EMAIL_MAX_BYTES + 1));
        const { db: d } = db({ ...CLEAN, byteCount: BigInt(CHECKLIST_PDF_EMAIL_MAX_BYTES + 1) });
        expect(await resolveOutboxAttachment(d, { tenantId: TENANT, attachmentId: 'att-1' })).toEqual({ note: 'tooLarge', attachment: null });
        const { db: atBound } = db({ ...CLEAN, byteCount: BigInt(CHECKLIST_PDF_EMAIL_MAX_BYTES) });
        setStorageForTests('local', store(CHECKLIST_PDF_EMAIL_MAX_BYTES));
        expect((await resolveOutboxAttachment(atBound, { tenantId: TENANT, attachmentId: 'att-1' })).note).toBe('attached');
    });

    it.each([
        ['no attachment named', null, CLEAN],
        ['the attachment gone', 'att-1', null],
        ['a file still being checked', 'att-1', { ...CLEAN, check: 'PENDING' }],
        ['a file the check could not finish', 'att-1', { ...CLEAN, check: 'UNCHECKED' }],
        ['a quarantined file an Owner allowed', 'att-1', { ...CLEAN, check: 'QUARANTINED' }],
        ['a held object', 'att-1', { ...CLEAN, storageKey: HELD_KEY }],
        ['a name that does not decrypt', 'att-1', { ...CLEAN, fileName: null }],
    ])('says the PDF is not available: %s', async (_case, attachmentId, file) => {
        const s = store(1000);
        setStorageForTests('local', s);
        const { db: d } = db(file);
        expect(await resolveOutboxAttachment(d, { tenantId: TENANT, attachmentId })).toEqual({ note: 'unavailable', attachment: null });
        expect(s.readStream).not.toHaveBeenCalled();
    });

    it('says not available when the store does not hold the bytes recorded', async () => {
        setStorageForTests('local', store(999));
        expect((await resolveOutboxAttachment(db(CLEAN).db, { tenantId: TENANT, attachmentId: 'att-1' })).note).toBe('unavailable');
        setStorageForTests('local', store(null));
        expect((await resolveOutboxAttachment(db(CLEAN).db, { tenantId: TENANT, attachmentId: 'att-1' })).note).toBe('unavailable');
    });

    it("refuses another workspace's object key", async () => {
        setStorageForTests('local', store(1000));
        const foreign = storedFileKey({ tenantId: 'tenant-b', storedFileId: 'sf-2', createdAt: at }, 'files');
        await expect(resolveOutboxAttachment(db({ ...CLEAN, storageKey: foreign }).db, { tenantId: TENANT, attachmentId: 'att-1' })).rejects.toMatchObject({ code: 'TENANT_ISOLATION_VIOLATION' });
    });
});

describe('withAttachmentNote', () => {
    it("replaces the marker's last occurrence with the note, and nothing else", () => {
        const body = `A checklist record named ${CHECKLIST_PDF_NOTE_MARKER} was completed.\n\n${CHECKLIST_PDF_NOTE_MARKER}\n`;
        expect(withAttachmentNote(body, 'tooLarge', false)).toBe(`A checklist record named ${CHECKLIST_PDF_NOTE_MARKER} was completed.\n\n${CHECKLIST_PDF_NOTE.tooLarge}\n`);
        expect(withAttachmentNote('no marker', 'attached', false)).toBe('no marker');
    });

    it('escapes the note where it lands in HTML', () => {
        const html = `<p>${CHECKLIST_PDF_NOTE_MARKER}</p>`;
        const out = withAttachmentNote(html, 'attached', true);
        expect(out).toBe(`<p>${CHECKLIST_PDF_NOTE.attached.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`);
        expect(out).not.toContain(CHECKLIST_PDF_NOTE_MARKER);
    });
});
