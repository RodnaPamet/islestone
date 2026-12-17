/**
 * Outbound-webhook header conventions.
 *
 * Every outbound webhook this repo emits (the audit stream, and since 5.2c
 * the webhook deliveries; future
 * SCIM push, billing fanout, SIEM pluralisation) goes through this
 * module. Two invariants worth protecting:
 *
 *   1. Header names are defined once, in one place. Callers never
 *      spell `X-Islestone-Batch-Id` inline — they read the const.
 *   2. The Batch-Id IS the Idempotency-Key. A retry carries the same
 *      id, so SIEM consumers dedupe without knowing anything about
 *      our retry policy. Determinism of `computeBatchId` is the
 *      load-bearing property — never switch to a random id.
 */

import { createHash } from 'node:crypto';

export const OUTBOUND_WEBHOOK_HEADERS = {
    CONTENT_TYPE: 'Content-Type',
    USER_AGENT: 'User-Agent',
    BATCH_ID: 'X-Islestone-Batch-Id',
    SIGNATURE: 'X-Islestone-Signature',
    IDEMPOTENCY_KEY: 'X-Islestone-Idempotency-Key',
    SCHEMA_VERSION: 'X-Islestone-Schema-Version',
} as const;

export const SIGNATURE_PREFIX = 'sha256=';

interface BuildOutboundHeadersArgs {
    /** Deterministic batch id from `computeBatchId`. Also used as the Idempotency-Key. */
    batchId: string;
    /** Raw hex HMAC-SHA256 of the request body. The builder adds the 'sha256=' prefix. */
    signatureHex: string;
    /** Caller User-Agent string (e.g. 'Islestone-Audit-Stream/1'). */
    userAgent: string;
    /** Payload schema version. Matches `payload.schemaVersion` for consumer routing. */
    schemaVersion: number;
}

export function buildOutboundHeaders(args: BuildOutboundHeadersArgs): Record<string, string> {
    return {
        [OUTBOUND_WEBHOOK_HEADERS.CONTENT_TYPE]: 'application/json',
        [OUTBOUND_WEBHOOK_HEADERS.USER_AGENT]: args.userAgent,
        [OUTBOUND_WEBHOOK_HEADERS.BATCH_ID]: args.batchId,
        [OUTBOUND_WEBHOOK_HEADERS.SIGNATURE]: `${SIGNATURE_PREFIX}${args.signatureHex}`,
        [OUTBOUND_WEBHOOK_HEADERS.IDEMPOTENCY_KEY]: args.batchId,
        [OUTBOUND_WEBHOOK_HEADERS.SCHEMA_VERSION]: String(args.schemaVersion),
    };
}

/**
 * Deterministic batch id. Same (tenant, schema, eventIds) → same id.
 * A PR-4 retry of a failed delivery carries an identical Batch-Id,
 * letting consumers dedupe without any retry-aware code on our side.
 *
 * Hashes inputs stable across payload-body tweaks (only ids are hashed,
 * not event bodies) so re-formatting the payload doesn't change the id.
 *
 * Output is 128 bits (32 hex chars) — sufficient collision space for
 * per-tenant dedup windows (SIEMs typically retain ids for hours-days).
 */
export function computeBatchId(args: {
    tenantId: string;
    schemaVersion: number;
    eventIds: readonly string[];
}): string {
    const h = createHash('sha256');
    h.update(args.tenantId);
    h.update('|');
    h.update(String(args.schemaVersion));
    h.update('|');
    h.update(String(args.eventIds.length));
    for (const id of args.eventIds) {
        h.update('|');
        h.update(id);
    }
    return h.digest('hex').slice(0, 32);
}

// ─── Webhook deliveries (sub-phase 5.2c; owner decision 655) ─────────

/**
 * The Standard Webhooks header names every webhook delivery carries
 * (https://www.standardwebhooks.com/; the map's "Signing"). External terms at
 * an integration boundary (ADR 0006 rule 5); the audit stream's names above
 * stay as they are.
 */
export const STANDARD_WEBHOOK_HEADERS = {
    ID: 'webhook-id',
    TIMESTAMP: 'webhook-timestamp',
    SIGNATURE: 'webhook-signature',
} as const;

/** The User-Agent every webhook delivery sends. */
export const WEBHOOK_USER_AGENT = 'Islestone-Webhooks/1';

/**
 * A delivery's `webhook-id` (the map's rule 17): deterministic from the
 * workspace, the webhook and the event's stable key, 128 bits, prefixed. The
 * same on every attempt and every "Send again", so a receiver dedupes with no
 * retry-aware code; unique per webhook among first sends, so an event
 * dispatched twice queues one delivery. Never switch to a random id.
 */
export function computeDeliveryId(args: { tenantId: string; webhookId: string; eventKey: string }): string {
    const h = createHash('sha256');
    h.update('webhook-delivery');
    h.update('|');
    h.update(args.tenantId);
    h.update('|');
    h.update(args.webhookId);
    h.update('|');
    h.update(args.eventKey);
    return `whd_${h.digest('hex').slice(0, 32)}`;
}

/** The headers of one delivery attempt: the body's type, the agent and the three Standard Webhooks headers. */
export function buildDeliveryHeaders(args: { deliveryId: string; timestamp: string; signature: string }): Record<string, string> {
    return {
        [OUTBOUND_WEBHOOK_HEADERS.CONTENT_TYPE]: 'application/json',
        [OUTBOUND_WEBHOOK_HEADERS.USER_AGENT]: WEBHOOK_USER_AGENT,
        [STANDARD_WEBHOOK_HEADERS.ID]: args.deliveryId,
        [STANDARD_WEBHOOK_HEADERS.TIMESTAMP]: args.timestamp,
        [STANDARD_WEBHOOK_HEADERS.SIGNATURE]: args.signature,
    };
}
