/**
 * The web half of attachments (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "The upload path", "Downloads and previews", "Search over file names", and
 * H4's "Signed URLs expire"; decisions 452, 453, 458 to 461):
 *
 *   - the local store's download token: bound to the workspace, the
 *     attachment and the person, refused after 300 seconds, malformed or
 *     forged;
 *   - which files are served: only a clean or allowed file, never a held key;
 *   - the served-file headers;
 *   - tus's creation headers parsed strictly;
 *   - the preview rule and the read path;
 *   - a file name's searchable text;
 *   - the upload client's refusal reading, upload id and retry rule.
 */
import { Readable } from 'node:stream';

import { useUploads, refusalOf, shouldRetry, uploadIdOf, uploadRouteOf } from '@/components/work-items/data/use-uploads';
import { fileReadPath, previewKindOf, PREVIEW_CONTENT_TYPES, THUMBNAIL_CONTENT_TYPES } from '@/lib/files/attachments';
import { createDownloadToken, downloadTokenRefusal } from '@/lib/files/download-token';
import { fileResponse, SERVED_FILE_CSP } from '@/lib/files/http';
import { assertServable, servableRefusal } from '@/lib/files/servable';
import { parseTusCreation } from '@/lib/files/tus';
import { fileNameSearchText } from '@/lib/search/configuration';
import { SIGNED_DOWNLOAD_URL_TTL_SECONDS } from '@/lib/storage/signed-url-policy';

const SUBJECT = { tenantId: 'tenant-a', attachmentId: 'att-1', userId: 'user-1' };
const AT = new Date('2026-12-05T10:00:00Z');
const later = (seconds: number) => new Date(AT.getTime() + seconds * 1000);

describe('the local download token', () => {
    it('is accepted for its subject within 300 seconds, and no longer', () => {
        const token = createDownloadToken(SUBJECT, AT);
        expect(SIGNED_DOWNLOAD_URL_TTL_SECONDS).toBe(300);
        expect(downloadTokenRefusal(token, SUBJECT, AT)).toBeNull();
        expect(downloadTokenRefusal(token, SUBJECT, later(300))).toBeNull();
        expect(downloadTokenRefusal(token, SUBJECT, later(301))).toBe('EXPIRED');
        // Issued in the future (a clock skewed the other way) is refused too.
        expect(downloadTokenRefusal(token, SUBJECT, later(-1))).toBe('EXPIRED');
    });

    it('is refused for another workspace, attachment or person', () => {
        const token = createDownloadToken(SUBJECT, AT);
        expect(downloadTokenRefusal(token, { ...SUBJECT, tenantId: 'tenant-b' }, AT)).toBe('MISMATCH');
        expect(downloadTokenRefusal(token, { ...SUBJECT, attachmentId: 'att-2' }, AT)).toBe('MISMATCH');
        expect(downloadTokenRefusal(token, { ...SUBJECT, userId: 'user-2' }, AT)).toBe('MISMATCH');
    });

    it('is refused when malformed or when its time is rewritten', () => {
        const token = createDownloadToken(SUBJECT, AT);
        const [issued, mac] = token.split('.') as [string, string];
        expect(downloadTokenRefusal('', SUBJECT, AT)).toBe('MALFORMED');
        expect(downloadTokenRefusal(`${issued}.${mac}.x`, SUBJECT, AT)).toBe('MALFORMED');
        expect(downloadTokenRefusal(`${issued}.${mac.slice(1)}`, SUBJECT, AT)).toBe('MALFORMED');
        expect(downloadTokenRefusal(`${Buffer.from('abc').toString('base64url')}.${mac}`, SUBJECT, AT)).toBe('MALFORMED');
        // A fresher time with the old MAC: the MAC binds the time.
        const fresher = Buffer.from(String(Math.floor(AT.getTime() / 1000) + 200)).toString('base64url');
        expect(downloadTokenRefusal(`${fresher}.${mac}`, SUBJECT, later(250))).toBe('MISMATCH');
    });
});

describe('which files are served', () => {
    const at = new Date();
    it('serves a clean file and an allowed one, never a pending, held-key or unallowed held file', () => {
        expect(servableRefusal({ check: 'CLEAN', allowedAt: null, storageKey: 'tenants/t/files/2026/12/f' })).toBeNull();
        expect(servableRefusal({ check: 'PENDING', allowedAt: null, storageKey: null })).toBe('FILE_CHECKING');
        expect(servableRefusal({ check: 'CLEAN', allowedAt: null, storageKey: null })).toBe('FILE_CHECKING');
        expect(servableRefusal({ check: 'QUARANTINED', allowedAt: null, storageKey: 'tenants/t/files/2026/12/f' })).toBe('FILE_HELD');
        expect(servableRefusal({ check: 'UNCHECKED', allowedAt: at, storageKey: 'tenants/t/files/2026/12/f' })).toBeNull();
        // Bytes under held/ are never served, whatever the row says.
        expect(servableRefusal({ check: 'CLEAN', allowedAt: at, storageKey: 'tenants/t/held/2026/12/f' })).toBe('FILE_HELD');
    });

    it('answers 409 FILE_CHECKING and 403 FILE_HELD', () => {
        const status = (file: Parameters<typeof servableRefusal>[0]) => {
            try {
                assertServable(file);
                return 'served';
            } catch (err) {
                const e = err as { status: number; details?: { reason?: string } };
                return `${e.status} ${e.details?.reason}`;
            }
        };
        expect(status({ check: 'PENDING', allowedAt: null, storageKey: null })).toBe('409 FILE_CHECKING');
        expect(status({ check: 'QUARANTINED', allowedAt: null, storageKey: 'tenants/t/held/2026/12/f' })).toBe('403 FILE_HELD');
        expect(status({ check: 'CLEAN', allowedAt: null, storageKey: 'tenants/t/files/2026/12/f' })).toBe('served');
    });
});

describe('a served file', () => {
    it('carries the type, the name inline, nosniff, the sandboxing policy, same-origin and a short private cache', async () => {
        const res = fileResponse({ body: Readable.from([Buffer.from('%PDF-')]), contentType: 'application/pdf', byteCount: 5, fileName: 'Отчет "Q3".pdf', disposition: 'inline' });
        expect(res.headers.get('content-type')).toBe('application/pdf');
        expect(res.headers.get('content-disposition')).toMatch(/^inline; filename="[^"]*"; filename\*=UTF-8''%D0%9E%D1%82%D1%87%D0%B5%D1%82%20%22Q3%22\.pdf$/);
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('content-security-policy')).toBe(SERVED_FILE_CSP);
        expect(SERVED_FILE_CSP).toBe("default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
        expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
        expect(res.headers.get('cache-control')).toBe('private, max-age=300');
        expect(res.headers.get('content-length')).toBe('5');
        expect(await res.text()).toBe('%PDF-');
    });
});

describe("tus's creation headers", () => {
    const h = (entries: Record<string, string>) => new Headers(entries);
    const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

    it('reads the length and the metadata, values base64 and keys once', () => {
        expect(parseTusCreation(h({ 'upload-length': '1234', 'upload-metadata': `filename ${b64('Отчет.pdf')},parent ${b64('WORK_ITEM')},flag` }))).toEqual({
            byteCount: BigInt(1234),
            metadata: { filename: 'Отчет.pdf', parent: 'WORK_ITEM', flag: '' },
        });
    });

    it('refuses a deferred, missing or malformed length and malformed metadata', () => {
        expect(parseTusCreation(h({ 'upload-defer-length': '1' }))).toBeNull();
        expect(parseTusCreation(h({ 'upload-length': '-1' }))).toBeNull();
        expect(parseTusCreation(h({ 'upload-length': '1e9' }))).toBeNull();
        expect(parseTusCreation(h({ 'upload-length': '1'.repeat(16) }))).toBeNull();
        expect(parseTusCreation(h({ 'upload-length': '1', 'upload-metadata': `a ${b64('x')},a ${b64('y')}` }))).toBeNull();
        expect(parseTusCreation(h({ 'upload-length': '1', 'upload-metadata': 'a b c' }))).toBeNull();
        expect(parseTusCreation(h({ 'upload-length': '1', 'upload-metadata': 'k!y eA==' }))).toBeNull();
        expect(parseTusCreation(h({ 'upload-length': '1', 'upload-metadata': 'k not*base64' }))).toBeNull();
        expect(parseTusCreation(h({ 'upload-length': '1', 'upload-metadata': `k ${'A'.repeat(4100)}` }))).toBeNull();
    });
});

describe('previews', () => {
    it('previews PNG, JPEG, GIF and WebP as images and PDF in the browser, and nothing else', () => {
        expect(PREVIEW_CONTENT_TYPES).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf']);
        for (const t of THUMBNAIL_CONTENT_TYPES) expect(previewKindOf(t)).toBe('image');
        expect(previewKindOf('application/pdf')).toBe('pdf');
        for (const t of ['image/svg+xml', 'image/heic', 'image/tiff', 'image/bmp', 'image/x-icon', 'text/html', '', null, undefined]) expect(previewKindOf(t)).toBeNull();
    });

    it('reads through the one route, the id encoded', () => {
        expect(fileReadPath('a/b', 'thumbnail')).toBe('/files/a%2Fb?as=thumbnail');
        expect(fileReadPath('cm1', 'download')).toBe('/files/cm1?as=download');
    });
});

describe("a file name's searchable text (decision 452)", () => {
    it('splits on underscores, hyphens, dots and case boundaries', () => {
        expect(fileNameSearchText('roof_plan-v2.pdf')).toBe('roof plan v2 pdf');
        expect(fileNameSearchText('Отчет_договор 12.pdf')).toBe('Отчет договор 12 pdf');
        expect(fileNameSearchText('RoofPlanPDF.docx')).toBe('Roof Plan PDF docx');
        expect(fileNameSearchText('HTTPServer.log')).toBe('HTTP Server log');
        expect(fileNameSearchText('')).toBe('');
        expect(fileNameSearchText(null)).toBe('');
    });
});

describe('the upload client', () => {
    const tusError = (status: number, body: string) => ({ originalResponse: { getStatus: () => status, getBody: () => body } });

    it('reads the server-named reason from a refusal, or the code, or nothing', () => {
        expect(refusalOf(tusError(413, JSON.stringify({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'too big', details: { reason: 'FILE_LIMIT_REACHED' } } })))).toEqual({
            status: 413,
            code: 'FILE_LIMIT_REACHED',
            message: 'too big',
        });
        expect(refusalOf(tusError(409, JSON.stringify({ error: { code: 'CONFLICT' } })))).toEqual({ status: 409, code: 'CONFLICT', message: null });
        expect(refusalOf(tusError(400, 'Upload-Length is required'))).toEqual({ status: 400, code: null, message: null });
        expect(refusalOf(new Error('network'))).toBeNull();
        expect(refusalOf(null)).toBeNull();
    });

    it("takes the upload's id from the Location it was answered", () => {
        expect(uploadIdOf('http://localhost/api/t/acme/uploads/cmupload1')).toBe('cmupload1');
        expect(uploadIdOf('/api/t/acme/uploads/cmupload1/?x=1')).toBe('cmupload1');
        expect(uploadIdOf(undefined)).toBeNull();
    });

    it('retries network failures, server errors, offset conflicts, locks and rate limits, never a refusal', () => {
        for (const s of [null, 409, 423, 429, 500, 502, 503]) expect(shouldRetry(s)).toBe(true);
        for (const s of [400, 401, 403, 404, 410, 413]) expect(shouldRetry(s)).toBe(false);
    });

    it("an item's upload goes to /uploads naming its parent; a page's to the page's own route naming a target (4.4c)", () => {
        expect(uploadRouteOf({ workItemId: 'wi-1', parent: 'COMMENT' })).toEqual({ path: '/uploads', meta: { parent: 'COMMENT', workItemId: 'wi-1' }, fields: ['filename', 'parent', 'workItemId'] });
        expect(uploadRouteOf({ pageId: 'p/1', target: 'EMBEDDED' })).toEqual({ path: '/pages/p%2F1/uploads', meta: { target: 'EMBEDDED' }, fields: ['filename', 'target'] });
    });

    it('is a hook (the client is loaded only when a file is chosen)', () => {
        expect(typeof useUploads).toBe('function');
    });
});
