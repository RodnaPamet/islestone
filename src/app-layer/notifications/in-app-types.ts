/**
 * The in-app (bell) notification types a workspace may mute, for the
 * notification-settings API.
 *
 * A type is listed ONLY when its emitter asks `isInAppTypeEnabled` before it
 * writes (`assignment.ts`, `watcher.ts`, `work-item-due.ts`, `intake.ts`, `mention.ts`, `review.ts`, `calendar-change.ts`, `timesheet.ts`, `time-off.ts`, `checklist.ts`, `automation.ts`, `api-key.ts`, `webhook.ts`, `comment-email.ts`), so the API never offers a mute that
 * changes nothing. A new in-app emitter must do both — check the mute list and
 * add its type here — or its type is not listed;
 * `tests/unit/notifications/in-app-types.test.ts` holds the two together.
 *
 * Titles are the emitters' own stored English. A notification's title is
 * written at emit time and stored on the row, so it cannot be translated at
 * render; sub-phase 2.7 decides whether to store keys instead. Until then the
 * catalogue shows the same words the bell does, on purpose.
 *
 * Written for Islestone in place of inflect-compliance's
 * `listInAppNotificationTypes` in `src/app-layer/notifications/agentic.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (Phase 6), deriving from the
 * emitters' copy tables.
 */
import type { NotificationType } from '@prisma/client';

import { ASSIGNMENT_COPY } from './assignment';
import type { AssignmentNotificationKind } from './assignment';
import { WATCHER_NOTIFICATION_TITLE, WATCHER_NOTIFICATION_TYPE } from './watcher';
import { WORK_ITEM_DUE_NOTIFICATION_TITLE, WORK_ITEM_DUE_NOTIFICATION_TYPE } from './work-item-due';
import { INTAKE_NOTIFICATION_COPY, type IntakeNotificationType } from './intake';
import { MENTION_NOTIFICATION_TITLE, MENTION_NOTIFICATION_TYPE } from './mention';
import { REVIEW_NOTIFICATION_COPY, type ReviewNotificationType } from './review';
import { CALENDAR_CHANGE_NOTIFICATION_TITLE, CALENDAR_CHANGE_NOTIFICATION_TYPE } from './calendar-change';
import { TIMESHEET_NOTIFICATION_COPY, type TimesheetNotificationType } from './timesheet';
import { TIME_OFF_NOTIFICATION_TITLE, TIME_OFF_NOTIFICATION_TYPE } from './time-off';
import { PAGE_MENTION_NOTIFICATION_TITLE, PAGE_MENTION_NOTIFICATION_TYPE } from './page-mention';
import { PAGE_COMMENT_NOTIFICATION_TITLE, PAGE_COMMENT_NOTIFICATION_TYPE } from './page-comment';
import {
    CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TITLE,
    CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TYPE,
    CHECKLIST_SIGN_OFF_NOTIFICATION_TITLE,
    CHECKLIST_SIGN_OFF_NOTIFICATION_TYPE,
} from './checklist';
import { FILE_HELD_NOTIFICATION_COPY, type FileHeldNotificationType } from './file-held';
import { AUTOMATION_NOTIFICATION_COPY, type AutomationNotificationType } from './automation';
import { API_KEY_NOTIFICATION_COPY, type ApiKeyNotificationType } from './api-key';
import { WEBHOOK_HELD_NOTIFICATION_TITLE, WEBHOOK_HELD_NOTIFICATION_TYPE } from './webhook';
import {
    CHAT_CHANNEL_REMOVED_NOTIFICATION_TITLE,
    CHAT_CHANNEL_REMOVED_NOTIFICATION_TYPE,
    CHAT_CONNECTION_STOPPED_NOTIFICATION_TITLE,
    CHAT_CONNECTION_STOPPED_NOTIFICATION_TYPE,
} from './chat';
import {
    COMMENTED_NOTIFICATION_TITLE,
    COMMENTED_NOTIFICATION_TYPE,
    COMMENT_NOT_POSTED_NOTIFICATION_TITLE,
    COMMENT_NOT_POSTED_NOTIFICATION_TYPE,
} from './comment-email';
import { IMPORT_NOTIFICATION_COPY } from './import';

export interface InAppNotificationTypeEntry {
    type: NotificationType;
    title: string;
}

export function listInAppNotificationTypes(): InAppNotificationTypeEntry[] {
    const assignment = (Object.keys(ASSIGNMENT_COPY) as AssignmentNotificationKind[]).map((type) => ({
        type,
        title: ASSIGNMENT_COPY[type].title,
    }));
    return [
        ...assignment,
        { type: WATCHER_NOTIFICATION_TYPE, title: WATCHER_NOTIFICATION_TITLE },
        { type: WORK_ITEM_DUE_NOTIFICATION_TYPE, title: WORK_ITEM_DUE_NOTIFICATION_TITLE },
        { type: MENTION_NOTIFICATION_TYPE, title: MENTION_NOTIFICATION_TITLE },
        ...(Object.keys(REVIEW_NOTIFICATION_COPY) as ReviewNotificationType[]).map((type) => ({
            type,
            title: REVIEW_NOTIFICATION_COPY[type].title,
        })),
        ...(Object.keys(INTAKE_NOTIFICATION_COPY) as IntakeNotificationType[]).map((type) => ({
            type,
            title: INTAKE_NOTIFICATION_COPY[type].title,
        })),
        { type: CALENDAR_CHANGE_NOTIFICATION_TYPE, title: CALENDAR_CHANGE_NOTIFICATION_TITLE },
        ...(Object.keys(TIMESHEET_NOTIFICATION_COPY) as TimesheetNotificationType[]).map((type) => ({
            type,
            title: TIMESHEET_NOTIFICATION_COPY[type].title,
        })),
        { type: TIME_OFF_NOTIFICATION_TYPE, title: TIME_OFF_NOTIFICATION_TITLE },
        { type: PAGE_MENTION_NOTIFICATION_TYPE, title: PAGE_MENTION_NOTIFICATION_TITLE },
        { type: PAGE_COMMENT_NOTIFICATION_TYPE, title: PAGE_COMMENT_NOTIFICATION_TITLE },
        ...(Object.keys(FILE_HELD_NOTIFICATION_COPY) as FileHeldNotificationType[]).map((type) => ({
            type,
            title: FILE_HELD_NOTIFICATION_COPY[type].title,
        })),
        { type: CHECKLIST_SIGN_OFF_NOTIFICATION_TYPE, title: CHECKLIST_SIGN_OFF_NOTIFICATION_TITLE },
        { type: CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TYPE, title: CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TITLE },
        ...(Object.keys(AUTOMATION_NOTIFICATION_COPY) as AutomationNotificationType[]).map((type) => ({
            type,
            title: AUTOMATION_NOTIFICATION_COPY[type].title,
        })),
        ...(Object.keys(API_KEY_NOTIFICATION_COPY) as ApiKeyNotificationType[]).map((type) => ({
            type,
            title: API_KEY_NOTIFICATION_COPY[type].title,
        })),
        { type: WEBHOOK_HELD_NOTIFICATION_TYPE, title: WEBHOOK_HELD_NOTIFICATION_TITLE },
        { type: COMMENTED_NOTIFICATION_TYPE, title: COMMENTED_NOTIFICATION_TITLE },
        { type: COMMENT_NOT_POSTED_NOTIFICATION_TYPE, title: COMMENT_NOT_POSTED_NOTIFICATION_TITLE },
        ...(Object.keys(IMPORT_NOTIFICATION_COPY) as Array<keyof typeof IMPORT_NOTIFICATION_COPY>).map((type) => ({
            type,
            title: IMPORT_NOTIFICATION_COPY[type].title,
        })),
        { type: CHAT_CONNECTION_STOPPED_NOTIFICATION_TYPE, title: CHAT_CONNECTION_STOPPED_NOTIFICATION_TITLE },
        { type: CHAT_CHANNEL_REMOVED_NOTIFICATION_TYPE, title: CHAT_CHANNEL_REMOVED_NOTIFICATION_TITLE },
    ];
}
