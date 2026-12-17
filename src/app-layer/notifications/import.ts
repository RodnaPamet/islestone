/**
 * The import's bells (sub-phase 5.5a; docs/imports.md, "When it ends"; owner
 * decision 734): one `IMPORT_COMPLETED` (or `IMPORT_FAILED`) to the person who
 * started the import and one to whoever resumed it last, in-app only
 * (`IN_APP_ONLY_TYPES` and the preference CHECK), each asked of the person's
 * preference first. Nothing else of an import rings: no assignment, watch or
 * due bell, no email. The body names the counts and the failure's code, never
 * a source value.
 *
 * Written fresh for Islestone.
 */
import type { RequestContext } from '../types';
import { runInTenantContext } from '@/lib/db-context';
import { notificationNotices, recordNotice } from '@/lib/live/collector';
import { logger } from '@/lib/observability/logger';

import { isInAppTypeEnabled } from './settings';
import { resolveTenantSlugForLinks, tenantPageLink } from './tenant-link';

export const IMPORT_NOTIFICATION_COPY = {
    IMPORT_COMPLETED: { title: 'Your import has finished' },
    IMPORT_FAILED: { title: 'Your import has stopped with a failure' },
} as const;

export function importCompletedBody(created: number, updated: number, refused: number): string {
    const parts = [`${created} work item${created === 1 ? '' : 's'} created`];
    if (updated > 0) parts.push(`${updated} updated`);
    if (refused > 0) parts.push(`${refused} refused`);
    return `The import finished: ${parts.join(', ')}. Open it in Settings → Import for the details.`;
}

export function importFailedBody(code: string): string {
    return `The import stopped (${code}). Open it in Settings → Import to see what it wrote and to resume it.`;
}

/**
 * After the chunk that ended the import commits: the bells. `ctx` is the
 * acting person's context (the chain's). Never throws.
 */
export async function createImportEndedNotifications(
    ctx: RequestContext,
    t: { importId: string; userIds: readonly string[]; outcome: { kind: 'COMPLETED'; created: number; updated: number; refused: number } | { kind: 'FAILED'; code: string } },
): Promise<void> {
    const type = t.outcome.kind === 'COMPLETED' ? ('IMPORT_COMPLETED' as const) : ('IMPORT_FAILED' as const);
    const people = [...new Set(t.userIds)];
    if (people.length === 0) return;
    try {
        await runInTenantContext(ctx, async (db) => {
            const enabled = await isInAppTypeEnabled(db, ctx.tenantId, type, people);
            const slug = await resolveTenantSlugForLinks(db, ctx);
            const body = t.outcome.kind === 'COMPLETED' ? importCompletedBody(t.outcome.created, t.outcome.updated, t.outcome.refused) : importFailedBody(t.outcome.code);
            const rows = people
                .filter((userId) => enabled.has(userId))
                .map((userId) => ({
                    tenantId: ctx.tenantId,
                    userId,
                    type,
                    title: IMPORT_NOTIFICATION_COPY[type].title,
                    body,
                    linkUrl: tenantPageLink(slug, `/settings/import/${t.importId}`),
                    workItemId: null,
                    // One per import and outcome; a failure resumed and failing again rings again by its code.
                    dedupeKey: `${ctx.tenantId}:${type}:${t.importId}:${t.outcome.kind === 'FAILED' ? `${t.outcome.code}:${Date.now()}` : 'done'}`,
                }));
            if (rows.length === 0) return;
            const result = await db.notification.createMany({ data: rows, skipDuplicates: true });
            if (result.count > 0) recordNotice(db, ctx.tenantId, ...notificationNotices(rows.map((r) => r.userId)));
        });
    } catch (err) {
        logger.warn('failed to create import notifications', { component: 'notifications', error: err instanceof Error ? err.message : String(err) });
    }
}
