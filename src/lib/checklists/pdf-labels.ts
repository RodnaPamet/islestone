/**
 * The words a checklist record's PDF is drawn in (sub-phase 4.5c;
 * docs/porting/maps/4.5.md, "The PDF", "Copy"): the catalogue's
 * `checklists.pdf.*` and the result words the record's page shows
 * (`checklists.record.value.*`), read in the worker from the one catalogue
 * (`messages/en.json`). English only, as the catalogue is; the content is in
 * whatever language people wrote, which is why the font covers Cyrillic.
 *
 * Server-only (it carries the catalogue). Written fresh for Islestone.
 */
import messages from '../../../messages/en.json';
import type { ChecklistRecordPdfLabels } from '@/lib/pdf/checklist-record-document';

/** The document's language: the catalogue's. */
export const PDF_LANG = 'en';

export function checklistRecordPdfLabels(): ChecklistRecordPdfLabels {
    const pdf = messages.checklists.pdf;
    const value = messages.checklists.record.value;
    return {
        heading: pdf.heading,
        workspace: pdf.workspace,
        checklist: pdf.checklist,
        version: pdf.version,
        recordName: pdf.recordName,
        project: pdf.project,
        workItem: pdf.workItem,
        workItemGone: pdf.workItemGone,
        started: pdf.started,
        completed: pdf.completed,
        byOn: pdf.byOn,
        link: pdf.link,
        counts: { ...pdf.counts },
        results: pdf.results,
        sectionTitle: pdf.sectionTitle,
        signOff: pdf.signOff,
        signedBy: pdf.signedBy,
        resultsHash: pdf.resultsHash,
        checkTitle: pdf.checkTitle,
        remark: pdf.remark,
        recordedBy: pdf.recordedBy,
        workItemOfResult: pdf.workItemOfResult,
        openedHere: pdf.openedHere,
        evidence: pdf.evidence,
        fileLine: pdf.fileLine,
        sha256: pdf.sha256,
        fileState: { ...pdf.fileState },
        imageNotEmbedded: pdf.imageNotEmbedded,
        removedTitle: pdf.removedTitle,
        removedIntro: pdf.removedIntro,
        removedIn: pdf.removedIn,
        footerHash: pdf.footerHash,
        page: pdf.page,
        value: { PASSED: value.PASSED, FAILED: value.FAILED, NOT_APPLICABLE: value.NOT_APPLICABLE },
    };
}

/** The other catalogue words the PDF's maker uses: the title, the file name, a former member, an unnamed person. */
export function checklistRecordPdfWords() {
    const pdf = messages.checklists.pdf;
    return { documentTitle: pdf.documentTitle, fileName: pdf.fileName, formerMember: pdf.formerMember, unnamed: pdf.unnamed };
}
