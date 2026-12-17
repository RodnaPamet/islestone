/**
 * The in-app type catalogue offers only mutes that do something.
 *
 * `listInAppNotificationTypes()` is what the notification-settings API lists,
 * and a workspace can mute any type it lists. A listed type whose emitter
 * never asks `isInAppTypeEnabled` would be a mute that changes nothing — a
 * setting that reads as working while every bell still rings. So:
 *
 *   1. the catalogue is exactly the emitters' copy tables (assignment's kinds
 *      the watcher's type and the due reminder's, sub-phase 2.2), each a real
 *      `NotificationType`;
 *   2. every emitter that writes a listed type asks `isInAppTypeEnabled`
 *      BEFORE its `createMany` (behaviourally, in assignment.test.ts and
 *      watcher.test.ts; structurally here, so a new emitter is held to it);
 *   3. the structural check flags a planted emitter that writes first.
 *
 * Written for Islestone (sub-phase 1.6); `in-app-types.ts` replaces
 * inflect-compliance's `agentic.ts` catalogue.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { NotificationType } from '@prisma/client';

import { ASSIGNMENT_COPY } from '@/app-layer/notifications/assignment';
import { listInAppNotificationTypes } from '@/app-layer/notifications/in-app-types';
import { WATCHER_NOTIFICATION_TITLE, WATCHER_NOTIFICATION_TYPE } from '@/app-layer/notifications/watcher';
import { WORK_ITEM_DUE_NOTIFICATION_TITLE, WORK_ITEM_DUE_NOTIFICATION_TYPE } from '@/app-layer/notifications/work-item-due';
import { INTAKE_NOTIFICATION_COPY } from '@/app-layer/notifications/intake';
import { MENTION_NOTIFICATION_TITLE, MENTION_NOTIFICATION_TYPE } from '@/app-layer/notifications/mention';
import { REVIEW_NOTIFICATION_COPY } from '@/app-layer/notifications/review';
import { CALENDAR_CHANGE_NOTIFICATION_TITLE, CALENDAR_CHANGE_NOTIFICATION_TYPE } from '@/app-layer/notifications/calendar-change';
import { TIMESHEET_NOTIFICATION_COPY } from '@/app-layer/notifications/timesheet';
import { TIME_OFF_NOTIFICATION_TITLE, TIME_OFF_NOTIFICATION_TYPE } from '@/app-layer/notifications/time-off';
import { PAGE_MENTION_NOTIFICATION_TITLE, PAGE_MENTION_NOTIFICATION_TYPE } from '@/app-layer/notifications/page-mention';
import { PAGE_COMMENT_NOTIFICATION_TITLE, PAGE_COMMENT_NOTIFICATION_TYPE } from '@/app-layer/notifications/page-comment';
import { FILE_HELD_NOTIFICATION_COPY } from '@/app-layer/notifications/file-held';
import { API_KEY_NOTIFICATION_COPY } from '@/app-layer/notifications/api-key';
import { AUTOMATION_NOTIFICATION_COPY } from '@/app-layer/notifications/automation';
import { WEBHOOK_HELD_NOTIFICATION_TITLE, WEBHOOK_HELD_NOTIFICATION_TYPE } from '@/app-layer/notifications/webhook';
import {
    COMMENTED_NOTIFICATION_TITLE,
    COMMENTED_NOTIFICATION_TYPE,
    COMMENT_NOT_POSTED_NOTIFICATION_TITLE,
    COMMENT_NOT_POSTED_NOTIFICATION_TYPE,
} from '@/app-layer/notifications/comment-email';
import { IMPORT_NOTIFICATION_COPY } from '@/app-layer/notifications/import';
import {
    CHAT_CHANNEL_REMOVED_NOTIFICATION_TITLE,
    CHAT_CHANNEL_REMOVED_NOTIFICATION_TYPE,
    CHAT_CONNECTION_STOPPED_NOTIFICATION_TITLE,
    CHAT_CONNECTION_STOPPED_NOTIFICATION_TYPE,
} from '@/app-layer/notifications/chat';
import {
    CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TITLE,
    CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TYPE,
    CHECKLIST_SIGN_OFF_NOTIFICATION_TITLE,
    CHECKLIST_SIGN_OFF_NOTIFICATION_TYPE,
} from '@/app-layer/notifications/checklist';

import { codeOf, functionBodyOf } from '../../helpers/source-blocks';

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => codeOf(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

/** Whether the mute check comes before the first insert in this source. */
function checksMuteBeforeWrite(code: string): boolean {
    const check = code.search(/\bisInAppTypeEnabled\s*\(/);
    const write = code.search(/\.notification\.createMany\s*\(/);
    return check !== -1 && write !== -1 && check < write;
}

describe('the in-app type catalogue', () => {
    it('lists exactly the emitters\' copy, with their stored titles', () => {
        expect(listInAppNotificationTypes()).toEqual([
            ...Object.entries(ASSIGNMENT_COPY).map(([type, copy]) => ({ type, title: copy.title })),
            { type: WATCHER_NOTIFICATION_TYPE, title: WATCHER_NOTIFICATION_TITLE },
            { type: WORK_ITEM_DUE_NOTIFICATION_TYPE, title: WORK_ITEM_DUE_NOTIFICATION_TITLE },
            // Sub-phase 2.7d: the mention bell.
            { type: MENTION_NOTIFICATION_TYPE, title: MENTION_NOTIFICATION_TITLE },
            // Sub-phase 2.8a: the four review bells.
            ...Object.entries(REVIEW_NOTIFICATION_COPY).map(([type, copy]) => ({ type, title: copy.title })),
            // Sub-phase 2.6a: the two intake bells.
            ...Object.entries(INTAKE_NOTIFICATION_COPY).map(([type, copy]) => ({ type, title: copy.title })),
            // Sub-phase 3.3c: a calendar change not applied.
            { type: CALENDAR_CHANGE_NOTIFICATION_TYPE, title: CALENDAR_CHANGE_NOTIFICATION_TITLE },
            // Sub-phase 3.4c: the four timesheet bells.
            ...Object.entries(TIMESHEET_NOTIFICATION_COPY).map(([type, copy]) => ({ type, title: copy.title })),
            // Sub-phase 3.5a: time off changed by someone else (decision 300).
            { type: TIME_OFF_NOTIFICATION_TYPE, title: TIME_OFF_NOTIFICATION_TITLE },
            // Sub-phase 4.1c: a person mentioned on a page (decision 354).
            { type: PAGE_MENTION_NOTIFICATION_TYPE, title: PAGE_MENTION_NOTIFICATION_TITLE },
            // Sub-phase 4.1d: a new comment on a page a person watches (decision 364).
            { type: PAGE_COMMENT_NOTIFICATION_TYPE, title: PAGE_COMMENT_NOTIFICATION_TITLE },
            // Sub-phase 4.4b: a file held by the check (quarantined or not checked).
            ...Object.entries(FILE_HELD_NOTIFICATION_COPY).map(([type, copy]) => ({ type, title: copy.title })),
            // Sub-phase 4.5b: a sign-off asked of a person (decision 472).
            { type: CHECKLIST_SIGN_OFF_NOTIFICATION_TYPE, title: CHECKLIST_SIGN_OFF_NOTIFICATION_TITLE },
            // Sub-phase 4.5c: a completed checklist record (decision 475).
            { type: CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TYPE, title: CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TITLE },
            // Sub-phase 5.1a: an automation's notice and the three rule bells (decisions 622 to 624 and 631).
            ...Object.entries(AUTOMATION_NOTIFICATION_COPY).map(([type, copy]) => ({ type, title: copy.title })),
            // Sub-phase 5.2a: an API key expiring, and one revoked by an admin.
            ...Object.entries(API_KEY_NOTIFICATION_COPY).map(([type, copy]) => ({ type, title: copy.title })),
            { type: WEBHOOK_HELD_NOTIFICATION_TYPE, title: WEBHOOK_HELD_NOTIFICATION_TITLE },
            // Sub-phase 5.4d: a comment on a watched item (opt-in) and an emailed reply not posted.
            { type: COMMENTED_NOTIFICATION_TYPE, title: COMMENTED_NOTIFICATION_TITLE },
            { type: COMMENT_NOT_POSTED_NOTIFICATION_TYPE, title: COMMENT_NOT_POSTED_NOTIFICATION_TITLE },
            // Sub-phase 5.5a: an import ended, completed or failed (decision 734).
            ...Object.entries(IMPORT_NOTIFICATION_COPY).map(([type, copy]) => ({ type, title: copy.title })),
            // Sub-phase 5.4a: a Slack connection stopped at Slack's side.
            { type: CHAT_CONNECTION_STOPPED_NOTIFICATION_TYPE, title: CHAT_CONNECTION_STOPPED_NOTIFICATION_TITLE },
            { type: CHAT_CHANNEL_REMOVED_NOTIFICATION_TYPE, title: CHAT_CHANNEL_REMOVED_NOTIFICATION_TITLE },
        ]);
    });

    it('lists only real NotificationType values, once each, and never GENERAL', () => {
        const types = listInAppNotificationTypes().map((t) => t.type);
        expect(new Set(types).size).toBe(types.length);
        for (const t of types) expect(Object.values(NotificationType)).toContain(t);
        expect(types).not.toContain('GENERAL');
    });

    it('every emitter of a listed type asks isInAppTypeEnabled before it writes', () => {
        for (const file of [
            'src/app-layer/notifications/assignment.ts',
            'src/app-layer/notifications/watcher.ts',
            'src/app-layer/notifications/work-item-due.ts',
            'src/app-layer/notifications/intake.ts',
            'src/app-layer/notifications/mention.ts',
            'src/app-layer/notifications/review.ts',
            'src/app-layer/notifications/calendar-change.ts',
            'src/app-layer/notifications/timesheet.ts',
            'src/app-layer/notifications/time-off.ts',
            'src/app-layer/notifications/page-mention.ts',
            'src/app-layer/notifications/page-comment.ts',
            'src/app-layer/notifications/file-held.ts',
            'src/app-layer/notifications/checklist.ts',
            'src/app-layer/notifications/automation.ts',
            'src/app-layer/notifications/api-key.ts',
            'src/app-layer/notifications/import.ts',
            'src/app-layer/notifications/chat.ts',
        ]) {
            expect({ file, mutesFirst: checksMuteBeforeWrite(read(file)) }).toEqual({ file, mutesFirst: true });
        }
        // comment-email.ts holds two emitters (5.4d): each is held on its own.
        const commentEmail = fs.readFileSync(path.join(ROOT, 'src/app-layer/notifications/comment-email.ts'), 'utf8');
        for (const fn of ['createCommentedNotifications', 'createCommentNotPostedNotification']) {
            expect({ fn, mutesFirst: checksMuteBeforeWrite(codeOf(functionBodyOf(commentEmail, fn))) }).toEqual({ fn, mutesFirst: true });
        }
        // checklist.ts holds two emitters (4.5b, 4.5c): each is held on its own.
        const checklist = fs.readFileSync(path.join(ROOT, 'src/app-layer/notifications/checklist.ts'), 'utf8');
        for (const fn of ['createChecklistSignOffNotifications', 'createChecklistRecordCompletedNotifications']) {
            expect({ fn, mutesFirst: checksMuteBeforeWrite(codeOf(functionBodyOf(checklist, fn))) }).toEqual({ fn, mutesFirst: true });
        }
    });

    it('the structural check flags a planted emitter that writes before it checks', () => {
        const planted = codeOf(`
            // isInAppTypeEnabled( is only mentioned here
            await db.notification.createMany({ data: rows });
            await isInAppTypeEnabled(db, tenantId, type);
        `);
        expect(checksMuteBeforeWrite(planted)).toBe(false);
        expect(checksMuteBeforeWrite(codeOf('await db.notification.createMany({ data });'))).toBe(false);
    });
});
