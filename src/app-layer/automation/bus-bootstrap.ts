/**
 * Bus ↔ BullMQ wiring (sub-phase 5.1a).
 *
 * `installAutomationBusDispatcher(tier)` runs once at process startup (`'web'`
 * from `src/instrumentation-node.ts`, `'worker'` from `scripts/worker.ts`) and
 * swaps the bus's no-op dispatcher for one that enqueues an
 * `automation-event-dispatch` job per event. Both tiers install the same
 * dispatcher: Islestone has no dormant rules to hold back, so inflect's
 * web-tier switch is not taken (the map's "Not taken").
 *
 * Kept out of `automation-bus.ts` so the bus has no dependency on the queue:
 * the barrel every usecase imports never reaches BullMQ. Only the Node
 * startup paths and the tests import this module.
 *
 * Idempotent: a repeated call overwrites the dispatcher, which holds no
 * in-flight state.
 *
 * Copied from inflect-compliance `src/app-layer/automation/bus-bootstrap.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): the web-tier switch
 * and its dispatcher removed; the actor type serialised.
 */
import { logger } from '@/lib/observability/logger';

import { enqueue } from '../jobs/queue';
import type { AutomationEventDispatchPayload } from '../jobs/types';
import { getAutomationBus, type AutomationDispatcher } from './automation-bus';
import type { AutomationDomainEvent } from './event-contracts';

/** Serialise an event into a BullMQ-safe payload; `emittedAt` becomes an ISO string. */
export function toDispatchPayload(event: AutomationDomainEvent): AutomationEventDispatchPayload {
    return {
        tenantId: event.tenantId,
        event: {
            event: event.event,
            tenantId: event.tenantId,
            entityType: event.entityType,
            entityId: event.entityId,
            actorUserId: event.actorUserId,
            actorType: event.actorType,
            emittedAt: event.emittedAt.toISOString(),
            stableKey: event.stableKey,
            data: event.data as unknown as Record<string, unknown>,
        },
    };
}

/** The BullMQ-backed dispatcher: one `automation-event-dispatch` job per event. */
export const bullmqAutomationDispatcher: AutomationDispatcher = async (event) => {
    try {
        await enqueue('automation-event-dispatch', toDispatchPayload(event));
    } catch (err) {
        // The bus swallows a dispatcher's error; this is the breadcrumb that
        // says the enqueue itself failed.
        logger.error('automation-bus.enqueue_failed', {
            component: 'bus-bootstrap',
            event: event.event,
            error: err instanceof Error ? err.message : String(err),
        });
        throw err;
    }
};

export type AutomationBusTier = 'web' | 'worker';

let installed = false;

/** Wire the bus to enqueue one dispatch job per event. Safe to call more than once. */
export function installAutomationBusDispatcher(tier: AutomationBusTier): void {
    getAutomationBus().setDispatcher(bullmqAutomationDispatcher);
    if (!installed) {
        logger.info('automation-bus.dispatcher_installed', { component: 'bus-bootstrap', backend: 'bullmq', tier });
        installed = true;
    }
}
