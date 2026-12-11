/**
 * "Automation notice" (`EmailNotificationType.AUTOMATION_NOTICE`, sub-phase
 * 5.1a, owner decision 624): an automation rule's Notify action, mailed when
 * the person's preference for automation notices is IMMEDIATE (or listed in
 * the digest when DAILY). It names the rule and carries the rule's own words
 * (plain text, at most 280 characters, the item's key and title placed by
 * the rule's placeholders), and links to the item; it never carries an item's
 * description or a comment's text (decision 130).
 *
 * Written fresh for Islestone with react-email.
 */
import { Button, Section, Text } from '@react-email/components';

import { EmailLayout, button, paragraph } from './layout';

export interface AutomationNoticeEmailProps {
    recipientName: string;
    ruleName: string;
    /** The rule's words, rendered (plain text). */
    words: string;
    /** Absolute link to the item or the page (built with `appLink`); absent when the event names none. */
    link?: string;
}

const callout = {
    backgroundColor: '#f4f6fa',
    borderLeft: '4px solid #4f46e5',
    padding: '12px 16px',
    margin: '16px 0',
    borderRadius: '4px',
};

export function automationNoticeLede(ruleName: string): string {
    return `The automation rule "${ruleName}" sent you this notice:`;
}

export function AutomationNoticeEmail(props: AutomationNoticeEmailProps) {
    return (
        <EmailLayout preview={`Automation: ${props.ruleName}`} heading="Automation notice">
            <Text style={paragraph}>Hi {props.recipientName},</Text>
            <Text style={paragraph}>{automationNoticeLede(props.ruleName)}</Text>
            <Section style={callout}>
                <Text style={{ ...paragraph, margin: 0 }}>{props.words}</Text>
            </Section>
            {props.link ? (
                <Button href={props.link} style={button}>
                    Open it
                </Button>
            ) : null}
        </EmailLayout>
    );
}
