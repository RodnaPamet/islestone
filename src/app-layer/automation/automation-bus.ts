/**
 * The automation event bus (sub-phase 5.1a; docs/porting/maps/5.1.md).
 *
 * In-process pub/sub between the usecases that emit and the dispatcher that
 * matches rules. Three responsibilities, in order:
 *
 *   1. Stamp what every event needs from the request context: the workspace,
 *      the actor and its type, the time, and, when an automation execution
 *      caused the event, the cascade it belongs to (`data.__automationChain`,
 *      decision 621). Producers never forge these.
 *   2. Fan the event out to in-process subscribers (wildcard and named),
 *      isolating handler errors so one cannot sink the emission.
 *   3. Hand off to a pluggable dispatcher: the BullMQ one
 *      (`bus-bootstrap.ts`) in the app and the worker, a no-op otherwise.
 *
 * Not here: recording inside a transaction (the barrel's
 * `emitAutomationEvent` defers to the transaction's collector, the map's
 * rule 1), rule matching (the dispatcher), BullMQ (the bootstrap).
 *
 * Copied from inflect-compliance `src/app-layer/automation/automation-bus.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): the singleton
 * renamed `__islestoneAutomationBus`; the agent-invoke depth stamp
 * generalised into `ctx.automation`'s chain mark; the actor type stamped; the
 * compliance examples replaced.
 */
import { logger } from '@/lib/observability/logger';

import type { RequestContext } from '../types';
import type { AutomationChainMark, AutomationDomainEvent, EmitAutomationEvent } from './event-contracts';
import type { AutomationEventName } from './events';

export type AutomationEventHandler = (event: AutomationDomainEvent) => void | Promise<void>;

/** Subscription handle: call to detach. */
export type Unsubscribe = () => void;

/** The async hand-off seam: the BullMQ dispatcher in a running process, a no-op until it is installed. */
export type AutomationDispatcher = (event: AutomationDomainEvent) => void | Promise<void>;

export interface AutomationBus {
    emit(ctx: RequestContext, event: EmitAutomationEvent): Promise<void>;
    subscribe(eventName: AutomationEventName | '*', handler: AutomationEventHandler): Unsubscribe;
    setDispatcher(dispatcher: AutomationDispatcher): void;
    /** Test-only: drop all subscribers and restore the default dispatcher. */
    reset(): void;
}

const defaultDispatcher: AutomationDispatcher = () => {
    // No-op until `installAutomationBusDispatcher` runs (the app's and the
    // worker's startup); a script or a test without it dispatches nothing.
};

/**
 * The cascade an event caused by `ctx` belongs to (decision 621): the
 * execution's root, the execution itself as the source, and one deeper.
 * Absent for every context no rule started, so a person's or a job's write
 * starts at depth 0.
 */
export function chainMarkFor(ctx: Pick<RequestContext, 'automation'>): AutomationChainMark | undefined {
    const mark = ctx.automation;
    if (!mark) return undefined;
    return { rootExecutionId: mark.rootExecutionId, sourceExecutionId: mark.executionId, depth: mark.depth + 1 };
}

/** The event as the bus hands it on, stamped from `ctx`. */
export function stampAutomationEvent(ctx: RequestContext, input: EmitAutomationEvent, now: Date = new Date()): AutomationDomainEvent {
    const chain = chainMarkFor(ctx);
    return {
        ...input,
        // Tenant ownership is non-forgeable: always from ctx.
        tenantId: ctx.tenantId,
        actorUserId: input.actorUserId ?? ctx.userId ?? null,
        actorType: ctx.actorType ?? 'USER',
        emittedAt: now,
        data: chain ? { ...input.data, __automationChain: chain } : input.data,
    } as AutomationDomainEvent;
}

function createAutomationBus(): AutomationBus {
    const subscribers = new Map<string, Set<AutomationEventHandler>>();
    let dispatcher: AutomationDispatcher = defaultDispatcher;

    async function runHandler(handler: AutomationEventHandler, event: AutomationDomainEvent): Promise<void> {
        try {
            await handler(event);
        } catch (err) {
            // A handler's error must never block the emission or another
            // handler; the dispatcher owns the execution rows.
            logger.error('automation-bus.handler_failed', {
                component: 'automation-bus',
                event: event.event,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    return {
        async emit(ctx, input) {
            const event = stampAutomationEvent(ctx, input);
            logger.debug('automation-bus.emit', { component: 'automation-bus', event: event.event, entityId: event.entityId });
            const handlers: AutomationEventHandler[] = [...(subscribers.get(event.event) ?? []), ...(subscribers.get('*') ?? [])];
            await Promise.all(handlers.map((h) => runHandler(h, event)));
            try {
                await dispatcher(event);
            } catch (err) {
                logger.error('automation-bus.dispatcher_failed', {
                    component: 'automation-bus',
                    event: event.event,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        },

        subscribe(eventName, handler) {
            const set = subscribers.get(eventName) ?? new Set();
            set.add(handler);
            subscribers.set(eventName, set);
            return () => {
                const s = subscribers.get(eventName);
                if (!s) return;
                s.delete(handler);
                if (s.size === 0) subscribers.delete(eventName);
            };
        },

        setDispatcher(d) {
            dispatcher = d;
        },

        reset() {
            subscribers.clear();
            dispatcher = defaultDispatcher;
        },
    };
}

// ─── Process-wide singleton ────────────────────────────────────────────
//
// ON `globalThis`, NOT in a module-level `let`. Next.js bundles
// `instrumentation.ts` and the route handlers into DIFFERENT module instances
// of this file, so a module-level singleton gave the startup hook (which
// installs the BullMQ dispatcher) one bus and every route handler another,
// whose dispatcher was still the no-op default: every event emitted from a
// web request (a work item created on the Work items page, a comment added
// through the API) would enqueue nothing and no rule would ever fire. The
// worker is unaffected (esbuild bundles it as one graph). `globalThis` is the
// process, which both instances share, as the BullMQ queue in `jobs/queue.ts`
// already relies on.
//
// A Jest test file runs in its own global, so tests stay isolated.

const globalForBus = globalThis as unknown as { __islestoneAutomationBus?: AutomationBus };

export function getAutomationBus(): AutomationBus {
    if (!globalForBus.__islestoneAutomationBus) {
        globalForBus.__islestoneAutomationBus = createAutomationBus();
    }
    return globalForBus.__islestoneAutomationBus;
}

/** Test-only: wipe the singleton's subscribers and dispatcher. */
export function resetAutomationBus(): void {
    globalForBus.__islestoneAutomationBus?.reset();
}
