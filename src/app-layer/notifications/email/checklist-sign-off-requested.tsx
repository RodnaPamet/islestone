/**
 * The sign-off email (sub-phase 4.5b; docs/porting/maps/4.5.md,
 * "Notifications"; owner decision 478): mailed at once when the signer's
 * preference for `CHECKLIST_SIGN_OFF_REQUESTED` is IMMEDIATE (the default)
 * and their section of a record is ready to sign.
 *
 * It names the checklist, the record's own name, the project and the
 * section, NEVER a remark, a check's guidance or a file name.
 *
 * Written fresh for Islestone with react-email.
 */
import { Button, Text } from '@react-email/components';

import { EmailLayout, button, paragraph } from './layout';

export interface ChecklistSignOffRequestedEmailProps {
    recipientName: string;
    checklistName: string;
    recordName?: string;
    projectName: string;
    sectionName: string;
    /** Absolute link to the record (built with `appLink`). */
    link: string;
}

export const CHECKLIST_SIGN_OFF_HEADING = 'A section is ready for your sign-off';

export function checklistSignOffLede(p: Pick<ChecklistSignOffRequestedEmailProps, 'checklistName' | 'recordName' | 'projectName' | 'sectionName'>): string {
    const named = p.recordName?.trim();
    const which = named ? `"${named}" (${p.checklistName}, ${p.projectName})` : `${p.checklistName} in ${p.projectName}`;
    return `The section "${p.sectionName}" of the checklist record ${which} is ready for your sign-off.`;
}

export function ChecklistSignOffRequestedEmail(props: ChecklistSignOffRequestedEmailProps) {
    return (
        <EmailLayout preview={`${CHECKLIST_SIGN_OFF_HEADING}: ${props.sectionName}`} heading={CHECKLIST_SIGN_OFF_HEADING}>
            <Text style={paragraph}>Hi {props.recipientName},</Text>
            <Text style={paragraph}>{checklistSignOffLede(props)}</Text>
            <Button href={props.link} style={button}>
                Open the record
            </Button>
        </EmailLayout>
    );
}
