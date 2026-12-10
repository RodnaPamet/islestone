/**
 * The completed checklist record's email (sub-phase 4.5c;
 * docs/porting/maps/4.5.md, "Notifications and sending the PDF"; owner
 * decision 475): mailed at once when the member's preference for
 * `CHECKLIST_RECORD_COMPLETED` is IMMEDIATE (the default), with the checklist
 * record's PDF attached when `processOutbox` can attach it.
 *
 * It names the checklist, the checklist record, the project and the counts,
 * and links to the checklist record; NEVER a remark, a check's title, a
 * person's name or a file name: the content is in the PDF (decisions 130 and
 * 364 gain this one exception, the attachment).
 *
 * Whether the PDF rides with it is decided when the row is SENT, not when it
 * is queued, so the line that says so is a marker here, replaced by
 * `processOutbox` with one of `CHECKLIST_PDF_NOTE` (the last occurrence, after
 * every name the email carries).
 *
 * Written fresh for Islestone with react-email.
 */
import { Button, Text } from '@react-email/components';

import { EmailLayout, button, paragraph } from './layout';

export interface ChecklistRecordCompletedEmailProps {
    checklistName: string;
    recordName?: string;
    projectName: string;
    counts: { passed: number; failed: number; notApplicable: number; itemsOpened: number };
    /** Absolute link to the checklist record (built with `appLink`). */
    link: string;
}

export const CHECKLIST_RECORD_COMPLETED_HEADING = 'A checklist record was completed';

/**
 * The marker `processOutbox` replaces with the attachment's sentence: two
 * private-use characters around a word, which no name the email carries can
 * hold (`stripNoteMarker` takes them out of every name first).
 */
export const CHECKLIST_PDF_NOTE_MARKER = 'pdf-note';

/** The sentence `processOutbox` writes in place of the marker. */
export const CHECKLIST_PDF_NOTE = {
    attached: 'The checklist record’s PDF is attached.',
    tooLarge: 'The PDF was too large to attach. Open the checklist record to download it.',
    unavailable: 'The PDF is not available as an attachment. Open the checklist record to see it.',
} as const;

export type ChecklistPdfNote = keyof typeof CHECKLIST_PDF_NOTE;

/** A name with the marker's characters taken out, so it never carries a marker. */
export function stripNoteMarker(text: string): string {
    return text.replace(//g, '');
}

export function checklistRecordCompletedLede(p: Pick<ChecklistRecordCompletedEmailProps, 'checklistName' | 'recordName' | 'projectName' | 'counts'>): string {
    const named = p.recordName?.trim();
    const which = named ? `"${named}" (${p.checklistName}, ${p.projectName})` : `${p.checklistName} in ${p.projectName}`;
    const c = p.counts;
    const items = c.itemsOpened === 1 ? '1 work item opened' : `${c.itemsOpened} work items opened`;
    return `The checklist record ${which} was completed: ${c.passed} passed, ${c.failed} failed, ${c.notApplicable} not applicable, ${items}.`;
}

export function ChecklistRecordCompletedEmail(props: ChecklistRecordCompletedEmailProps) {
    return (
        <EmailLayout preview={CHECKLIST_RECORD_COMPLETED_HEADING} heading={CHECKLIST_RECORD_COMPLETED_HEADING}>
            <Text style={paragraph}>Hello,</Text>
            <Text style={paragraph}>{checklistRecordCompletedLede(props)}</Text>
            <Text style={paragraph}>{CHECKLIST_PDF_NOTE_MARKER}</Text>
            <Button href={props.link} style={button}>
                Open the checklist record
            </Button>
        </EmailLayout>
    );
}
