/**
 * The webhook delivery engine (sub-phase 5.2c; docs/porting/maps/5.2.md,
 * "The engine", "Retries and holds" and rules 15 to 19 and 27; ADR 0020;
 * owner decisions 654 to 657). Every write here is the workspace's system
 * user's (decision 653).
 *
 *   - **Queued after the commit** (rule 18). `queueWebhookDeliveriesForEvent`
 *     runs in the `automation-event-dispatch` job, after the event's
 *     transaction committed: the workspace's webhooks that are On and listen
 *     to the event, of its scope (a project's webhook hears only its
 *     project's events), one row each with `createMany({ skipDuplicates })`
 *     on the deterministic id (`computeDeliveryId`), so a re-dispatched event
 *     queues nothing twice. A held webhook's event is counted and not queued.
 *     A rolled-back write sends nothing: it never reaches the job.
 *   - **The names** (decision 654, rule 27). For an event about a work item
 *     or one of its comments, the item's title, its status's name and its
 *     project's key are read ONCE per event, after the commit, and serve every
 *     webhook the event reaches; they are stored only in the encrypted payload
 *     and never logged. A purged item's are `null`.
 *   - **An attempt** (`attemptWebhookDelivery`, the `webhook-delivery` job):
 *     the row claimed under a lease (at most four in flight per webhook, more
 *     wait), POSTed through `safeFetch` (`events/webhook-send.ts`), the attempt
 *     recorded, then settled: SUCCEEDED, PENDING again with the next attempt's
 *     time, or FAILED. Signed with the current secret, and the previous one
 *     while "Replace secret"'s 24 hours run (decision 655).
 *   - **Retries** (decision 656): eight attempts over about 22 hours on a
 *     network failure, a timeout, 408, 425, 429 or 5xx (`src/lib/webhooks/retry.ts`).
 *   - **Holds** (decision 656): a final failure counts toward the webhook's
 *     run of failures ("Send test" does not); only failing for 3 days with at
 *     least 20 deliveries holds it `REPEATED_FAILURES`, a refused URL holds it
 *     at once `URL_REFUSED`, and an archived project's webhook is held
 *     `PROJECT_ARCHIVED` at its next event; each with one `WEBHOOK_HELD`
 *     audit entry and the bell to the holders of `integrations.manage`.
 *   - **The sweep** (`sweepWebhookDeliveries`, every 5 minutes): a lapsed
 *     lease's attempt is recorded `TIMED_OUT` and the delivery tried again,
 *     a due delivery whose job is missing is queued again, and due holds are
 *     put on.
 *   - **The purge** (`purgeWebhookDeliveries`, 03:45 UTC): deliveries past the
 *     30 days (decision 657), counts-only `WEBHOOK_DELIVERIES_PURGED`.
 *   - **A delivery to a named webhook** (`queueDeliveryToWebhook`): "Send
 *     test" now, and the seam 5.1d's "Call webhook" action queues through
 *     (decision 659: cause `AUTOMATION`, the execution's id).
 *
 * A delivery never emits an automation event (rule 18). No order is promised
 * (rule 19): each payload carries the entity's version and `occurredAt`.
 * Logs carry ids, codes, hosts and statuses only.
 *
 * Written fresh for Islestone (inflect-compliance has no outbound webhook
 * subscription or delivery log); the audit stream's retry rule read as the
 * pattern.
 */
import type { WebhookDeliveryCause, WebhookDeliveryFailure, WebhookHold } from '@prisma/client';

import { buildDeliveryHeaders, computeDeliveryId } from '../events/webhook-headers';
import { logEvent } from '../events/audit';
import { sendWebhookRequest, type WebhookSendResult } from '../events/webhook-send';
import { buildTenantSystemJobContext } from '../context-system';
import { itemIdOfEvent } from '../automation/engine';
import { enqueue } from '../jobs/queue';
import { scheduledJobId } from '../jobs/fan-out';
import type { AutomationEventDispatchPayload, SerializedAutomationEvent } from '../jobs/types';
import { createWebhookHeldNotifications } from '../notifications/webhook';
import { resolveTenantSlugForLinks } from '../notifications/tenant-link';
import { WebhookRepository, type DeliveryInsert } from '../repositories/WebhookRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { serializeWebhookPayload, webhookActorOf, type WebhookActor, type WebhookWorkItemNames } from '@/lib/api/v1/serialize';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';
import { isTenantSystemUserId } from '@/lib/tenant-system-user';
import { isWebhookEvent, publicEventName } from '@/lib/webhooks/events';
import { retryDelayMs, verdictOfFailure, verdictOfStatus, WEBHOOK_MAX_ATTEMPTS, type AttemptVerdict } from '@/lib/webhooks/retry';
import { signatureHeader } from '@/lib/webhooks/standard-signature';
import { WEBHOOK_LIMITS } from '@/lib/webhooks/types';

/** A claimed attempt's lease: the ten seconds, and room for the settle. */
export const WEBHOOK_LEASE_MS = 2 * 60_000;
/** A delivery held back by the four-in-flight rule waits this long. */
export const WEBHOOK_IN_FLIGHT_WAIT_MS = 30_000;
/** The sweep leaves a due delivery this long to its own job first. */
export const WEBHOOK_SWEEP_GRACE_MS = 60_000;
/** Deliveries the sweep takes per workspace and kind in one pass. */
const SWEEP_PAGE = 500;
const PURGE_PAGE = 1_000;
const PURGE_PAGES_PER_RUN = 100;
const DAY_MS = 86_400_000;

// ─── Helpers ─────────────────────────────────────────────────────────

function hostOf(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return 'unknown';
    }
}

async function systemContext(tenantId: string, job: string): Promise<RequestContext> {
    return buildTenantSystemJobContext({ tenantId, job });
}

/** Queue the attempt job of each delivery at its time (after the commit). Never throws. */
export async function enqueueDeliveryAttempts(tenantId: string, rows: ReadonlyArray<{ id: string; nextAttemptAt: Date | null }>, now: Date = new Date()): Promise<void> {
    for (const row of rows) {
        const at = row.nextAttemptAt ?? now;
        try {
            // guardrail-allow: n+1 — one enqueue per delivery, at most 25 an event (the webhook cap).
            await enqueue('webhook-delivery', { tenantId, deliveryId: row.id }, { jobId: scheduledJobId('webhook-delivery', row.id, at.getTime()), delay: Math.max(0, at.getTime() - now.getTime()) });
        } catch (err) {
            // The sweep queues a due delivery whose job is missing.
            logger.warn('webhook delivery enqueue failed', { component: 'webhooks', deliveryId: row.id, error: err instanceof Error ? err.message : String(err) });
        }
    }
}

/** One item's names, read once for every webhook an event reaches (decision 654). */
async function readItemNames(db: PrismaTx, ctx: RequestContext, itemId: string): Promise<WebhookWorkItemNames> {
    const row = await WorkItemRepository.namesForDeliveryIncludingDeleted(db, ctx, itemId);
    if (!row) return { id: itemId, key: null, version: null, title: null, statusName: null, projectKey: null };
    return {
        id: row.id,
        key: `${row.project.keyPrefix}-${row.number}`,
        version: row.version,
        title: row.title,
        statusName: row.state?.name ?? null,
        projectKey: row.project.keyPrefix,
    };
}

function eventProjectId(event: SerializedAutomationEvent): string | null {
    const p = event.data.projectId;
    return typeof p === 'string' ? p : null;
}

/** The body of one delivery, through the public serializer. */
export function deliveryBody(input: {
    deliveryKey: string;
    eventName: string;
    occurredAt: Date;
    workspaceSlug: string | null;
    actor: WebhookActor;
    data: Readonly<Record<string, unknown>>;
    workItem?: WebhookWorkItemNames | null;
}): string {
    return JSON.stringify(
        serializeWebhookPayload({
            deliveryKey: input.deliveryKey,
            type: publicEventName(input.eventName),
            occurredAt: input.occurredAt,
            workspaceSlug: input.workspaceSlug,
            actor: input.actor,
            data: input.data,
            workItem: input.workItem,
        }),
    );
}

// ─── Holds ───────────────────────────────────────────────────────────

export interface HeldWebhook {
    webhookId: string;
    name: string;
    host: string;
    reason: WebhookHold;
    heldAt: Date;
}

/** Put one webhook on hold in `db`, audited as the system user; the hold to ring after the commit, or null. */
async function holdInTx(db: PrismaTx, ctx: RequestContext, webhookId: string, reason: WebhookHold, now: Date): Promise<HeldWebhook | null> {
    if (!(await WebhookRepository.hold(db, ctx.tenantId, webhookId, reason, now))) return null;
    const row = await WebhookRepository.getById(db, ctx.tenantId, webhookId);
    if (!row) return null;
    await logEvent(db, ctx, {
        action: 'WEBHOOK_HELD',
        entityType: 'Webhook',
        entityId: webhookId,
        details: `A webhook was put on hold (${reason})`,
        detailsJson: { category: 'status_change', entityName: 'Webhook', fromStatus: 'ENABLED', toStatus: 'HELD', reason },
        metadata: { reason, host: row.urlHost, consecutiveFailures: row.consecutiveFailures },
    });
    return { webhookId, name: row.name, host: row.urlHost, reason, heldAt: now };
}

/** Ring the holders of `integrations.manage` for each hold. Never throws. */
async function ringHolds(ctx: RequestContext, holds: readonly HeldWebhook[]): Promise<void> {
    if (holds.length === 0) return;
    try {
        await runInTenantContext(ctx, async (db) => {
            const slug = await resolveTenantSlugForLinks(db, ctx);
            for (const h of holds) {
                // guardrail-allow: n+1 — one hold's bells at a time, at most the webhooks held in one pass (25 a workspace).
                await createWebhookHeldNotifications(db, ctx.tenantId, { ...h, tenantSlug: slug });
            }
        });
    } catch (err) {
        logger.warn('webhook held notification failed', { component: 'webhooks', error: err instanceof Error ? err.message : String(err) });
    }
    for (const h of holds) logger.info('webhook put on hold', { component: 'webhooks', webhookId: h.webhookId, host: h.host, reason: h.reason });
}

// ─── Queueing an event's deliveries ──────────────────────────────────

export interface QueueResult {
    queued: number;
    /** Webhooks on hold that heard the event (counted, not queued). */
    heldCounted: number;
}

/**
 * One committed event's deliveries (rule 18). A re-dispatch for one rule
 * ("Run again", "Run now") queues none: it is the same event, already sent.
 */
export async function queueWebhookDeliveriesForEvent(payload: AutomationEventDispatchPayload, now: Date = new Date()): Promise<QueueResult> {
    const event = payload.event;
    if (payload.targetRuleId !== undefined || payload.triggeredBy === 'MANUAL') return { queued: 0, heldCounted: 0 };
    if (event.tenantId !== payload.tenantId || !isWebhookEvent(event.event)) return { queued: 0, heldCounted: 0 };
    const ctx = await systemContext(payload.tenantId, 'webhook-dispatch');
    const projectId = eventProjectId(event);
    const out = await runInTenantContext(ctx, async (db) => {
        const listening = await WebhookRepository.listListening(db, ctx.tenantId, event.event, projectId);
        if (listening.length === 0) return { inserted: [], held: [] as HeldWebhook[], heldCounted: 0 };
        const holds: HeldWebhook[] = [];
        const live: typeof listening = [];
        const alreadyHeld: string[] = [];
        for (const w of listening) {
            if (w.heldAt) {
                alreadyHeld.push(w.id);
                continue;
            }
            // A project's webhook whose project is archived (or gone) is held, not sent to.
            if (w.projectId && (!w.project || w.project.archivedAt || w.project.deletedAt)) {
                // guardrail-allow: n+1 — at most the workspace's 25 webhooks, each held once.
                const h = await holdInTx(db, ctx, w.id, 'PROJECT_ARCHIVED', now);
                if (h) holds.push(h);
                alreadyHeld.push(w.id);
                continue;
            }
            live.push(w);
        }
        await WebhookRepository.countHeldEvents(db, ctx.tenantId, alreadyHeld);
        if (live.length === 0) return { inserted: [], held: holds, heldCounted: alreadyHeld.length };
        const itemId = itemIdOfEvent(event);
        const workItem = itemId ? await readItemNames(db, ctx, itemId) : undefined;
        const slug = await resolveTenantSlugForLinks(db, ctx);
        const occurredAt = new Date(event.emittedAt);
        const actor = webhookActorOf(event.actorType, event.actorUserId, isTenantSystemUserId);
        const rows: DeliveryInsert[] = live.map((w) => {
            const deliveryKey = computeDeliveryId({ tenantId: ctx.tenantId, webhookId: w.id, eventKey: `${event.event}:${event.stableKey}` });
            return {
                webhookId: w.id,
                cause: 'EVENT',
                eventName: event.event,
                entityType: event.entityType,
                entityId: event.entityId,
                executionId: null,
                idempotencyKey: deliveryKey,
                payloadJson: deliveryBody({ deliveryKey, eventName: event.event, occurredAt, workspaceSlug: slug, actor, data: event.data, workItem }),
                occurredAt,
                nextAttemptAt: now,
            };
        });
        const inserted = await WebhookRepository.insertDeliveries(db, ctx.tenantId, rows);
        return { inserted, held: holds, heldCounted: alreadyHeld.length };
    });
    await enqueueDeliveryAttempts(payload.tenantId, out.inserted, now);
    await ringHolds(ctx, out.held);
    return { queued: out.inserted.length, heldCounted: out.heldCounted };
}

// ─── A delivery to a named webhook ("Send test"; 5.1d's seam) ───────

export interface NamedDelivery {
    cause: Extract<WebhookDeliveryCause, 'TEST' | 'AUTOMATION'>;
    /** The catalogue's name, or `WEBHOOK_TEST` for "Send test". */
    eventName: string;
    /** Unique for this delivery's cause: a test's own id, an execution's id (5.1d). */
    eventKey: string;
    entityType: string | null;
    entityId: string | null;
    executionId: string | null;
    actor: WebhookActor;
    data: Readonly<Record<string, unknown>>;
    /** For an event about a work item: its id, whose names are read now (decision 654). */
    workItemId?: string | null;
}

/**
 * Queue one delivery to one webhook in the caller's transaction, as the
 * workspace's system user's write: the row, its payload through the
 * serializer. Answers the row to enqueue after the commit, or null when the
 * same delivery was already queued. The caller checks the webhook is On.
 */
export async function insertNamedDeliveryInTx(db: PrismaTx, ctx: RequestContext, webhookId: string, spec: NamedDelivery, now: Date): Promise<{ id: string; nextAttemptAt: Date | null } | null> {
    const deliveryKey = computeDeliveryId({ tenantId: ctx.tenantId, webhookId, eventKey: `${spec.cause}:${spec.eventKey}` });
    const workItem = spec.workItemId ? await readItemNames(db, ctx, spec.workItemId) : undefined;
    const slug = await resolveTenantSlugForLinks(db, ctx);
    const [row] = await WebhookRepository.insertDeliveries(db, ctx.tenantId, [
        {
            webhookId,
            cause: spec.cause,
            eventName: spec.eventName,
            entityType: spec.entityType,
            entityId: spec.entityId,
            executionId: spec.executionId,
            idempotencyKey: deliveryKey,
            payloadJson: deliveryBody({ deliveryKey, eventName: spec.eventName, occurredAt: now, workspaceSlug: slug, actor: spec.actor, data: spec.data, workItem }),
            occurredAt: now,
            nextAttemptAt: now,
        },
    ]);
    return row ?? null;
}

/**
 * Queue one delivery to a named webhook of the workspace, in a transaction of
 * its own (5.1d's "Call webhook" queues through here, decision 659). A webhook
 * that is not On, held or deleted is refused by name; nothing is queued. With
 * `scope`, a project's webhook takes only that project's events (5.1d): one
 * whose project is not the event's is refused `WEBHOOK_OUT_OF_SCOPE`, so a
 * webhook moved to another project after a rule named it hears nothing of the
 * old one.
 */
export async function queueDeliveryToWebhook(
    tenantId: string,
    webhookId: string,
    spec: NamedDelivery,
    now: Date = new Date(),
    scope?: { projectId: string | null },
): Promise<{ queued: true; deliveryId: string | null } | { queued: false; reason: 'WEBHOOK_NOT_FOUND' | 'WEBHOOK_OFF' | 'WEBHOOK_HELD' | 'WEBHOOK_OUT_OF_SCOPE' }> {
    const ctx = await systemContext(tenantId, 'webhook-dispatch');
    const out = await runInTenantContext(ctx, async (db) => {
        const w = await WebhookRepository.getById(db, tenantId, webhookId);
        if (!w || w.deletedAt) return { queued: false as const, reason: 'WEBHOOK_NOT_FOUND' as const };
        if (w.status !== 'ENABLED') return { queued: false as const, reason: 'WEBHOOK_OFF' as const };
        if (w.heldAt) return { queued: false as const, reason: 'WEBHOOK_HELD' as const };
        if (scope && w.projectId && w.projectId !== scope.projectId) return { queued: false as const, reason: 'WEBHOOK_OUT_OF_SCOPE' as const };
        const row = await insertNamedDeliveryInTx(db, ctx, webhookId, spec, now);
        return { queued: true as const, row };
    });
    if (!out.queued) return out;
    if (out.row) await enqueueDeliveryAttempts(tenantId, [out.row], now);
    return { queued: true, deliveryId: out.row?.id ?? null };
}

// ─── One attempt ─────────────────────────────────────────────────────

export type AttemptOutcome =
    | { kind: 'gone' }
    | { kind: 'not-due'; status: string }
    | { kind: 'cancelled'; code: WebhookDeliveryFailure }
    | { kind: 'deferred'; at: Date }
    | { kind: 'settled'; status: 'SUCCEEDED' | 'FAILED' | 'PENDING'; attempt: number; httpStatus: number | null; failureCode: WebhookDeliveryFailure | null; nextAttemptAt: Date | null; held: WebhookHold | null }
    | { kind: 'lost' };

export interface AttemptDeps {
    now?: () => Date;
    random?: () => number;
}

/** What a settle writes for an attempt's verdict. */
interface SettlePlan {
    status: 'SUCCEEDED' | 'FAILED' | 'PENDING';
    failureCode: WebhookDeliveryFailure | null;
    nextAttemptAt: Date | null;
}

export function planSettle(verdict: AttemptVerdict, attempt: number, now: Date, random: number, retryAfterMs: number | null): SettlePlan {
    if (verdict.kind === 'SUCCEEDED') return { status: 'SUCCEEDED', failureCode: null, nextAttemptAt: null };
    if (verdict.kind === 'FINAL') return { status: 'FAILED', failureCode: verdict.failure, nextAttemptAt: null };
    const delay = retryDelayMs(attempt, random, retryAfterMs);
    if (delay === null) return { status: 'FAILED', failureCode: attempt >= WEBHOOK_MAX_ATTEMPTS ? 'ATTEMPTS_EXHAUSTED' : verdict.failure, nextAttemptAt: null };
    return { status: 'PENDING', failureCode: null, nextAttemptAt: new Date(now.getTime() + delay) };
}

/**
 * Settle a claimed attempt in `db`: the attempt row, the delivery, the
 * webhook's counters and any hold. `null` when the row moved meanwhile.
 */
async function settleInTx(
    db: PrismaTx,
    ctx: RequestContext,
    d: { id: string; webhookId: string; cause: WebhookDeliveryCause },
    attempt: number,
    plan: SettlePlan,
    attemptRow: { httpStatus: number | null; elapsedMs: number | null; failureCode: WebhookDeliveryFailure | null },
    now: Date,
): Promise<{ held: HeldWebhook | null } | null> {
    await WebhookRepository.finishAttempt(db, ctx.tenantId, d.id, attempt, { finishedAt: now, ...attemptRow });
    const settled = await WebhookRepository.settle(db, ctx.tenantId, d.id, attempt, {
        status: plan.status,
        httpStatus: attemptRow.httpStatus,
        failureCode: plan.failureCode,
        nextAttemptAt: plan.nextAttemptAt,
        finishedAt: plan.status === 'PENDING' ? null : now,
    });
    if (!settled) return null;
    if (plan.status === 'SUCCEEDED') {
        await WebhookRepository.recordSuccess(db, ctx.tenantId, d.webhookId, now);
        return { held: null };
    }
    if (plan.status === 'PENDING') return { held: null };
    // A refused URL holds the webhook at once, a test's included: it holds until the URL changes.
    if (plan.failureCode === 'URL_REFUSED') return { held: await holdInTx(db, ctx, d.webhookId, 'URL_REFUSED', now) };
    // "Send test" is never counted toward a hold (the map's "Send test").
    if (d.cause === 'TEST') return { held: null };
    const counters = await WebhookRepository.recordFailure(db, ctx.tenantId, d.webhookId, now);
    if (
        counters &&
        counters.consecutiveFailures >= WEBHOOK_LIMITS.holdAfterFailures &&
        counters.failingSince &&
        now.getTime() - counters.failingSince.getTime() >= WEBHOOK_LIMITS.holdAfterDays * DAY_MS
    ) {
        return { held: await holdInTx(db, ctx, d.webhookId, 'REPEATED_FAILURES', now) };
    }
    return { held: null };
}

/** One attempt of one delivery (the `webhook-delivery` job). */
export async function attemptWebhookDelivery(input: { tenantId: string; deliveryId: string }, deps: AttemptDeps = {}): Promise<AttemptOutcome> {
    const clock = deps.now ?? (() => new Date());
    const random = deps.random ?? Math.random;
    const ctx = await systemContext(input.tenantId, 'webhook-delivery');
    const startAt = clock();
    const claim = await runInTenantContext(ctx, async (db) => {
        const d = await WebhookRepository.getForSend(db, ctx.tenantId, input.deliveryId);
        if (!d) return { kind: 'gone' as const };
        if (d.status !== 'PENDING') return { kind: 'not-due' as const, status: d.status };
        // A job early for its row (a duplicate, or the row deferred since) leaves it to its own time.
        if (d.nextAttemptAt && d.nextAttemptAt.getTime() > startAt.getTime() + 1_000) return { kind: 'not-due' as const, status: 'WAITING' };
        const w = d.webhook;
        const cancelCode: WebhookDeliveryFailure | null = w.deletedAt ? 'WEBHOOK_DELETED' : w.status !== 'ENABLED' ? 'WEBHOOK_OFF' : w.heldAt ? 'WEBHOOK_HELD' : null;
        if (cancelCode) {
            await WebhookRepository.cancel(db, ctx.tenantId, d.id, cancelCode, startAt);
            return { kind: 'cancelled' as const, code: cancelCode };
        }
        await WebhookRepository.lockForSend(db, ctx.tenantId, w.id);
        if ((await WebhookRepository.countSending(db, ctx.tenantId, w.id, startAt)) >= WEBHOOK_LIMITS.inFlightPerWebhook) {
            const at = new Date(startAt.getTime() + WEBHOOK_IN_FLIGHT_WAIT_MS);
            await WebhookRepository.defer(db, ctx.tenantId, d.id, at);
            return { kind: 'deferred' as const, at };
        }
        const attempt = d.attemptCount + 1;
        if (!(await WebhookRepository.claim(db, ctx.tenantId, d.id, attempt, new Date(startAt.getTime() + WEBHOOK_LEASE_MS)))) return { kind: 'lost' as const };
        await WebhookRepository.insertAttempt(db, ctx.tenantId, d.id, attempt, startAt);
        const secrets = [w.signingSecretEncrypted];
        if (w.previousSigningSecretEncrypted && w.previousSigningSecretEndsAt && w.previousSigningSecretEndsAt > startAt) secrets.push(w.previousSigningSecretEncrypted);
        return { kind: 'claimed' as const, attempt, delivery: { id: d.id, webhookId: w.id, cause: d.cause }, key: d.idempotencyKey, url: w.urlEncrypted, secrets, body: d.payloadJson };
    });
    if (claim.kind === 'gone' || claim.kind === 'not-due' || claim.kind === 'lost') return claim;
    if (claim.kind === 'cancelled') return claim;
    if (claim.kind === 'deferred') {
        await enqueueDeliveryAttempts(input.tenantId, [{ id: input.deliveryId, nextAttemptAt: claim.at }], startAt);
        return claim;
    }

    // A fresh timestamp and signature on every attempt (decision 658 for "Send again", the same here).
    const sentAt = clock();
    const timestamp = String(Math.floor(sentAt.getTime() / 1000));
    const headers = buildDeliveryHeaders({ deliveryId: claim.key, timestamp, signature: signatureHeader(claim.secrets, claim.key, timestamp, claim.body) });
    const started = performance.now();
    const result: WebhookSendResult = await sendWebhookRequest(claim.url, headers, claim.body, sentAt);
    const elapsedMs = Math.max(0, Math.round(performance.now() - started));
    const doneAt = clock();
    const verdict = result.kind === 'answered' ? verdictOfStatus(result.status) : verdictOfFailure(result.failure);
    const plan = planSettle(verdict, claim.attempt, doneAt, random(), result.kind === 'answered' ? result.retryAfterMs : null);
    const httpStatus = result.kind === 'answered' ? result.status : null;
    const attemptFailure: WebhookDeliveryFailure | null = verdict.kind === 'SUCCEEDED' ? null : verdict.failure;
    const settled = await runInTenantContext(ctx, (db) => settleInTx(db, ctx, claim.delivery, claim.attempt, plan, { httpStatus, elapsedMs, failureCode: attemptFailure }, doneAt));
    logger.info('webhook delivery attempt', {
        component: 'webhooks',
        deliveryId: input.deliveryId,
        webhookId: claim.delivery.webhookId,
        host: hostOf(claim.url),
        attempt: claim.attempt,
        httpStatus,
        failureCode: attemptFailure,
        outcome: plan.status,
        elapsedMs,
    });
    if (!settled) return { kind: 'lost' };
    if (plan.status === 'PENDING') await enqueueDeliveryAttempts(input.tenantId, [{ id: input.deliveryId, nextAttemptAt: plan.nextAttemptAt }], doneAt);
    if (settled.held) await ringHolds(ctx, [settled.held]);
    return { kind: 'settled', status: plan.status, attempt: claim.attempt, httpStatus, failureCode: plan.failureCode, nextAttemptAt: plan.nextAttemptAt, held: settled.held?.reason ?? null };
}

// ─── The sweep ───────────────────────────────────────────────────────

export interface WebhookSweepResult {
    tenants: number;
    requeued: number;
    leasesTakenBack: number;
    held: number;
}

async function tenantsToSweep(now: Date, tenantId: string | undefined): Promise<string[]> {
    return runWithoutRls({ reason: 'cross-tenant-sweep' }, async (db) => {
        const [due, lapsed, failing] = await Promise.all([
            db.webhookDelivery.groupBy({ by: ['tenantId'], where: { tenant: { deletedAt: null }, ...(tenantId ? { tenantId } : {}), status: 'PENDING', nextAttemptAt: { lte: new Date(now.getTime() - WEBHOOK_SWEEP_GRACE_MS) } } }),
            db.webhookDelivery.groupBy({ by: ['tenantId'], where: { tenant: { deletedAt: null }, ...(tenantId ? { tenantId } : {}), status: 'SENDING', leaseUntil: { lt: now } } }),
            db.webhook.groupBy({
                by: ['tenantId'],
                where: { tenant: { deletedAt: null }, ...(tenantId ? { tenantId } : {}), deletedAt: null, status: 'ENABLED', heldAt: null, consecutiveFailures: { gte: WEBHOOK_LIMITS.holdAfterFailures } },
            }),
        ]);
        return [...new Set([...due, ...lapsed, ...failing].map((r) => r.tenantId))].sort();
    });
}

/**
 * The 5-minute sweep: lapsed leases taken back (the attempt recorded
 * `TIMED_OUT`, the delivery tried again or failed when it was the eighth),
 * due deliveries whose job is missing queued again, and due holds put on.
 */
export async function sweepWebhookDeliveries(options: { tenantId?: string; now?: Date; random?: () => number } = {}): Promise<WebhookSweepResult> {
    const now = options.now ?? new Date();
    const random = options.random ?? Math.random;
    const result: WebhookSweepResult = { tenants: 0, requeued: 0, leasesTakenBack: 0, held: 0 };
    for (const tenantId of await tenantsToSweep(now, options.tenantId)) {
        const ctx = await systemContext(tenantId, 'webhook-delivery-sweep');
        const holds: HeldWebhook[] = [];
        const requeue: Array<{ id: string; nextAttemptAt: Date | null }> = [];
        const lapsed = await runInTenantContext(ctx, (db) => WebhookRepository.lapsedSending(db, tenantId, now, SWEEP_PAGE));
        for (const row of lapsed) {
            const d = await runInTenantContext(ctx, async (db) => {
                // guardrail-allow: n+1 — one lapsed lease at a time, at most SWEEP_PAGE, each its own settle.
                const full = await WebhookRepository.getForSend(db, tenantId, row.id);
                if (!full || full.status !== 'SENDING' || full.attemptCount !== row.attemptCount) return null;
                const plan = planSettle({ kind: 'RETRY', failure: 'TIMED_OUT' }, row.attemptCount, now, random(), null);
                const settled = await settleInTx(db, ctx, { id: row.id, webhookId: row.webhookId, cause: full.cause }, row.attemptCount, plan, { httpStatus: null, elapsedMs: null, failureCode: 'TIMED_OUT' }, now);
                return settled ? { plan, held: settled.held } : null;
            });
            if (!d) continue;
            result.leasesTakenBack += 1;
            if (d.plan.status === 'PENDING') requeue.push({ id: row.id, nextAttemptAt: d.plan.nextAttemptAt });
            if (d.held) holds.push(d.held);
        }
        const due = await runInTenantContext(ctx, (db) => WebhookRepository.dueBefore(db, tenantId, new Date(now.getTime() - WEBHOOK_SWEEP_GRACE_MS), SWEEP_PAGE));
        // A job id of its own per sweep run: a job that failed for good under the first id is never revived by it.
        for (const row of due) {
            try {
                // guardrail-allow: n+1 — one enqueue per due delivery, at most SWEEP_PAGE.
                await enqueue('webhook-delivery', { tenantId, deliveryId: row.id }, { jobId: scheduledJobId('webhook-delivery-sweep', row.id, Math.floor(now.getTime() / 60_000) * 60_000) });
                result.requeued += 1;
            } catch (err) {
                logger.warn('webhook sweep enqueue failed', { component: 'webhooks', deliveryId: row.id, error: err instanceof Error ? err.message : String(err) });
            }
        }
        await enqueueDeliveryAttempts(tenantId, requeue, now);
        result.requeued += requeue.length;
        const due3 = new Date(now.getTime() - WEBHOOK_LIMITS.holdAfterDays * DAY_MS);
        const holdNow = await runInTenantContext(ctx, async (db) => {
            const candidates = await WebhookRepository.holdCandidates(db, tenantId, due3, WEBHOOK_LIMITS.holdAfterFailures);
            const out: HeldWebhook[] = [];
            for (const c of candidates) {
                // guardrail-allow: n+1 — at most the workspace's 25 webhooks, each held once.
                const h = await holdInTx(db, ctx, c.id, 'REPEATED_FAILURES', now);
                if (h) out.push(h);
            }
            return out;
        });
        holds.push(...holdNow);
        result.held += holds.length;
        await ringHolds(ctx, holds);
        result.tenants += 1;
    }
    if (result.requeued + result.leasesTakenBack + result.held > 0) logger.info('webhook delivery sweep', { component: 'webhooks', ...result });
    return result;
}

// ─── The purge ───────────────────────────────────────────────────────

export interface WebhookPurgeResult {
    tenants: number;
    deliveries: number;
}

/** Deliveries past the log's 30 days (decision 657), one counts-only audit entry a workspace. */
export async function purgeWebhookDeliveries(options: { tenantId?: string; now?: Date } = {}): Promise<WebhookPurgeResult> {
    const now = options.now ?? new Date();
    const before = new Date(now.getTime() - WEBHOOK_LIMITS.logDays * DAY_MS);
    const tenantIds = await runWithoutRls({ reason: 'cross-tenant-sweep' }, async (db) => {
        const rows = await db.webhookDelivery.groupBy({ by: ['tenantId'], where: { tenant: { deletedAt: null }, ...(options.tenantId ? { tenantId: options.tenantId } : {}), createdAt: { lt: before } } });
        return rows.map((r) => r.tenantId).sort();
    });
    const result: WebhookPurgeResult = { tenants: 0, deliveries: 0 };
    for (const tenantId of tenantIds) {
        const ctx = await systemContext(tenantId, 'webhook-delivery-purge');
        let deliveries = 0;
        for (let page = 0; page < PURGE_PAGES_PER_RUN; page++) {
            // guardrail-allow: n+1 — a bounded drain, one committed page at a time.
            const n = await runInTenantContext(ctx, (db) => WebhookRepository.purgePage(db, tenantId, before, PURGE_PAGE));
            deliveries += n;
            if (n < PURGE_PAGE) break;
        }
        if (deliveries > 0) {
            await runInTenantContext(ctx, (db) =>
                logEvent(db, ctx, {
                    action: 'WEBHOOK_DELIVERIES_PURGED',
                    entityType: 'Tenant',
                    entityId: tenantId,
                    details: `Purged ${deliveries} webhook deliveries older than ${WEBHOOK_LIMITS.logDays} days`,
                    detailsJson: { category: 'data_lifecycle', operation: 'purged', model: 'WebhookDelivery', recordCount: deliveries },
                    metadata: { deliveries, retentionDays: WEBHOOK_LIMITS.logDays },
                }),
            );
        }
        result.tenants += 1;
        result.deliveries += deliveries;
    }
    logger.info('webhook delivery purge finished', { component: 'jobs', ...result });
    return result;
}
