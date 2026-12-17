/**
 * The comment's text inside a comment email (sub-phase 5.4d; owner decision
 * 714, amending decision 130 for the `WORK_ITEM_COMMENTED` and
 * `WORK_ITEM_MENTIONED` emails): the HTML the static renderer drew and
 * `sanitizeRichTextHtml` passed (`commentEmailText`), quoted, and the line
 * that says a reply becomes a comment when the email carries a Reply-To.
 *
 * Written fresh for Islestone with react-email.
 */
import { Section, Text } from '@react-email/components';

import type { SanitizedHtml } from '@/lib/security/sanitized-html';
import { paragraph } from './layout';

export const REPLY_TO_COMMENT_LINE = 'Reply to this email to comment. Write your reply above the quoted email.';

const quote = {
    borderLeft: '4px solid #d0d4e4',
    padding: '4px 16px',
    margin: '16px 0',
    color: '#333333',
    fontSize: '14px',
    lineHeight: '1.5',
};

export function CommentQuote(props: { commentHtml: SanitizedHtml; replyable: boolean }) {
    return (
        <>
            <Section style={quote}>
                <div dangerouslySetInnerHTML={{ __html: props.commentHtml }} />
            </Section>
            {props.replyable ? <Text style={{ ...paragraph, color: '#666666' }}>{REPLY_TO_COMMENT_LINE}</Text> : null}
        </>
    );
}
