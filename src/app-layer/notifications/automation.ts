/**
 * Automation bells (sub-phase 5.1a; docs/porting/maps/5.1.md; owner
 * decisions 622 to 624 and 631).
 *
 *   - `AUTOMATION_NOTICE`: a rule's Notify action, to the people it resolved
 *     at send time (decision 624): the rule's name as the title and its own
 *     words (plain text, at most 280 characters) as the body; email by each
 *     person's preference, immediate included.
 *   - `AUTOMATION_RULE_HELD`, `AUTOMATION_LIMIT_REACHED`,
 *     `AUTOMATION_AUTHOR_LEFT`: about rules themselves, to the ACTIVE holders
 *     of `automations.manage` (at most 50, the timesheet pattern), in the
 *     bell only (`IN_APP_ONLY_TYPES`), since no person owns a rule (decision
 *     617).
 *
 * Every writer asks `isInAppTypeEnabled` before it writes, and records a
 * `notification` change notice for each person it wrote a row for. Never an
 * item's description or a comment's text (decision 130).
 *
 * Written fresh for Islestone on the timesheet bells' pattern
 * (`notifications/timesheet.ts`).
 */
import type { NotificationType, PrismaClient } from '@prisma/client';

import { notificationNotices, recordNotice } from '@/lib/live/collector';
import { permissionsForMembership } from '@/lib/permissions';

import type { PrismaTx } from '@/lib/db-context';
import { insertedNotificationIds } from './inserted-ids';
import { isInAppTypeEnabled } from './settings';

export type AutomationNotificationType = 'AUTOMATION_NOTICE' | 'AUTOMATION_RULE_HELD' | 'AUTOMATION_LIMIT_REACHED' | 'AUTOMATION_AUTHOR_LEFT';

/** The titles each type writes; `in-app-types.ts` lists the types from these keys. */
export const AUTOMATION_NOTIFICATION_COPY: Record<AutomationNotificationType, { title: string }> = {
    AUTOMATION_NOTICE: { title: 'Automation notice' },
    AUTOMATION_RULE_HELD: { title: 'Automation rule on hold' },
    AUTOMATION_LIMIT_REACHED: { title: 'Automation execution limit reached' },
    AUTOMATION_AUTHOR_LEFT: { title: 'Automation rules to review' },
};

/** At most this many holders of `automations.manage` are rung (decision 622, the timesheet pattern). */
export const AUTOMATION_MANAGERS_NOTIFIED = 50;
const MANAGER_SCAN = 500;

type BellDb = Pick<PrismaClient, 'notification' | 'tenantNotificationSettings' | 'notificationPreference'>;

export interface AutomationBellEntry {
    userId: string;
    title: string;
    body: string;
    linkUrl: string | null;
    workItemId?: string | null;
    pageId?: string | null;
    /** Unique per notice and person: a re-run of the same execution writes no second row. */
    dedupeKey: string;
}

/** Write one type's bells, after asking which recipients the type may ring. */
export async function createAutomationNotifications(
    db: BellDb,
    tenantId: string,
    type: AutomationNotificationType & NotificationType,
    entries: readonly AutomationBellEntry[],
): Promise<{ created: number; written: string[] }> {
    if (entries.length === 0) return { created: 0, written: [] };
    const enabled = await isInAppTypeEnabled(db, tenantId, type, entries.map((e) => e.userId));
    const rows = entries
        .filter((e) => enabled.has(e.userId))
        .map((e) => ({
            tenantId,
            userId: e.userId,
            type,
            title: e.title,
            body: e.body,
            linkUrl: e.linkUrl,
            workItemId: e.workItemId ?? null,
            pageId: e.pageId ?? null,
            dedupeKey: e.dedupeKey,
        }));
    if (rows.length === 0) return { created: 0, written: [] };
    const result = await db.notification.createMany({ data: rows, skipDuplicates: true });
    const written: string[] = [];
    if (result.count > 0) {
        const inserted = await insertedNotificationIds(db, tenantId, rows.map((r) => r.dedupeKey));
        for (const row of rows) if (inserted.get(row.dedupeKey)) written.push(row.userId);
        recordNotice(db, tenantId, ...notificationNotices(written));
    }
    return { created: result.count, written };
}

/**
 * The ACTIVE members who hold `automations.manage`, most senior first, at
 * most `AUTOMATION_MANAGERS_NOTIFIED` (decisions 622, 623 and 631).
 */
export async function automationManagers(db: PrismaTx, tenantId: string): Promise<string[]> {
    const memberships = await db.tenantMembership.findMany({
        where: { tenantId, status: 'ACTIVE' },
        orderBy: [{ role: 'asc' }, { userId: 'asc' }],
        take: MANAGER_SCAN,
        select: { userId: true, role: true, customRole: { select: { grantsJson: true, baseRole: true } } },
    });
    return memberships
        .filter((m) => permissionsForMembership(m).automations?.manage === true)
        .slice(0, AUTOMATION_MANAGERS_NOTIFIED)
        .map((m) => m.userId);
}

/** One rule's bell to the holders of `automations.manage`. */
export async function ringAutomationManagers(
    db: PrismaTx,
    tenantId: string,
    type: 'AUTOMATION_RULE_HELD' | 'AUTOMATION_LIMIT_REACHED' | 'AUTOMATION_AUTHOR_LEFT',
    notice: { body: string; linkUrl: string | null; dedupe: string },
): Promise<{ created: number; written: string[] }> {
    const managers = await automationManagers(db, tenantId);
    return createAutomationNotifications(
        db,
        tenantId,
        type,
        managers.map((userId) => ({
            userId,
            title: AUTOMATION_NOTIFICATION_COPY[type].title,
            body: notice.body,
            linkUrl: notice.linkUrl,
            dedupeKey: `${tenantId}:${type}:${notice.dedupe}:${userId}`,
        })),
    );
}
