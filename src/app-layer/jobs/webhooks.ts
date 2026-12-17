/**
 * The webhook jobs (sub-phase 5.2c; docs/porting/maps/5.2.md, "Jobs"; owner
 * decisions 656 and 657):
 *
 *   - `webhook-delivery` (on demand): one attempt of one delivery, at its time.
 *   - `webhook-delivery-sweep` (every 5 minutes): lapsed leases taken back,
 *     due deliveries whose job is missing queued again, due holds put on.
 *   - `webhook-delivery-purge` (03:45 UTC): deliveries past the log's 30 days.
 *
 * Each acts as the workspace's system user (decision 653); the engine is
 * `usecases/webhook-delivery.ts`. Written fresh for Islestone.
 */
import { attemptWebhookDelivery, purgeWebhookDeliveries, sweepWebhookDeliveries, type AttemptOutcome, type WebhookPurgeResult, type WebhookSweepResult } from '../usecases/webhook-delivery';
import type { WebhookDeliveryPayload, WebhookDeliveryPurgePayload, WebhookDeliverySweepPayload } from './types';
import { runJob } from '@/lib/observability/job-runner';

export async function processWebhookDelivery(payload: WebhookDeliveryPayload): Promise<AttemptOutcome> {
    return runJob('webhook-delivery', () => attemptWebhookDelivery({ tenantId: payload.tenantId, deliveryId: payload.deliveryId }));
}

export async function processWebhookDeliverySweep(payload: WebhookDeliverySweepPayload = {}): Promise<WebhookSweepResult> {
    return runJob('webhook-delivery-sweep', () => sweepWebhookDeliveries({ tenantId: payload.tenantId }));
}

export async function processWebhookDeliveryPurge(payload: WebhookDeliveryPurgePayload = {}): Promise<WebhookPurgeResult> {
    return runJob('webhook-delivery-purge', () => purgeWebhookDeliveries({ tenantId: payload.tenantId }));
}
