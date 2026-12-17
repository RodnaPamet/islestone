/**
 * "New comment on a watched work item" (`EmailNotificationType.WORK_ITEM_COMMENTED`,
 * sub-phase 5.4d, owner decision 714): mailed at once to a watcher who chose
 * it (off by default) when someone else comments. While comment by email is
 * open it carries the comment's text and a Reply-To of the recipient's
 * comment address for the item; a reply becomes their comment (decision 715).
 *
 * Written fresh for Islestone with react-email.
 */
import { Button, Section, Text } from '@react-email/components';

import type { SanitizedHtml } from '@/lib/security/sanitized-html';
import { CommentQuote } from './comment-quote';
import { EmailLayout, button, paragraph } from './layout';
import { workItemLabel } from './work-item-assigned';

export const COMMENTED_EMAIL_HEADING = 'New comment';

export interface WorkItemCommentedEmailProps {
    recipientName: string;
    commentedByName?: string;
    workItemTitle: string;
    workItemKey?: string | null;
    /** The comment's sanitised HTML; absent while comment by email is closed. */
    commentHtml?: SanitizedHtml;
    /** Whether the email carries a Reply-To that becomes a comment. */
    replyable: boolean;
    /** Absolute link to the item (built with `appLink`). */
    link: string;
}

const callout = { backgroundColor: '#f4f6fa', borderLeft: '4px solid #4f46e5', padding: '12px 16px', margin: '16px 0', borderRadius: '4px' };

export function commentedLede(commentedByName: string | undefined): string {
    return `${commentedByName?.trim() || 'Someone'} commented on a work item you watch:`;
}

export function WorkItemCommentedEmail(props: WorkItemCommentedEmailProps) {
    const label = workItemLabel(props);
    return (
        <EmailLayout preview={`New comment on ${label}`} heading={COMMENTED_EMAIL_HEADING}>
            <Text style={paragraph}>Hi {props.recipientName},</Text>
            <Text style={paragraph}>{commentedLede(props.commentedByName)}</Text>
            <Section style={callout}>
                <Text style={{ ...paragraph, margin: 0, fontWeight: 600 }}>{label}</Text>
            </Section>
            {props.commentHtml ? <CommentQuote commentHtml={props.commentHtml} replyable={props.replyable} /> : null}
            <Button href={props.link} style={button}>
                Open the work item
            </Button>
        </EmailLayout>
    );
}
