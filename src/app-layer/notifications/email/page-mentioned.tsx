/**
 * "You were mentioned on a page" (`EmailNotificationType.PAGE_MENTIONED`,
 * sub-phase 4.1c): mailed at once to a person newly mentioned in a page's
 * body, when their preference for page mentions is IMMEDIATE (owner decisions
 * 130 and 364; the default). It names who mentioned them and the page, and
 * links to it; it never carries the page's text (decision 130).
 *
 * Written fresh for Islestone with react-email.
 */
import { Button, Section, Text } from '@react-email/components';

import { EmailLayout, button, paragraph } from './layout';

export interface PageMentionedEmailProps {
    recipientName: string;
    /** Who mentioned them; absent when the name is not known. */
    mentionedByName?: string;
    pageTitle: string;
    /** Absolute link to the page (built with `appLink`). */
    link: string;
}

const callout = {
    backgroundColor: '#f4f6fa',
    borderLeft: '4px solid #4f46e5',
    padding: '12px 16px',
    margin: '16px 0',
    borderRadius: '4px',
};

export function pageMentionedLede(mentionedByName: string | undefined): string {
    const who = mentionedByName?.trim() || 'Someone';
    return `${who} mentioned you on a page:`;
}

export function PageMentionedEmail(props: PageMentionedEmailProps) {
    return (
        <EmailLayout preview={`Mentioned on "${props.pageTitle}"`} heading="You were mentioned">
            <Text style={paragraph}>Hi {props.recipientName},</Text>
            <Text style={paragraph}>{pageMentionedLede(props.mentionedByName)}</Text>
            <Section style={callout}>
                <Text style={{ ...paragraph, margin: 0, fontWeight: 600 }}>{props.pageTitle}</Text>
            </Section>
            <Button href={props.link} style={button}>
                Open the page
            </Button>
        </EmailLayout>
    );
}
