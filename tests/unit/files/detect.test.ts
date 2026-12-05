/**
 * The file check's type detection and refusals (sub-phase 4.4a; owner
 * decision 454; docs/porting/maps/4.4.md, H4 "Type spoofing"). The declared
 * type and the name's extension never decide the stored type: the bytes do.
 */
import { DETECTION_HEAD_BYTES, OCTET_STREAM, TEXT_PLAIN, detectContentType, extensionOf, looksLikeText, refusedFile } from '@/lib/files/detect';

const PNG_HEAD = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
const ZIP_HEAD = Buffer.from('504b0304140000000000', 'hex');
const PE_HEAD = Buffer.concat([Buffer.from('4d5a90000300000004000000ffff0000', 'hex'), Buffer.alloc(200)]);
const PDF_HEAD = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n', 'latin1');

describe('detectContentType', () => {
    it('reads the bytes, not the name', async () => {
        expect(await detectContentType(PNG_HEAD)).toBe('image/png');
        expect(await detectContentType(PDF_HEAD)).toBe('application/pdf');
        expect(await detectContentType(ZIP_HEAD)).toBe('application/zip');
    });

    it('calls an HTML page or SVG named .png plain text or its own type, never image/png', async () => {
        const html = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>');
        const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
        expect(await detectContentType(html)).not.toBe('image/png');
        expect(await detectContentType(svg)).not.toBe('image/png');
        expect([TEXT_PLAIN, 'image/svg+xml', 'application/xml', 'text/html']).toContain(await detectContentType(svg));
    });

    it('detects a Windows executable whatever it is named', async () => {
        expect(await detectContentType(PE_HEAD)).toBe('application/x-msdownload');
    });

    it('answers text/plain for UTF-8 text and octet-stream for unknown bytes', async () => {
        expect(await detectContentType(Buffer.from('Meeting notes\nсрещa в понеделник\n'))).toBe(TEXT_PLAIN);
        expect(await detectContentType(Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x10]))).toBe(OCTET_STREAM);
        expect(await detectContentType(Buffer.alloc(0))).toBe(OCTET_STREAM);
    });

    it('reads the first 4,100 bytes the check hands it', () => {
        expect(DETECTION_HEAD_BYTES).toBe(4100);
    });
});

describe('looksLikeText', () => {
    it('refuses control bytes and invalid UTF-8', () => {
        expect(looksLikeText(Buffer.from('plain\ttext\r\n'))).toBe(true);
        expect(looksLikeText(Buffer.from([0x41, 0x00, 0x42]))).toBe(false);
        expect(looksLikeText(Buffer.from([0xc3, 0x28]))).toBe(false);
    });
});

describe('refusedFile (decision 454)', () => {
    it('refuses an executable type whatever its name says', () => {
        expect(refusedFile({ contentType: 'application/x-msdownload', fileName: 'invoice.pdf', head: PE_HEAD })).toBe('TYPE');
    });

    it('refuses an executable extension whatever its bytes say', () => {
        expect(refusedFile({ contentType: TEXT_PLAIN, fileName: 'run.BAT', head: Buffer.from('echo hi') })).toBe('EXTENSION');
        expect(refusedFile({ contentType: 'application/zip', fileName: 'tool.jar', head: ZIP_HEAD })).toBe('EXTENSION');
    });

    it('refuses a script with a shebang', () => {
        expect(refusedFile({ contentType: TEXT_PLAIN, fileName: 'notes.txt', head: Buffer.from('#!/bin/sh\nrm -rf /\n') })).toBe('SCRIPT');
    });

    it('lets an image, a document and an archive through', () => {
        expect(refusedFile({ contentType: 'image/png', fileName: 'shot.png', head: PNG_HEAD })).toBeNull();
        expect(refusedFile({ contentType: 'application/pdf', fileName: 'report.pdf', head: PDF_HEAD })).toBeNull();
        expect(refusedFile({ contentType: 'application/zip', fileName: 'photos.zip', head: ZIP_HEAD })).toBeNull();
    });

    it('takes the last extension, lower-cased', () => {
        expect(extensionOf('archive.tar.GZ')).toBe('gz');
        expect(extensionOf('no-extension')).toBe('');
        expect(extensionOf('.bashrc')).toBe('');
    });
});
