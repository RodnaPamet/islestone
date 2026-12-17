/**
 * Email template builders, one per `EmailNotificationType`.
 *
 * Each returns `{ subject, bodyText, bodyHtml }` (`EmailTemplateResult`, the
 * contract the outbox stores), rendered from a react-email component in
 * `./email/`. Rendering is ASYNC, so every builder returns a promise and every
 * caller awaits it before writing the outbox row.
 *
 * Every link into the app goes through `appLink`, which makes it absolute
 * against the deployment's public origin (inflect-compliance #4130): a relative
 * href does not open from a mail client.
 *
 * Written for Islestone with react-email in place of inflect-compliance's
 * hand-built HTML templates (`templates.ts`, `digest-templates.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e; pattern only). React escapes every
 * interpolated value, so there is no `escapeHtml`.
 */
import { render } from '@react-email/components';
import { createElement } from 'react';

import { appLink } from './app-link';
import {
    DIGEST_DUE_LABEL,
    DIGEST_DUE_ORDER,
    digestSubject,
    dueLineText,
    NotificationDigestEmail,
    type DigestDueLine,
    type DigestNotificationLine,
    type NotificationDigestEmailProps,
} from './email/notification-digest';
import {
    INTAKE_REQUESTER_HEADING,
    IntakeRequesterEmail,
    intakeRequesterLines,
    type IntakeRequesterEmailKind,
} from './email/intake-requester';
import { PRODUCT_NAME } from './email/layout';
import { WorkItemAssignedEmail, workItemLabel } from './email/work-item-assigned';
import { WorkItemWaitingOnEmail, waitingOnLede } from './email/work-item-waiting-on';
import { CHECKLIST_SIGN_OFF_HEADING, ChecklistSignOffRequestedEmail, checklistSignOffLede } from './email/checklist-sign-off-requested';
import {
    CHECKLIST_PDF_NOTE_MARKER,
    CHECKLIST_RECORD_COMPLETED_HEADING,
    ChecklistRecordCompletedEmail,
    checklistRecordCompletedLede,
    stripNoteMarker,
} from './email/checklist-record-completed';
import { TimesheetReturnedEmail, timesheetReturnedHeading, timesheetReturnedLede } from './email/timesheet-returned';
import { WorkItemMentionedEmail, mentionedLede } from './email/work-item-mentioned';
import { WorkItemCommentedEmail, commentedLede } from './email/work-item-commented';
import { REPLY_TO_COMMENT_LINE } from './email/comment-quote';
import type { CommentEmailText } from '@/lib/comment-email/comment-text';
import { PageMentionedEmail, pageMentionedLede } from './email/page-mentioned';
import { AutomationNoticeEmail, automationNoticeLede } from './email/automation-notice';
import { REVIEW_EMAIL_HEADING, WorkItemReviewEmail, reviewEmailLede, type WorkItemReviewEmailKind } from './email/work-item-review';

export type { DigestDueGroup } from './email/notification-digest';

export interface EmailTemplateResult {
    subject: string;
    bodyText: string;
    bodyHtml: string;
}

// ─── Work item assigned ───

/** One work item in an assignment mail. */
export interface AssignedWorkItemLine {
    workItemTitle: string;
    workItemKey?: string | null;
    /** The item's type row's name, rendered as given ("assigned you a Bug"). */
    workItemTypeName?: string | null;
}

/** One item assigned (the single mail). */
export interface WorkItemAssignedSinglePayload extends AssignedWorkItemLine {
    assigneeName: string;
    assignerName?: string;
    /**
     * The item's path in the app (`/t/<slug>/…`). Sub-phase 2.3 owns the
     * route; the caller builds it with `workItemPath`.
     */
    linkPath: string;
}

/**
 * Several items handed over by one bulk assign (the digest): one mail for
 * everything the action newly gave the assignee (inflect-compliance #4278).
 */
export interface WorkItemAssignedDigestPayload {
    items: AssignedWorkItemLine[];
    assigneeName: string;
    assignerName?: string;
    /** The workspace's My Work page, `/t/<slug>/my-work`. */
    linkPath: string;
}

export type WorkItemAssignedPayload = WorkItemAssignedSinglePayload | WorkItemAssignedDigestPayload;

function lineText(line: AssignedWorkItemLine): string {
    const label = workItemLabel(line);
    return line.workItemTypeName ? `${label} (${line.workItemTypeName})` : label;
}

export async function buildWorkItemAssignedEmail(payload: WorkItemAssignedPayload): Promise<EmailTemplateResult> {
    const link = appLink(payload.linkPath);
    if ('items' in payload) {
        const element = createElement(WorkItemAssignedEmail, { ...payload, link });
        const lines = payload.items.map((i) => `  ${lineText(i)}`);
        return {
            subject: `${payload.items.length} work items assigned to you`,
            bodyText: [
                `Hi ${payload.assigneeName},`,
                '',
                payload.assignerName
                    ? `${payload.assignerName} assigned you ${payload.items.length} work items:`
                    : `You were assigned ${payload.items.length} work items:`,
                '',
                ...lines,
                '',
                `Open My Work: ${link}`,
                '',
                `— ${PRODUCT_NAME}`,
            ].join('\n'),
            bodyHtml: await render(element),
        };
    }
    const label = workItemLabel(payload);
    const element = createElement(WorkItemAssignedEmail, { ...payload, link });
    const what = payload.workItemTypeName ? `a ${payload.workItemTypeName}` : 'a work item';
    return {
        subject: `Assigned to you: ${label}`,
        bodyText: [
            `Hi ${payload.assigneeName},`,
            '',
            payload.assignerName ? `${payload.assignerName} assigned you ${what}:` : `You were assigned ${what}:`,
            '',
            `  ${label}`,
            '',
            `Open the work item: ${link}`,
            '',
            `— ${PRODUCT_NAME}`,
        ].join('\n'),
        bodyHtml: await render(element),
    };
}

// ─── Waiting on you (2.7c) ───

export interface WorkItemWaitingOnPayload {
    recipientName: string;
    setterName?: string;
    workItemTitle: string;
    workItemKey?: string | null;
    /** The item's path in the app (`/t/<slug>/…`, `tenantWorkItemPath`). */
    linkPath: string;
}

export async function buildWorkItemWaitingOnEmail(payload: WorkItemWaitingOnPayload): Promise<EmailTemplateResult> {
    const link = appLink(payload.linkPath);
    const label = workItemLabel(payload);
    return {
        subject: `Waiting on you: ${label}`,
        bodyText: [
            `Hi ${payload.recipientName},`,
            '',
            waitingOnLede(payload.setterName),
            '',
            `  ${label}`,
            '',
            `Open the work item: ${link}`,
            '',
            `— ${PRODUCT_NAME}`,
        ].join('\n'),
        bodyHtml: await render(createElement(WorkItemWaitingOnEmail, { ...payload, link })),
    };
}

// ─── Mentions (2.7d) ───

export interface WorkItemMentionedPayload {
    recipientName: string;
    mentionedByName?: string;
    where: 'comment' | 'description';
    workItemTitle: string;
    workItemKey?: string | null;
    /** The item's path in the app (`/t/<slug>/…`, `tenantWorkItemPath`). */
    linkPath: string;
    /**
     * A comment mention's text (5.4d, owner decision 714): set only for a
     * comment, and only while comment by email is open.
     */
    comment?: CommentEmailText;
    /** Whether the outbox row carries the recipient's comment address as Reply-To (5.4d). */
    replyable?: boolean;
}

/** The comment's text in an email's text part, and the reply line when it has a Reply-To (5.4d). */
function commentTextLines(comment: CommentEmailText | undefined, replyable: boolean | undefined): string[] {
    if (!comment) return [];
    const quoted = comment.text.split('\n').map((line) => (line.length > 0 ? `  ${line}` : ''));
    return ['', ...quoted, '', ...(replyable ? [REPLY_TO_COMMENT_LINE] : [])];
}

/**
 * Who mentioned them, on which item, and a link; a description's text never
 * (decision 130); a comment's text while comment by email is open (5.4d,
 * decision 714).
 */
export async function buildWorkItemMentionedEmail(payload: WorkItemMentionedPayload): Promise<EmailTemplateResult> {
    const link = appLink(payload.linkPath);
    const label = workItemLabel(payload);
    const { comment, replyable, ...rest } = payload;
    return {
        subject: `Mentioned on ${label}`,
        bodyText: [
            `Hi ${payload.recipientName},`,
            '',
            mentionedLede(payload.mentionedByName, payload.where),
            '',
            `  ${label}`,
            ...commentTextLines(comment, replyable),
            '',
            `Open the work item: ${link}`,
            '',
            `— ${PRODUCT_NAME}`,
        ].join('\n'),
        bodyHtml: await render(createElement(WorkItemMentionedEmail, { ...rest, ...(comment ? { commentHtml: comment.html } : {}), replyable: replyable === true, link })),
    };
}

// ─── Comments on items you watch (5.4d) ───

export interface WorkItemCommentedPayload {
    recipientName: string;
    commentedByName?: string;
    workItemTitle: string;
    workItemKey?: string | null;
    /** The item's path in the app (`/t/<slug>/…`, `tenantWorkItemPath`). */
    linkPath: string;
    /** The comment's text (decision 714), while comment by email is open. */
    comment?: CommentEmailText;
    /** Whether the outbox row carries the recipient's comment address as Reply-To. */
    replyable?: boolean;
}

/** Who commented on which item you watch, the comment's text and the reply line (decision 714). */
export async function buildWorkItemCommentedEmail(payload: WorkItemCommentedPayload): Promise<EmailTemplateResult> {
    const link = appLink(payload.linkPath);
    const label = workItemLabel(payload);
    const { comment, replyable, ...rest } = payload;
    return {
        subject: `New comment on ${label}`,
        bodyText: [
            `Hi ${payload.recipientName},`,
            '',
            commentedLede(payload.commentedByName),
            '',
            `  ${label}`,
            ...commentTextLines(comment, replyable),
            '',
            `Open the work item: ${link}`,
            '',
            `— ${PRODUCT_NAME}`,
        ].join('\n'),
        bodyHtml: await render(createElement(WorkItemCommentedEmail, { ...rest, ...(comment ? { commentHtml: comment.html } : {}), replyable: replyable === true, link })),
    };
}

// ─── Page mentions (4.1c) ───

export interface PageMentionedPayload {
    recipientName: string;
    mentionedByName?: string;
    pageTitle: string;
    /** The page's path in the app (`/t/<slug>/pages/<id>`, `tenantPagePath`). */
    linkPath: string;
}

/** Who mentioned them, on which page, and a link; never the text (decisions 130 and 364). */
export async function buildPageMentionedEmail(payload: PageMentionedPayload): Promise<EmailTemplateResult> {
    const link = appLink(payload.linkPath);
    return {
        subject: `Mentioned on "${payload.pageTitle}"`,
        bodyText: [
            `Hi ${payload.recipientName},`,
            '',
            pageMentionedLede(payload.mentionedByName),
            '',
            `  ${payload.pageTitle}`,
            '',
            `Open the page: ${link}`,
            '',
            `— ${PRODUCT_NAME}`,
        ].join('\n'),
        bodyHtml: await render(createElement(PageMentionedEmail, { ...payload, link })),
    };
}

// ─── Automation notices (5.1a) ───

export interface AutomationNoticePayload {
    recipientName: string;
    ruleName: string;
    /** The rule's words, rendered and sanitised (at most 280 characters; decision 624). */
    words: string;
    /** The item's or page's path in the app, when the event names one. */
    linkPath?: string;
}

/** The rule, its words and a link; never an item's description or a comment's text (decisions 130 and 624). */
export async function buildAutomationNoticeEmail(payload: AutomationNoticePayload): Promise<EmailTemplateResult> {
    const link = payload.linkPath ? appLink(payload.linkPath) : undefined;
    return {
        subject: `Automation: ${payload.ruleName}`,
        bodyText: [
            `Hi ${payload.recipientName},`,
            '',
            automationNoticeLede(payload.ruleName),
            '',
            `  ${payload.words}`,
            '',
            ...(link ? [`Open it: ${link}`, ''] : []),
            `— ${PRODUCT_NAME}`,
        ].join('\n'),
        bodyHtml: await render(createElement(AutomationNoticeEmail, { ...payload, link })),
    };
}

// ─── Reviews (2.8a) ───

export interface WorkItemReviewPayload {
    recipientName: string;
    actorName?: string;
    stepName: string;
    workItemTitle: string;
    workItemKey?: string | null;
    /** The item's path in the app (`/t/<slug>/…`, `tenantWorkItemPath`). */
    linkPath: string;
}

/** Review requested, or a work item returned: who, which item, which step; never the response text (decision 157). */
export async function buildWorkItemReviewEmail(kind: WorkItemReviewEmailKind, payload: WorkItemReviewPayload): Promise<EmailTemplateResult> {
    const link = appLink(payload.linkPath);
    const label = workItemLabel(payload);
    return {
        subject: `${REVIEW_EMAIL_HEADING[kind]}: ${label}`,
        bodyText: [
            `Hi ${payload.recipientName},`,
            '',
            reviewEmailLede(kind, payload.actorName, payload.stepName),
            '',
            `  ${label}`,
            '',
            `Open the work item: ${link}`,
            '',
            `— ${PRODUCT_NAME}`,
        ].join('\n'),
        bodyHtml: await render(createElement(WorkItemReviewEmail, { ...payload, kind, link })),
    };
}

// ─── Timesheets (3.4c) ───

export interface TimesheetReturnedPayload {
    recipientName: string;
    actorName?: string;
    /** "23 November 2026". */
    weekLabel: string;
    reopened: boolean;
    /** The person's week in the app (`/t/<slug>/time?week=…`). */
    linkPath: string;
}

/** A returned or reopened week: the week and who; never the explanation (decision 276). */
export async function buildTimesheetReturnedEmail(payload: TimesheetReturnedPayload): Promise<EmailTemplateResult> {
    const link = appLink(payload.linkPath);
    return {
        subject: `${timesheetReturnedHeading(payload.reopened)}: the week of ${payload.weekLabel}`,
        bodyText: [`Hi ${payload.recipientName},`, '', timesheetReturnedLede(payload), '', `Open your week: ${link}`, '', `— ${PRODUCT_NAME}`].join('\n'),
        bodyHtml: await render(createElement(TimesheetReturnedEmail, { ...payload, link })),
    };
}

// ─── Checklists (4.5b) ───

export interface ChecklistSignOffRequestedPayload {
    recipientName: string;
    checklistName: string;
    recordName?: string;
    projectName: string;
    sectionName: string;
    /** The record in the app (`/t/<slug>/checklists/records/<id>`). */
    linkPath: string;
}

/** A section ready to sign: which record and section; never a remark (decision 478). */
export async function buildChecklistSignOffRequestedEmail(payload: ChecklistSignOffRequestedPayload): Promise<EmailTemplateResult> {
    const link = appLink(payload.linkPath);
    return {
        subject: `${CHECKLIST_SIGN_OFF_HEADING}: ${payload.sectionName}`,
        bodyText: [`Hi ${payload.recipientName},`, '', checklistSignOffLede(payload), '', `Open the checklist record: ${link}`, '', `— ${PRODUCT_NAME}`].join('\n'),
        bodyHtml: await render(createElement(ChecklistSignOffRequestedEmail, { ...payload, link })),
    };
}

export interface ChecklistRecordCompletedPayload {
    checklistName: string;
    recordName?: string;
    projectName: string;
    counts: { passed: number; failed: number; notApplicable: number; itemsOpened: number };
    /** The checklist record in the app (`/t/<slug>/checklists/records/<id>`). */
    linkPath: string;
}

/**
 * A completed checklist record (decision 475): which record, its project and
 * its counts; never a remark, a check's title, a person's name or a file
 * name. The attachment's line is a marker `processOutbox` replaces when it
 * sends (`CHECKLIST_PDF_NOTE`).
 */
export async function buildChecklistRecordCompletedEmail(payload: ChecklistRecordCompletedPayload): Promise<EmailTemplateResult> {
    const link = appLink(payload.linkPath);
    const clean = {
        ...payload,
        checklistName: stripNoteMarker(payload.checklistName),
        recordName: payload.recordName === undefined ? undefined : stripNoteMarker(payload.recordName),
        projectName: stripNoteMarker(payload.projectName),
    };
    return {
        subject: `${CHECKLIST_RECORD_COMPLETED_HEADING}: ${clean.checklistName}`,
        bodyText: ['Hello,', '', checklistRecordCompletedLede(clean), '', CHECKLIST_PDF_NOTE_MARKER, '', `Open the checklist record: ${link}`, '', `— ${PRODUCT_NAME}`].join('\n'),
        bodyHtml: await render(createElement(ChecklistRecordCompletedEmail, { ...clean, link })),
    };
}

// ─── The daily digest (2.7c) ───

/** A due item as the digest job hands it over; paths are made absolute here. */
export interface NotificationDigestDueItem extends Omit<DigestDueLine, 'link'> {
    linkPath: string;
}

/** A notification as the digest job hands it over (the bell row's stored copy). */
export interface NotificationDigestEntry extends Omit<DigestNotificationLine, 'link'> {
    linkPath: string | null;
}

export interface NotificationDigestPayload {
    recipientName: string;
    tenantSlug: string;
    due: NotificationDigestDueItem[];
    moreDue: number;
    notifications: NotificationDigestEntry[];
    moreNotifications: number;
}

export async function buildNotificationDigestEmail(payload: NotificationDigestPayload): Promise<EmailTemplateResult> {
    const slug = encodeURIComponent(payload.tenantSlug);
    const props: NotificationDigestEmailProps = {
        recipientName: payload.recipientName,
        due: payload.due.map(({ linkPath, ...l }) => ({ ...l, link: appLink(linkPath) })),
        moreDue: payload.moreDue,
        notifications: payload.notifications.map(({ linkPath, ...n }) => ({ ...n, link: linkPath ? appLink(linkPath) : null })),
        moreNotifications: payload.moreNotifications,
        inboxLink: appLink(`/t/${slug}/inbox`),
        preferencesLink: appLink(`/t/${slug}/inbox/preferences`),
    };
    const dueTotal = props.due.length + props.moreDue;
    const notificationTotal = props.notifications.length + props.moreNotifications;
    const dueText = dueTotal === 0
        ? []
        : [
              'Work items due',
              '',
              ...DIGEST_DUE_ORDER.flatMap((group) => {
                  const lines = props.due.filter((l) => l.group === group);
                  if (lines.length === 0) return [];
                  return [`${DIGEST_DUE_LABEL[group]} (${lines.length})`, ...lines.map((l) => `  ${dueLineText(l)}: ${l.link}`), ''];
              }),
              ...(props.moreDue > 0 ? [`And ${props.moreDue} more.`, ''] : []),
          ];
    const notificationText = notificationTotal === 0
        ? []
        : [
              'Notifications',
              '',
              ...props.notifications.map((n) => `  ${n.title} — ${n.body}${n.link ? `: ${n.link}` : ''}`),
              ...(props.moreNotifications > 0 ? [`And ${props.moreNotifications} more in your Inbox.`] : []),
              '',
          ];
    return {
        subject: digestSubject(dueTotal, notificationTotal),
        bodyText: [
            `Hi ${payload.recipientName},`,
            '',
            ...dueText,
            ...notificationText,
            `Open your Inbox: ${props.inboxLink}`,
            `Change your preferences: ${props.preferencesLink}`,
            '',
            `— ${PRODUCT_NAME}`,
        ].join('\n'),
        bodyHtml: await render(createElement(NotificationDigestEmail, props)),
    };
}

// ─── A public form's requester (2.6b) ───

/** What every requester email names: the form and the short reference, never the request's own text. */
export interface IntakeRequesterPayload {
    /** `null` for a request that arrived by email (2.6c). */
    formName: string | null;
    reference: string;
}
export interface IntakeConfirmAddressPayload extends IntakeRequesterPayload {
    /** The confirmation page, absolute (`publicIntakeLink`). */
    confirmUrl: string;
}
export interface IntakeDeclinedPayload extends IntakeRequesterPayload {
    reasonLabel: string;
    explanation: string | null;
}

/** One line, for a subject: no CR, LF or other control character can reach a header. */
function oneLine(s: string): string {
    return s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

const INTAKE_SUBJECT: Record<IntakeRequesterEmailKind, (p: IntakeRequesterPayload) => string> = {
    CONFIRM: (p) => `Confirm your email address for ${oneLine(p.formName ?? 'a form')}`,
    ACCEPTED: (p) => `Request ${p.reference} accepted`,
    DECLINED: (p) => `Request ${p.reference} declined`,
    MERGED: (p) => `Request ${p.reference} is being handled with another`,
    RECEIVED: (p) => `Request ${p.reference} received`,
};

export async function buildIntakeRequesterEmail(
    kind: IntakeRequesterEmailKind,
    payload: IntakeRequesterPayload & Partial<Omit<IntakeConfirmAddressPayload, keyof IntakeRequesterPayload>> & Partial<Omit<IntakeDeclinedPayload, keyof IntakeRequesterPayload>>,
): Promise<EmailTemplateResult> {
    const props = { kind, ...payload };
    const lines = intakeRequesterLines(props);
    return {
        subject: INTAKE_SUBJECT[kind](payload),
        bodyText: [
            'Hello,',
            '',
            ...lines.flatMap((l) => [l, '']),
            ...(kind === 'CONFIRM' && payload.confirmUrl ? [`Confirm my address: ${payload.confirmUrl}`, ''] : []),
            `— ${INTAKE_REQUESTER_HEADING[kind]}`,
        ].join('\n'),
        bodyHtml: await render(createElement(IntakeRequesterEmail, props)),
    };
}
