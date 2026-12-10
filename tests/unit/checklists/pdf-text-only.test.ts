/**
 * A checklist record's PDF draws stored text as text and nothing else
 * (sub-phase 4.5c; docs/porting/maps/4.5.md, "H4 and 4.5": collaborative
 * content is sanitised before any export or email).
 *
 * A remark, a title and a file name carrying markup, Markdown, a script link,
 * control characters and bidirectional overrides are drawn; the PDF's text
 * layer (read by PDF.js, as a reader's viewer would) carries the characters
 * inert, the control characters are gone, and the document holds one link
 * (the record's own page) and no script.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { checklistRecordPdfLabels } from '@/lib/checklists/pdf-labels';
import { drawChecklistRecordPdf, fillLabel, pdfText, type ChecklistRecordPdfModel } from '@/lib/pdf/checklist-record-document';
import { createPdfDocument } from '@/lib/pdf/pdfKitFactory';
import { writePdfToFile } from '@/lib/pdf/write-to-file';

const HELPER = path.resolve(__dirname, '../../helpers/pdf-text.mjs');

interface Extracted {
    pages: string[];
    marked: boolean;
    roles: string[];
    info: Record<string, unknown>;
}

function extract(file: string): Extracted {
    return JSON.parse(execFileSync(process.execPath, [HELPER, file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })) as Extracted;
}

const PLANTED = 'Before <script>alert(1)</script> **bold** [link](javascript:alert(1)) <img src=x onerror=alert(2)>\u0000\u0007\u001b[31m\u202Eevil\u202C after\nsecond line';

function model(): ChecklistRecordPdfModel {
    return {
        workspaceName: 'Acme <b>Ltd</b>',
        checklistName: 'Обход на обекта',
        versionNumber: 3,
        recordName: 'Седмичен <i>обход</i>',
        projectName: 'Сграда А',
        workItem: { key: 'ISL-7', title: 'Огради <u>площадката</u>' },
        startedBy: 'Мария Иванова',
        startedAt: '1 Dec 2026, 09:00 (Europe/Sofia)',
        completedBy: 'Георги Петров',
        completedAt: '2 Dec 2026, 17:30 (Europe/Sofia)',
        counts: { checks: 2, passed: 1, failed: 1, notApplicable: 0, itemsOpened: 1 },
        link: 'https://islestone.test/t/acme/checklists/records/rec1',
        contentHash: 'c'.repeat(64),
        sections: [
            {
                title: 'Достъп',
                signOff: { signedBy: 'Георги Петров', signedAt: '2 Dec 2026, 17:00 (Europe/Sofia)', resultsHash: 'd'.repeat(64) },
                checks: [
                    { title: 'Табела <b>на входа</b>', value: 'PASSED', remark: PLANTED, recordedBy: 'Мария Иванова', recordedAt: '1 Dec 2026, 09:10 (Europe/Sofia)', workItem: null, evidence: [] },
                    {
                        title: 'Ограда',
                        value: 'FAILED',
                        remark: null,
                        recordedBy: 'Мария Иванова',
                        recordedAt: '1 Dec 2026, 09:20 (Europe/Sofia)',
                        workItem: { key: 'ISL-8', title: 'Поправи оградата', openedHere: true },
                        evidence: [{ name: 'снимка <script>.jpg', bytes: 2048, sha256: 'e'.repeat(64), state: 'CLEAN' }],
                    },
                ],
            },
        ],
        removed: [],
    };
}

describe('pdfText', () => {
    it('drops control characters and bidirectional overrides, keeps line breaks and markup characters', () => {
        expect(pdfText('a\u0000b\u0007c\u001bd\u202Ee\u202Cf\r\ng<h>')).toBe('abcdef\ng<h>');
    });

    it('caps a long string and says so', () => {
        expect(pdfText('x'.repeat(10), 4)).toBe('xxxx…');
    });

    it('fills a label without reading a value as a template', () => {
        expect(fillLabel('{name}, {when}', { name: '{when}', when: 'today' })).toBe('{when}, today');
    });
});

describe('a planted remark is drawn inert', () => {
    let dir: string;
    let file: string;
    let text: string;
    let raw: string;
    let extracted: Extracted;

    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-text-'));
        file = path.join(dir, 'record.pdf');
        const doc = createPdfDocument({ workspaceName: 'Acme', title: 'Checklist record: Обход на обекта', generatedAt: '2026-12-02T15:30:00Z', lang: 'en' });
        drawChecklistRecordPdf(doc, model(), checklistRecordPdfLabels(), new Map());
        await writePdfToFile(doc, file);
        extracted = extract(file);
        text = extracted.pages.join('\n');
        raw = fs.readFileSync(file).toString('latin1');
    }, 60_000);

    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('the markup and the Markdown read as the characters they are', () => {
        expect(text).toContain('<script>alert(1)</script>');
        expect(text).toContain('**bold**');
        expect(text).toContain('[link](javascript:alert(1))');
        expect(text).toContain('<img src=x onerror=alert(2)>');
        expect(text).toContain('Табела <b>на входа</b>');
        expect(text).toContain('снимка <script>.jpg');
    });

    it('control characters and bidirectional overrides are gone, line breaks kept', () => {
        expect(text).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E]/);
        expect(text).toContain('evil after');
        expect(text).toMatch(/after\s*\n\s*second line/);
    });

    it('Cyrillic is drawn in the embedded font, never a standard font', () => {
        expect(text).toContain('Обход на обекта');
        expect(text).toContain('Мария Иванова');
        expect(raw).not.toMatch(/\/BaseFont\s*\/(Helvetica|Times|Courier)/);
        expect(raw).toMatch(/\/FontFile2/);
    });

    it('one link leaves the document, to the record, and nothing runs', () => {
        const uris = [...raw.matchAll(/\/URI\s*\(([^)]*)\)/g)].map((m) => m[1]);
        expect(uris).toEqual(['https://islestone.test/t/acme/checklists/records/rec1']);
        expect(raw).not.toMatch(/\/JavaScript|\/JS\s|\/Launch|\/OpenAction/);
    });

    it('the PDF is tagged in its language, with headings, a table and a link in its structure', () => {
        expect(extracted.marked).toBe(true);
        expect(raw).toMatch(/\/Lang\s*\(en\)/);
        for (const role of ['Document', 'H1', 'H2', 'H3', 'P', 'Table', 'TH', 'TD', 'Link']) expect(extracted.roles).toContain(role);
    });

    it('every page carries its number and the content hash', () => {
        const pages = extracted.pages.length;
        extracted.pages.forEach((page, i) => {
            expect(page).toContain(`Page ${i + 1} of ${pages}`);
            expect(page).toContain(`Content hash ${'c'.repeat(64)}`);
        });
    });
});
