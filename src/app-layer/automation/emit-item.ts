/**
 * One call for a work item's automation event (sub-phase 5.1a; the map's
 * "The event contract" and rule 6). The event's `stableKey` is the item's id
 * and the version the write produced, so each write is one event and a
 * repeated event (a retried job) is the same event; the data carries the
 * item's project, team and that version beside the event's own ids.
 *
 * Inside a transaction pass `db` (the event waits for the commit); after the
 * commit leave it out. Never throws.
 */
import type { RequestContext } from '../types';
import type { AutomationEventDataMap, EmitAutomationEvent, WorkItemEventBase } from './event-contracts';
import { emitAutomationEvent } from './index';

/** The events whose data extends `WorkItemEventBase`. */
export type WorkItemEventName = {
    [E in keyof AutomationEventDataMap]: AutomationEventDataMap[E] extends WorkItemEventBase ? E : never;
}[keyof AutomationEventDataMap];

export interface ItemRef {
    id: string;
    projectId: string;
    teamId: string;
}

export async function emitWorkItemEvent<E extends WorkItemEventName>(
    ctx: RequestContext,
    event: E,
    item: ItemRef,
    version: number,
    extra: Omit<AutomationEventDataMap[E], keyof WorkItemEventBase>,
    db?: unknown,
    /** A key other than the version's, for a write that does not bump it (a delete, a restore). */
    stableKey?: string,
): Promise<void> {
    const input = {
        event,
        entityType: 'WorkItem',
        entityId: item.id,
        stableKey: stableKey ?? `${item.id}:v${version}`,
        ...(ctx.userId ? { actorUserId: ctx.userId } : {}),
        data: { projectId: item.projectId, teamId: item.teamId, version, ...extra },
    } as unknown as EmitAutomationEvent;
    await emitAutomationEvent(ctx, input, db);
}
