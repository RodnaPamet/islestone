/**
 * The automation engine's emit seam and contracts (sub-phase 5.1a;
 * docs/porting/maps/5.1.md, "The event contract" and rule 1).
 *
 * `emitAutomationEvent(ctx, event, db?)` is the one call a usecase makes.
 * With `db`, the transaction it writes in: the event is RECORDED into that
 * transaction's collector (`src/lib/live/collector.ts`) and dispatched after
 * the commit, never after a rollback. Without it (the usecase has committed):
 * dispatched at once.
 *
 * Must not import `jobs/` or BullMQ: every usecase imports this barrel, and a
 * usecase importing the job graph would drag it into the request path. The
 * BullMQ dispatcher is `bus-bootstrap.ts`, installed by the app's and the
 * worker's startup; the executor (`action-executor.ts`) is never exported
 * here, because it imports the usecases that import this barrel.
 *
 * Copied from inflect-compliance `src/app-layer/automation/index.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): the compliance
 * re-exports and the `bus-bootstrap` re-export removed; the stub's exports
 * kept so its call sites compile unchanged; the collector seam added.
 */
import { deferAfterCommit } from '@/lib/live/collector';
import { logger } from '@/lib/observability/logger';

import type { RequestContext } from '../types';
import { getAutomationBus } from './automation-bus';
import type { EmitAutomationEvent } from './event-contracts';
import { isKnownAutomationEvent } from './events';

export type {
    AutomationDomainEvent,
    AutomationEventInput,
    AutomationEventDataMap,
    EmitAutomationEvent,
    IntakeRequestEventData,
    WorkItemCreatedData,
    WorkItemStateChangedData,
} from './event-contracts';
export type { AutomationEventName } from './events';
export { AUTOMATION_EVENT_NAMES, RESERVED_AUTOMATION_EVENTS, isKnownAutomationEvent } from './events';
export { getAutomationBus, resetAutomationBus } from './automation-bus';

/**
 * Emit an automation event. Inside a transaction pass its client as `db`: the
 * event is held until the commit (the map's rule 1). Never throws: an event
 * is never needed for the write's correctness, and its loss is logged.
 *
 *   await emitAutomationEvent(ctx, {
 *       event: 'WORK_ITEM_ASSIGNED',
 *       entityType: 'WorkItem',
 *       entityId: item.id,
 *       stableKey: `${item.id}:v${item.version}`,
 *       data: { projectId, teamId, version, fromAssigneeId, toAssigneeId },
 *   }, db);
 */
export async function emitAutomationEvent(ctx: RequestContext, event: EmitAutomationEvent, db?: unknown): Promise<void> {
    if (!isKnownAutomationEvent(event.event)) {
        logger.warn('automation event not in the catalogue dropped', { component: 'automation', event: event.event });
        return;
    }
    // Snapshot the context now: the caller's object may change before the commit.
    const frozen: RequestContext = { ...ctx };
    const dispatch = async () => {
        try {
            await getAutomationBus().emit(frozen, event);
        } catch (err) {
            logger.error('automation event not dispatched', {
                component: 'automation',
                event: event.event,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    };
    if (db !== undefined && deferAfterCommit(db, ctx.tenantId, dispatch)) return;
    await dispatch();
}
