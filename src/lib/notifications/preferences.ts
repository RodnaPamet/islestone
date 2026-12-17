/**
 * Notification preferences (sub-phase 2.7c; owner decision 132): what a
 * member hears about, per notification type, and how the workspace's
 * settings cap it.
 *
 * Client-safe (types only from `@prisma/client`): the preferences page, the
 * Settings → Notifications page, the usecases and the writers read the same
 * table and the same resolution, so the grid never offers what the writers
 * would not do.
 *
 * Per type a member chooses:
 *   - the bell (`inApp`), on or off;
 *   - email: OFF, IMMEDIATE (only the direct types, `IMMEDIATE_EMAIL_TYPES`)
 *     or DAILY (the 08:10 digest, owner decision 133).
 *
 * The workspace is the ceiling (decision 132): a type it muted in-app rings
 * nobody, and with its email switched off nobody is mailed. A member's choice
 * only narrows. The digest lists a type's unread bell rows, so DAILY needs the
 * bell on, except for due dates, which the digest reads from the items
 * themselves (`DIGEST_READS_ITEMS`).
 *
 * Written fresh for Islestone; inflect-compliance's unused
 * `UserNotificationPreference` (`prisma/schema/automation.prisma` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e) was read as a pattern only.
 */
import type { EmailDelivery, NotificationType } from '@prisma/client';

/** The email choices, in the grid's order. */
export const EMAIL_DELIVERIES = ['OFF', 'IMMEDIATE', 'DAILY'] as const satisfies readonly EmailDelivery[];

/**
 * The types a member sets preferences for: every type a bell writer emits
 * (`listInAppNotificationTypes` in `src/app-layer/notifications/in-app-types.ts`;
 * a unit test holds the two equal). `GENERAL` has no writer and no row.
 */
export const PREFERENCE_TYPES = [
    'WORK_ITEM_ASSIGNED',
    'WORK_ITEM_WAITING_ON',
    'WORK_ITEM_MENTIONED',
    'WORK_ITEM_REVIEW_REQUESTED',
    'WORK_ITEM_REVIEW_RETURNED',
    'WORK_ITEM_REVIEW_COMPLETED',
    'WORK_ITEM_REVIEW_DUE',
    'WORK_ITEM_WATCH_UPDATE',
    'WORK_ITEM_DUE',
    'INTAKE_REQUEST_RECEIVED',
    'INTAKE_REQUEST_WOKEN',
    'CALENDAR_CHANGE_NOT_APPLIED',
    'TIMESHEET_SUBMITTED',
    'TIMESHEET_RETURNED',
    'TIMESHEET_APPROVED',
    'TIMESHEET_REMINDER',
    'TIME_OFF_CHANGED_BY_OTHER',
    'PAGE_MENTIONED',
    'PAGE_COMMENTED',
    'FILE_QUARANTINED',
    'FILE_UNCHECKED',
    'CHECKLIST_SIGN_OFF_REQUESTED',
    'CHECKLIST_RECORD_COMPLETED',
    'AUTOMATION_NOTICE',
    'AUTOMATION_RULE_HELD',
    'AUTOMATION_LIMIT_REACHED',
    'AUTOMATION_AUTHOR_LEFT',
    'API_KEY_EXPIRING',
    'API_KEY_REVOKED',
    'WEBHOOK_HELD',
    'WORK_ITEM_COMMENTED',
    'EMAIL_COMMENT_NOT_POSTED',
    'IMPORT_COMPLETED',
    'IMPORT_FAILED',
    'CHAT_CONNECTION_STOPPED',
    'CHAT_CHANNEL_REMOVED',
] as const satisfies readonly NotificationType[];

export type PreferenceType = (typeof PREFERENCE_TYPES)[number];

export function isPreferenceType(type: string): type is PreferenceType {
    return (PREFERENCE_TYPES as readonly string[]).includes(type);
}

/**
 * The types immediate email is offered for (decision 132: assigned, mentioned
 * and waiting on; mentions since 2.7d; review requested and returned since
 * 2.8a, decision 161; a returned timesheet since 3.4c, decision 276; a page
 * mention since 4.1c, decision 364; a sign-off asked of you since 4.5b; a
 * completed checklist record, its PDF attached, since 4.5c, decision 475; an
 * automation rule's notice since 5.1a, decision 624; a comment on an item
 * you watch since 5.4d, decision 714). The CHECK
 * `NotificationPreference_immediate_types` (migration
 * `20270125120300_comment_email`) holds the same list.
 */
export const IMMEDIATE_EMAIL_TYPES = [
    'WORK_ITEM_ASSIGNED',
    'WORK_ITEM_WAITING_ON',
    'WORK_ITEM_MENTIONED',
    'WORK_ITEM_REVIEW_REQUESTED',
    'WORK_ITEM_REVIEW_RETURNED',
    'TIMESHEET_RETURNED',
    'PAGE_MENTIONED',
    'CHECKLIST_SIGN_OFF_REQUESTED',
    'CHECKLIST_RECORD_COMPLETED',
    'AUTOMATION_NOTICE',
    'WORK_ITEM_COMMENTED',
] as const satisfies readonly PreferenceType[];

export function offersImmediateEmail(type: NotificationType): boolean {
    return (IMMEDIATE_EMAIL_TYPES as readonly string[]).includes(type);
}

/**
 * The types offered in the bell only, never by email (3.3c, owner decision
 * 230: "in-app only, no email"): a calendar change that was not applied; and
 * from 3.5a (decision 300) time off someone else changed for you. The CHECK
 * `NotificationPreference_in_app_only_types` (migrations
 * `20261219120100_calendar_read_back`, `20261223120100_workload`) holds the
 * same list; from 4.4b the two file bells (migration
 * `20270111120200_attachment_search`); from 5.1a the three bells about rules
 * themselves (decisions 622, 623 and 631; migration
 * `20270120120500_automations`); from 5.2a a key someone else revoked
 * (migration `20270121120200_api_keys`); from 5.2c a webhook on hold
 * (migration `20270123120100_webhooks`); from 5.4d an emailed reply that was
 * not posted (decision 715: never answered by email; migration
 * `20270125120300_comment_email`); from 5.5a the import's end, completed
 * or failed (decision 734; migration `20270126120200_imports`); from 5.4a a
 * stopped Slack connection (migration `20270127120100_chat`).
 */
export const IN_APP_ONLY_TYPES = [
    'CALENDAR_CHANGE_NOT_APPLIED',
    'TIME_OFF_CHANGED_BY_OTHER',
    'FILE_QUARANTINED',
    'FILE_UNCHECKED',
    'AUTOMATION_RULE_HELD',
    'AUTOMATION_LIMIT_REACHED',
    'AUTOMATION_AUTHOR_LEFT',
    'API_KEY_REVOKED',
    'WEBHOOK_HELD',
    'EMAIL_COMMENT_NOT_POSTED',
    'IMPORT_COMPLETED',
    'IMPORT_FAILED',
    'CHAT_CONNECTION_STOPPED',
    'CHAT_CHANNEL_REMOVED',
] as const satisfies readonly PreferenceType[];

export function offersEmail(type: NotificationType): boolean {
    return !(IN_APP_ONLY_TYPES as readonly string[]).includes(type);
}

/**
 * The types never taken in the daily digest (4.5c, decision 475): a completed
 * checklist record's email carries its PDF, and a digest carries no
 * attachment. The CHECK `NotificationPreference_no_daily_types` (migration
 * `20270116120400_checklist_record_pdf`) holds the same list.
 */
export const NO_DAILY_EMAIL_TYPES = ['CHECKLIST_RECORD_COMPLETED'] as const satisfies readonly PreferenceType[];

export function offersDailyEmail(type: NotificationType): boolean {
    return offersEmail(type) && !(NO_DAILY_EMAIL_TYPES as readonly string[]).includes(type);
}

/** The email choices a type offers: OFF alone for an in-app-only type, IMMEDIATE only for the direct types, DAILY not for a type with an attachment. */
export function emailChoicesFor(type: NotificationType): EmailDelivery[] {
    if (!offersEmail(type)) return ['OFF'];
    return EMAIL_DELIVERIES.filter((d) => (d !== 'IMMEDIATE' || offersImmediateEmail(type)) && (d !== 'DAILY' || offersDailyEmail(type)));
}

/**
 * The types whose digest section is read from the work items, not from bell
 * rows: due dates (the digest lists the member's open items due soon). Their
 * daily email works with the bell off.
 */
export const DIGEST_READS_ITEMS = ['WORK_ITEM_DUE'] as const satisfies readonly PreferenceType[];

export function digestReadsItems(type: NotificationType): boolean {
    return (DIGEST_READS_ITEMS as readonly string[]).includes(type);
}

export interface PreferenceChoice {
    inApp: boolean;
    email: EmailDelivery;
}

/**
 * The default per type, when a member has no row (the map's table): the bell
 * on for every type; email at once for the direct types, in the digest for due
 * dates and watched items, off for intake. Exhaustive over `NotificationType`
 * (`GENERAL` included, for a writer that might name it), so a new enum value
 * fails `tsc` here until it has a default.
 */
export const PREFERENCE_DEFAULTS: Record<NotificationType, PreferenceChoice> = {
    GENERAL: { inApp: true, email: 'OFF' },
    WORK_ITEM_ASSIGNED: { inApp: true, email: 'IMMEDIATE' },
    WORK_ITEM_WAITING_ON: { inApp: true, email: 'IMMEDIATE' },
    WORK_ITEM_MENTIONED: { inApp: true, email: 'IMMEDIATE' },
    // Sub-phase 2.8a (decision 161): a request and a return at once, the
    // reminders in the digest, a completion in the bell only.
    WORK_ITEM_REVIEW_REQUESTED: { inApp: true, email: 'IMMEDIATE' },
    WORK_ITEM_REVIEW_RETURNED: { inApp: true, email: 'IMMEDIATE' },
    WORK_ITEM_REVIEW_COMPLETED: { inApp: true, email: 'OFF' },
    WORK_ITEM_REVIEW_DUE: { inApp: true, email: 'DAILY' },
    WORK_ITEM_WATCH_UPDATE: { inApp: true, email: 'DAILY' },
    WORK_ITEM_DUE: { inApp: true, email: 'DAILY' },
    INTAKE_REQUEST_RECEIVED: { inApp: true, email: 'OFF' },
    INTAKE_REQUEST_WOKEN: { inApp: true, email: 'OFF' },
    // Sub-phase 3.3c (decision 230): in the bell only, never email.
    CALENDAR_CHANGE_NOT_APPLIED: { inApp: true, email: 'OFF' },
    // Sub-phase 3.4c (decision 276): a returned week at once by email, the
    // rest in the bell.
    TIMESHEET_SUBMITTED: { inApp: true, email: 'OFF' },
    TIMESHEET_RETURNED: { inApp: true, email: 'IMMEDIATE' },
    TIMESHEET_APPROVED: { inApp: true, email: 'OFF' },
    TIMESHEET_REMINDER: { inApp: true, email: 'OFF' },
    TIME_OFF_CHANGED_BY_OTHER: { inApp: true, email: 'OFF' },
    // Sub-phase 4.1c (decision 364): a page mention at once, as an item's.
    PAGE_MENTIONED: { inApp: true, email: 'IMMEDIATE' },
    // Sub-phase 4.1d (decision 364): a page comment in the bell and the
    // digest, as a watched item's update; never at once by email.
    PAGE_COMMENTED: { inApp: true, email: 'DAILY' },
    // Sub-phase 4.4b: a held file you attached, in the bell only.
    FILE_QUARANTINED: { inApp: true, email: 'OFF' },
    FILE_UNCHECKED: { inApp: true, email: 'OFF' },
    // Sub-phase 4.5b (decision 478): a sign-off asked of you at once, as a review's.
    CHECKLIST_SIGN_OFF_REQUESTED: { inApp: true, email: 'IMMEDIATE' },
    // Sub-phase 4.5c (decision 475): a completed checklist record at once, its
    // PDF attached; never daily.
    CHECKLIST_RECORD_COMPLETED: { inApp: true, email: 'IMMEDIATE' },
    // Sub-phase 5.1a (decision 624): a rule's notice in the bell and the
    // digest by default; a person may take it at once (the map's rule set
    // leaves the default open: "Rules no decision names (5.1a, as built)").
    AUTOMATION_NOTICE: { inApp: true, email: 'DAILY' },
    // Sub-phase 5.1a (decisions 622, 623, 631): about rules themselves, to
    // holders of `automations.manage`, in the bell only.
    AUTOMATION_RULE_HELD: { inApp: true, email: 'OFF' },
    AUTOMATION_LIMIT_REACHED: { inApp: true, email: 'OFF' },
    AUTOMATION_AUTHOR_LEFT: { inApp: true, email: 'OFF' },
    // 5.2a: a key that expires in 7 days, by email in the daily digest by default; a key revoked by an admin, the bell only.
    API_KEY_EXPIRING: { inApp: true, email: 'DAILY' },
    API_KEY_REVOKED: { inApp: true, email: 'OFF' },
    // 5.2c (decision 656): a webhook put on hold, to holders of `integrations.manage`, in the bell only.
    WEBHOOK_HELD: { inApp: true, email: 'OFF' },
    // 5.4d (decision 714): opt-in, so nothing changes for anyone who does not
    // choose it: the bell off and the email off. A member who turns its bell on
    // is rung by it in place of the "watched work item updated" bell for that
    // comment (`emitCommentedNotices`); its email is at once or in the digest.
    WORK_ITEM_COMMENTED: { inApp: false, email: 'OFF' },
    // 5.4d (decision 715): your emailed reply was not posted, in the bell only.
    EMAIL_COMMENT_NOT_POSTED: { inApp: true, email: 'OFF' },
    IMPORT_COMPLETED: { inApp: true, email: 'OFF' },
    IMPORT_FAILED: { inApp: true, email: 'OFF' },
    // 5.4a: Slack stopped a chat connection (uninstalled, token revoked), to holders of `integrations.manage`, in the bell only.
    CHAT_CONNECTION_STOPPED: { inApp: true, email: 'OFF' },
    // 5.4b: a chat channel Slack says Islestone can no longer post to, or one that became shared outside, to holders of `integrations.manage`, in the bell only.
    CHAT_CHANNEL_REMOVED: { inApp: true, email: 'OFF' },
};

/** What the workspace's settings say (`TenantNotificationSettings`). */
export interface PreferenceCeiling {
    /** The workspace's email switch. */
    emailEnabled: boolean;
    /** The in-app types the workspace muted. */
    mutedInAppTypes: readonly NotificationType[];
}

/** Why a cell is capped below the member's choice. */
export type PreferenceCap = 'WORKSPACE_MUTED' | 'WORKSPACE_EMAIL_OFF' | 'BELL_OFF';

export interface ResolvedDelivery {
    /** What the member chose (or the default). */
    chosen: PreferenceChoice;
    /** Whether `chosen` is a stored row or the type's default. */
    isDefault: boolean;
    /** What the writers do. */
    inApp: boolean;
    email: EmailDelivery;
    /** Set when the bell is off although the member chose it on. */
    inAppCap: PreferenceCap | null;
    /** Set when email is narrower than the member chose. */
    emailCap: PreferenceCap | null;
}

/** A stored row's shape (`NotificationPreference`), or `null` for none. */
export interface StoredPreference {
    inApp: boolean;
    emailDelivery: EmailDelivery;
}

/**
 * The one resolution: the member's choice (or the default) under the
 * workspace's ceiling. Pure; the writers' batch read
 * (`memberDeliveries` in `src/app-layer/notifications/settings.ts`) and the
 * preferences page both call it.
 */
export function resolveDelivery(type: NotificationType, stored: StoredPreference | null, ceiling: PreferenceCeiling): ResolvedDelivery {
    const fallback = PREFERENCE_DEFAULTS[type] ?? { inApp: true, email: 'OFF' };
    let chosen: PreferenceChoice = stored ? { inApp: stored.inApp, email: stored.emailDelivery } : fallback;
    // A stored IMMEDIATE for a type that does not offer it (the CHECK refuses
    // one; a type moved off the list later would leave one) reads as DAILY:
    // never louder than the type allows, never silently off.
    if (chosen.email === 'IMMEDIATE' && !offersImmediateEmail(type)) chosen = { ...chosen, email: 'DAILY' };
    // A stored DAILY for a type the digest never carries (the CHECK refuses
    // one) reads as IMMEDIATE: never silently off.
    if (chosen.email === 'DAILY' && offersEmail(type) && !offersDailyEmail(type)) chosen = { ...chosen, email: 'IMMEDIATE' };
    // An in-app-only type is never mailed, whatever a row says (the CHECK refuses one).
    if (!offersEmail(type) && chosen.email !== 'OFF') chosen = { ...chosen, email: 'OFF' };

    const muted = ceiling.mutedInAppTypes.includes(type);
    const inApp = chosen.inApp && !muted;
    const inAppCap: PreferenceCap | null = chosen.inApp && muted ? 'WORKSPACE_MUTED' : null;

    let email: EmailDelivery = chosen.email;
    let emailCap: PreferenceCap | null = null;
    if (email !== 'OFF' && !ceiling.emailEnabled) {
        email = 'OFF';
        emailCap = 'WORKSPACE_EMAIL_OFF';
    } else if (email === 'DAILY' && !inApp && !digestReadsItems(type)) {
        // The digest lists this type's unread bell rows; with no rows there is
        // nothing to send.
        email = 'OFF';
        emailCap = muted ? 'WORKSPACE_MUTED' : 'BELL_OFF';
    }
    return { chosen, isDefault: !stored, inApp, email, inAppCap, emailCap };
}

/**
 * Is a choice one the member may save? No email for an in-app-only type;
 * `IMMEDIATE` only for the direct types; `DAILY` not for a type whose email
 * carries an attachment;
 * `DAILY` with the bell off only where the digest reads the items. Returns the
 * refusal's code, or `null`.
 */
export function choiceRefusal(
    type: PreferenceType,
    choice: PreferenceChoice,
): 'EMAIL_NOT_OFFERED' | 'IMMEDIATE_NOT_OFFERED' | 'DAILY_NOT_OFFERED' | 'DAILY_NEEDS_IN_APP' | null {
    if (choice.email !== 'OFF' && !offersEmail(type)) return 'EMAIL_NOT_OFFERED';
    if (choice.email === 'IMMEDIATE' && !offersImmediateEmail(type)) return 'IMMEDIATE_NOT_OFFERED';
    if (choice.email === 'DAILY' && !offersDailyEmail(type)) return 'DAILY_NOT_OFFERED';
    if (choice.email === 'DAILY' && !choice.inApp && !digestReadsItems(type)) return 'DAILY_NEEDS_IN_APP';
    return null;
}
