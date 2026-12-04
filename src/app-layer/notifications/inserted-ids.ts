/**
 * The real `Notification.id` of rows just written by `createMany` (#5305).
 *
 * The bell helpers insert through `createMany({ skipDuplicates: true })`,
 * which returns a count and no ids. `dedupeKey` is unique across the table,
 * so one bounded read by key says which rows this write inserted: the review
 * and timesheet writers use it to know which people their bell reached (and
 * so whom their immediate email may follow). Until 4.3a it also gave each
 * pushed bell event its row id; the bell now hears a content-free change
 * notice instead (decision 426).
 *
 * Best-effort: the row is already written. A failed read returns an empty map.
 */
import type { PrismaClient } from '@prisma/client';
import { logger } from '@/lib/observability/logger';

export async function insertedNotificationIds(
    db: Pick<PrismaClient, 'notification'>,
    tenantId: string,
    dedupeKeys: readonly string[],
): Promise<Map<string, { id: string; createdAt: Date }>> {
    const out = new Map<string, { id: string; createdAt: Date }>();
    if (dedupeKeys.length === 0) return out;
    try {
        const rows = await db.notification.findMany({
            where: { tenantId, dedupeKey: { in: [...dedupeKeys] } },
            select: { id: true, dedupeKey: true, createdAt: true },
            take: dedupeKeys.length,
        });
        for (const r of rows) {
            if (r.dedupeKey) out.set(r.dedupeKey, { id: r.id, createdAt: r.createdAt });
        }
    } catch (err) {
        logger.warn('notification push skipped: could not read the inserted ids', {
            component: 'notifications',
            tenantId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
    return out;
}
