/**
 * The checklist bell (sub-phase 4.5b; docs/porting/maps/4.5.md, "Notifications";
 * ADR 0018; owner decision 478): `CHECKLIST_SIGN_OFF_REQUESTED` to the named
 * signer when their section is ready to sign, when they are named on a
 * section that already is, and after a move puts a sign-off back in front
 * of them; and, when a member's removal leaves a sign-off with nobody to
 * sign it, to whoever may name another (the record's starter, else the
 * workspace's Owners).
 *
 * Each row names the checklist, the record's own name when it has one,
 * the project and the section, NEVER a remark, a check's guidance or a file
 * name (they are encrypted; `Notification.body` is not). No row names a
 * work item (`workItemId` NULL). Like every bell writer it asks
 * `isInAppTypeEnabled` for its recipients BEFORE it writes, inserts with
 * `createMany({ skipDuplicates: true })` and publishes each inserted row's
 * real id.
 *
 * Written fresh for Islestone, in the shape of `timesheet.ts`.
 */
import type { PrismaClient } from '@prisma/client';

import { notificationNotices, recordNotice } from '@/lib/live/collector';

import { insertedNotificationIds } from './inserted-ids';
import { isInAppTypeEnabled } from './settings';

export const CHECKLIST_SIGN_OFF_NOTIFICATION_TYPE = 'CHECKLIST_SIGN_OFF_REQUESTED' as const;
/** The title the type writes by default; `in-app-types.ts` lists it. */
export const CHECKLIST_SIGN_OFF_NOTIFICATION_TITLE = 'Sign-off requested';

export type ChecklistSignOffNoticeKind = 'ready' | 'needsSigner';

export interface ChecklistSignOffNotice {
    kind: ChecklistSignOffNoticeKind;
    recordId: string;
    /** The sign-off row: a superseded one never rings again, its successor does. */
    signOffId: string;
    checklistName: string;
    recordName: string | null;
    projectName: string;
    sectionName: string;
}

function subject(notice: ChecklistSignOffNotice): string {
    const named = notice.recordName?.trim();
    return named ? `"${named}" (${notice.checklistName}, ${notice.projectName})` : `${notice.checklistName} in ${notice.projectName}`;
}

/** The bell's title and body: which record and section; never a remark. */
export function checklistSignOffNotificationText(notice: ChecklistSignOffNotice): { title: string; body: string } {
    if (notice.kind === 'needsSigner') {
        return {
            title: 'A sign-off needs a signer',
            body: `The section "${notice.sectionName}" of the checklist record ${subject(notice)} has nobody to sign it off. Name a signer.`,
        };
    }
    return {
        title: CHECKLIST_SIGN_OFF_NOTIFICATION_TITLE,
        body: `The section "${notice.sectionName}" of the checklist record ${subject(notice)} is ready for your sign-off.`,
    };
}

/** Once per kind, sign-off row and person. */
export function buildChecklistSignOffDedupeKey(tenantId: string, notice: ChecklistSignOffNotice, userId: string): string {
    return `${tenantId}:${CHECKLIST_SIGN_OFF_NOTIFICATION_TYPE}:${notice.kind}:${notice.signOffId}:${userId}`;
}

type ChecklistDb = Pick<PrismaClient, 'notification' | 'tenantNotificationSettings' | 'notificationPreference'>;

export async function createChecklistSignOffNotifications(
    db: ChecklistDb,
    tenantId: string,
    entries: ReadonlyArray<{ userId: string; notice: ChecklistSignOffNotice; linkUrl: string }>,
): Promise<{ created: number; written: Array<{ userId: string; signOffId: string }> }> {
    if (entries.length === 0) return { created: 0, written: [] };
    // Above the write, not filtered after it: a muted row would still reach
    // the bell list, the badge and the change-notice stream.
    const enabled = await isInAppTypeEnabled(db, tenantId, CHECKLIST_SIGN_OFF_NOTIFICATION_TYPE, entries.map((e) => e.userId));
    const rows = entries
        .filter((e) => enabled.has(e.userId))
        .map((e) => {
            const text = checklistSignOffNotificationText(e.notice);
            return {
                tenantId,
                userId: e.userId,
                type: CHECKLIST_SIGN_OFF_NOTIFICATION_TYPE,
                title: text.title,
                body: text.body,
                linkUrl: e.linkUrl,
                workItemId: null,
                dedupeKey: buildChecklistSignOffDedupeKey(tenantId, e.notice, e.userId),
                signOffId: e.notice.signOffId,
            };
        });
    if (rows.length === 0) return { created: 0, written: [] };
    const result = await db.notification.createMany({ data: rows.map(({ signOffId: _signOffId, ...row }) => row), skipDuplicates: true });
    const written: Array<{ userId: string; signOffId: string }> = [];
    if (result.count > 0) {
        const inserted = await insertedNotificationIds(db, tenantId, rows.map((r) => r.dedupeKey));
        for (const row of rows) {
            if (!inserted.get(row.dedupeKey)) continue;
            written.push({ userId: row.userId, signOffId: row.signOffId });
        }
        recordNotice(db, tenantId, ...notificationNotices(written.map((w) => w.userId)));
    }
    return { created: result.count, written };
}

// ─── A completed checklist record (4.5c; decision 475) ───────────────────────

export const CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TYPE = 'CHECKLIST_RECORD_COMPLETED' as const;
/** The title the type writes; `in-app-types.ts` lists it. */
export const CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TITLE = 'Checklist record completed';

export interface ChecklistRecordCompletedNotice {
    recordId: string;
    checklistName: string;
    recordName: string | null;
    projectName: string;
    counts: { passed: number; failed: number; notApplicable: number; itemsOpened: number };
}

/**
 * The bell's body: the checklist, the checklist record, the project and the
 * counts; never a remark, a check's title, a person's name or a file name.
 */
export function checklistRecordCompletedText(notice: ChecklistRecordCompletedNotice): { title: string; body: string } {
    const named = notice.recordName?.trim();
    const which = named ? `"${named}" (${notice.checklistName}, ${notice.projectName})` : `${notice.checklistName} in ${notice.projectName}`;
    const c = notice.counts;
    const items = c.itemsOpened === 1 ? '1 work item opened' : `${c.itemsOpened} work items opened`;
    return {
        title: CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TITLE,
        body: `The checklist record ${which} was completed: ${c.passed} passed, ${c.failed} failed, ${c.notApplicable} not applicable, ${items}.`,
    };
}

/** Once per checklist record and person, ever: a send that runs again rings nobody twice. */
export function buildChecklistRecordCompletedDedupeKey(tenantId: string, recordId: string, userId: string): string {
    return `${tenantId}:${CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TYPE}:${recordId}:${userId}`;
}

export async function createChecklistRecordCompletedNotifications(
    db: ChecklistDb,
    tenantId: string,
    notice: ChecklistRecordCompletedNotice,
    userIds: readonly string[],
    linkUrl: string,
): Promise<{ created: number }> {
    if (userIds.length === 0) return { created: 0 };
    const enabled = await isInAppTypeEnabled(db, tenantId, CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TYPE, userIds);
    const text = checklistRecordCompletedText(notice);
    const rows = userIds
        .filter((userId) => enabled.has(userId))
        .map((userId) => ({
            tenantId,
            userId,
            type: CHECKLIST_RECORD_COMPLETED_NOTIFICATION_TYPE,
            title: text.title,
            body: text.body,
            linkUrl,
            workItemId: null,
            dedupeKey: buildChecklistRecordCompletedDedupeKey(tenantId, notice.recordId, userId),
        }));
    if (rows.length === 0) return { created: 0 };
    const result = await db.notification.createMany({ data: rows, skipDuplicates: true });
    if (result.count > 0) {
        const inserted = await insertedNotificationIds(db, tenantId, rows.map((r) => r.dedupeKey));
        recordNotice(db, tenantId, ...notificationNotices(rows.filter((r) => inserted.get(r.dedupeKey)).map((r) => r.userId)));
    }
    return { created: result.count };
}
