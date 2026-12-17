/**
 * Webhooks' client-safe shapes and limits (sub-phase 5.2c; owner decisions
 * 653 to 658; docs/porting/maps/5.2.md, "Webhooks"). What the routes answer
 * and Settings → Webhooks reads. Never a signing secret but the once it is
 * made or replaced, and never a URL's path or query outside the one webhook's
 * own read (the edit form): lists carry the host and a masked URL.
 *
 * Written fresh for Islestone.
 */

export const WEBHOOK_LIMITS = {
    /** Live (not deleted) webhooks a workspace holds (the map's "At most 25 webhooks a workspace"). */
    perWorkspace: 25,
    nameMax: 100,
    urlMax: 2_000,
    /** Events one webhook may choose (the catalogue's size bounds it too). */
    eventsMax: 64,
    /** "Send test" a webhook may make an hour (the map's routes: "Five an hour a webhook"). */
    testsPerHour: 5,
    /** Deliveries one "Send again every failed delivery" sends at most (decision 658). */
    sendAgainMax: 1_000,
    /** The delivery log's days (decision 657). */
    logDays: 30,
    /** "Replace secret" keeps the old secret signing this long (decision 655). */
    previousSecretHours: 24,
    /** A webhook only failing this long, with at least `holdAfterFailures` deliveries, is put on hold (decision 656). */
    holdAfterDays: 3,
    holdAfterFailures: 20,
    /** Deliveries in flight to one webhook at once; more wait (the map's "The engine"). */
    inFlightPerWebhook: 4,
    /** One attempt's time (the map's rule 15). */
    attemptTimeoutMs: 10_000,
    /** The response read before it is dropped, never stored. */
    responseReadBytes: 1_024,
} as const;

export type WebhookStatusValue = 'ENABLED' | 'DISABLED';
export type WebhookHoldValue = 'REPEATED_FAILURES' | 'PROJECT_ARCHIVED' | 'URL_REFUSED';
export type WebhookDeliveryStatusValue = 'PENDING' | 'SENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
export type WebhookDeliveryCauseValue = 'EVENT' | 'AUTOMATION' | 'TEST' | 'SENT_AGAIN';
export type WebhookDeliveryFailureValue =
    | 'URL_REFUSED'
    | 'REDIRECT_REFUSED'
    | 'TIMED_OUT'
    | 'CONNECTION_FAILED'
    | 'HTTP_STATUS'
    | 'ATTEMPTS_EXHAUSTED'
    | 'WEBHOOK_OFF'
    | 'WEBHOOK_HELD'
    | 'WEBHOOK_DELETED';

/** What the caller may do with webhooks (`webhookAffordances`, asked on the server). */
export interface WebhookAffordances {
    /** Reads webhooks and their delivery log (`integrations.manage`). */
    read: boolean;
    /** Makes, changes, tests, sends again and deletes them (the key and a signed-in person). */
    manage: boolean;
}

export interface WebhookData {
    id: string;
    name: string;
    /** The host alone, for the list and the log. */
    urlHost: string;
    /** The URL with its path and query masked (the map's "Privacy"). */
    urlMasked: string;
    /** The whole URL: only on the one webhook's own read (the edit form). */
    url?: string;
    eventNames: string[];
    project: { id: string; name: string; keyPrefix: string } | null;
    status: WebhookStatusValue;
    heldAt: string | null;
    holdReason: WebhookHoldValue | null;
    /** Events not queued while on hold, since the hold began. */
    heldEventCount: number;
    lastSucceededAt: string | null;
    /** The old secret still signs until then ("Replace secret", decision 655). */
    previousSecretEndsAt: string | null;
    version: number;
    createdAt: string;
    updatedAt: string;
}

export interface WebhookListResponse {
    webhooks: WebhookData[];
    limit: number;
}

/** A create or "Replace secret": the secret, shown once. */
export interface WebhookWithSecret {
    webhook: WebhookData;
    signingSecret: string;
}

export interface WebhookDeliveryData {
    id: string;
    webhookId: string;
    /** The `webhook-id` header: the same on every attempt and every "Send again". */
    deliveryKey: string;
    cause: WebhookDeliveryCauseValue;
    eventName: string;
    /** The public event name the payload's `type` carries. */
    type: string;
    entityType: string | null;
    entityId: string | null;
    status: WebhookDeliveryStatusValue;
    attemptCount: number;
    nextAttemptAt: string | null;
    failureCode: WebhookDeliveryFailureValue | null;
    httpStatus: number | null;
    sentAgainFromId: string | null;
    occurredAt: string;
    createdAt: string;
    finishedAt: string | null;
    /** "Send again" is offered for it (the server's answer). */
    sendAgain: boolean;
}

export interface WebhookDeliveryAttemptData {
    attemptNumber: number;
    startedAt: string;
    finishedAt: string | null;
    httpStatus: number | null;
    elapsedMs: number | null;
    failureCode: WebhookDeliveryFailureValue | null;
}

export interface WebhookDeliveryDetail extends WebhookDeliveryData {
    attempts: WebhookDeliveryAttemptData[];
    /** The stored payload, as it is sent. */
    payload: unknown;
}

export interface WebhookDeliveryPage {
    items: WebhookDeliveryData[];
    pageInfo: { hasNextPage: boolean; nextCursor: string | null };
}

/** A URL shown with its path and query masked: `https://host/…`. */
export function maskWebhookUrl(raw: string): string {
    try {
        const u = new URL(raw);
        const rest = u.pathname === '/' && !u.search ? '' : '/…';
        return `${u.protocol}//${u.host}${rest}`;
    } catch {
        return '…';
    }
}
