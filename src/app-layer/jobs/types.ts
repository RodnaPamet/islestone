/**
 * Job Types — Typed Payload Contracts
 *
 * Every async job in the system is defined here with a unique name,
 * a serialization-safe payload interface, and default queue options.
 *
 * Rules:
 *   1. Job names are string literals (no enums — easier to grep/trace)
 *   2. Payloads MUST be JSON-serializable (no Date objects, no functions, no classes)
 *   3. Each job name maps to exactly one payload type via JobPayloadMap
 *   4. Add new jobs by extending JobPayloadMap + registering a processor
 *
 * TENANT ISOLATION (CRITICAL):
 *   5. Every tenant-scoped payload MUST include `tenantId?: string`
 *   6. Executors MUST pass payload.tenantId to the service layer
 *   7. Services MUST apply tenantId to ALL Prisma where clauses
 *   8. NEVER use `_payload` (unused parameter) in executors — this silently
 *      drops tenantId and causes all-tenant scans
 *      (`tests/guards/executor-payload-forwarding.test.ts` refuses a
 *      registration that takes `_payload`)
 *
 * Rewritten from inflect-compliance `src/app-layer/jobs/types.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (the source as template): the
 * `JobRunResult` contract, `NamesEveryField`, and two of
 * its 78 jobs, `health-check` and `notification-outbox-flush`. Sub-phase 1.5b
 * added three more from the same file: `audit-outbox-flush`, `key-rotation`
 * (without the source's `apiKeyId`, which returns with API keys in 5.2) and
 * `tenant-dek-rotation`. Each later sub-phase adds its own: a `JobPayloadMap`
 * key, its payload interface and its `JOB_DEFAULTS` entry together, since
 * `JOB_DEFAULTS` is a `Record<JobName, …>`.
 *
 * @module app-layer/jobs/types
 */

// ─── Unified Job Run Result ───

/**
 * Universal result contract returned by every scheduled job executor.
 * Provides a consistent shape for observability, logging, and
 * downstream consumers (dashboards, audit logs, alerting).
 *
 * All fields are JSON-serializable.
 */
export interface JobRunResult {
    /** The job name that produced this result */
    jobName: string;
    /** Unique identifier for this particular execution */
    jobRunId: string;
    /** Whether the job completed without throwing */
    success: boolean;
    /** ISO timestamp of when execution started */
    startedAt: string;
    /** ISO timestamp of when execution finished */
    completedAt: string;
    /** Execution duration in milliseconds */
    durationMs: number;
    /** Number of items scanned/inspected during the run */
    itemsScanned: number;
    /** Number of items that triggered an action (e.g. notified, archived, purged) */
    itemsActioned: number;
    /** Number of items skipped (duplicate, already processed, etc.) */
    itemsSkipped: number;
    /** Optional error message if success=false */
    errorMessage?: string;
    /**
     * Set when a failure must NOT be retried by the queue.
     *
     * The queue defaults to `attempts: 3` with 5s exponential backoff, which is
     * right for a transient fault and actively harmful for two cases:
     *
     *   - a REVOKED CREDENTIAL, where three retries are pure delay for every
     *     other tenant behind this job in the fan-out;
     *   - a RATE LIMIT, where retrying the whole sync three times inside ~35s
     *     is precisely what the remote just asked us not to do, and can turn a
     *     soft throttle into a hard block.
     *
     * The worker converts this into BullMQ's `UnrecoverableError`. The job
     * still FAILS and is still recorded — it simply is not re-run before the
     * next scheduled tick.
     */
    noRetry?: boolean;
    /** Optional structured details (job-specific payload) */
    details?: Record<string, unknown>;
}

// ─── Job Payload Definitions ───

/** Health check / smoke test job */
export interface HealthCheckPayload {
    /** ISO timestamp of when the job was enqueued */
    enqueuedAt: string;
    /** Optional message for testing */
    message?: string;
}

/**
 * Notification outbox flush — drain PENDING rows to the email provider.
 *
 * The outbox's only scheduled drain, every ten minutes. (In inflect-compliance
 * the drain lived at the tail of a 06:00 evidence job, so mail enqueued
 * outside that window waited up to a day; it got its own job for that reason.)
 *
 * `tenantId` is OPTIONAL and the two shapes mean different things. Absent is
 * the scheduled drain, which legitimately spans every tenant. Present narrows
 * it to one tenant, which is what an operator re-running a stuck queue wants —
 * and what the tenant-scoped admin route already does for the same reason:
 * `processOutbox` without a tenant sends EVERY tenant's mail, so a caller who
 * has one tenant in mind must say so.
 *
 * `limit` caps rows per pass. Optional so the schedule does not restate the
 * job's own default; present so an operator draining a backlog can widen one
 * run without editing the schedule.
 */
export interface NotificationOutboxFlushPayload {
    tenantId?: string;
    limit?: number;
}

/**
 * Drain queued audit entries onto the hash chain (sub-phase 1.5b).
 *
 * `appendAuditEntryOrQueue` writes an `AuditOutbox` row when the chain write
 * fails; this job replays those rows, oldest event first. Same two shapes as
 * the notification drain: no `tenantId` is the scheduled drain of every
 * workspace, a `tenantId` narrows it to one. `maxAttempts` is how many replays
 * a row gets before it is parked FAILED (default 5).
 */
export interface AuditOutboxFlushPayload {
    tenantId?: string;
    limit?: number;
    maxAttempts?: number;
}

/**
 * Master-KEK rotation, one workspace at a time (sub-phase 1.5b).
 *
 * Enqueued by `POST /api/t/:slug/admin/key-rotation` after an operator has
 * staged `DATA_ENCRYPTION_KEY_PREVIOUS` alongside the new
 * `DATA_ENCRYPTION_KEY`. The job:
 *   1. Re-wraps the workspace's `encryptedDek` under the primary KEK.
 *   2. Re-encrypts every v1 ciphertext belonging to this workspace
 *      under the primary KEK.
 *
 * Idempotent — the dual-KEK fallback transparently decrypts whatever
 * state the row is in, so a re-run after a crash continues from
 * wherever the last batch stopped.
 *
 * inflect-compliance's payload also carries `apiKeyId`, the API key the
 * rotation was requested with, re-read for liveness before any work. API
 * keys arrive in sub-phase 5.2, which restores the field and the check.
 */
export interface KeyRotationPayload {
    tenantId: string;
    /** User who initiated — attribution on audit-log entries. */
    initiatedByUserId: string;
    /** Upstream request id for log correlation. */
    requestId?: string;
}

/**
 * Per-tenant DEK rotation re-encrypt sweep (sub-phase 1.5b).
 *
 * Enqueued by `rotateTenantDek` after the atomic DEK swap. The job:
 *   1. Walks every (model, field) in the encrypted-fields manifest
 *      that has a `tenantId` column.
 *   2. For each row carrying a v2 ciphertext, decrypts under the
 *      previous DEK and re-encrypts under the new primary DEK.
 *   3. On completion, clears `Tenant.previousEncryptedDek` to NULL
 *      and invalidates the previous-DEK cache for that tenant.
 *
 * Idempotent — the dual-DEK fallback in the encryption middleware
 * means rows already rewritten under the new primary stay readable
 * if the job re-runs after a crash. The job's own decrypt path uses
 * the previous DEK directly (not the fallback) because rows that
 * primary-decrypt successfully are by definition NOT what we're
 * sweeping for.
 *
 * Mid-flight reads remain correct via the middleware's
 * `decryptWithKeyOrPrevious` fallback (the previous DEK stays
 * resolvable until the final UPDATE clears `previousEncryptedDek`).
 */
export interface TenantDekRotationPayload {
    tenantId: string;
    /** User who initiated — attribution on audit-log entries. */
    initiatedByUserId: string;
    /** Upstream request id for log correlation. */
    requestId?: string;
    /** Override SELECT batch size per (model, field). Default 500. */
    batchSize?: number;
}

/**
 * Daily in-app due-date reminders for work items (sub-phase 2.2). No
 * `tenantId` sweeps every live workspace; a `tenantId` re-runs one.
 */
export interface WorkItemDueNotificationPayload {
    tenantId?: string;
}

/**
 * Daily hard delete of work items and projects past the soft-delete window
 * (ADR 0002 §8). No `tenantId` sweeps every workspace.
 */
export interface WorkItemPurgePayload {
    tenantId?: string;
}

/**
 * Nightly goal purge (sub-phase 3.2a, owner decision 219): goals and
 * initiatives deleted more than `GOAL_PURGE_DAYS` ago. No `tenantId` sweeps
 * every live workspace.
 */
export interface GoalPurgePayload {
    tenantId?: string;
}

/**
 * Nightly page purge (sub-phase 4.1a, owner decision 344): page groups
 * deleted more than `PAGE_PURGE_DAYS` ago. No `tenantId` sweeps every live
 * workspace.
 */
export interface PagePurgePayload {
    tenantId?: string;
}

/** Nightly thinning of automatic page versions (4.1e; decisions 348, 349 and 362). */
export interface PageVersionCompactionPayload {
    tenantId?: string;
}

/** Daily rebalance of page sibling groups whose sort keys passed the length bound (4.1a; ADR 0002 §5). */
export interface PageSortKeyRebalancePayload {
    tenantId?: string;
}

/**
 * Daily cycle rollover (sub-phase 2.5a): close ended cycles, move their
 * unfinished items on, keep the schedules filled. No `tenantId` sweeps every
 * workspace with cycles; a `tenantId` re-runs one.
 */
export interface CycleRolloverPayload {
    tenantId?: string;
}

/**
 * Daily, 08:00 in NOTIFICATIONS_TZ (sub-phase 2.6a, owner decision 90): wake
 * the snoozed intake requests whose day has come. No `tenantId` sweeps every
 * workspace with a snoozed request; a `tenantId` re-runs one.
 */
export interface IntakeSnoozeWakePayload {
    tenantId?: string;
}

/**
 * Daily (sub-phase 2.6a, owner decision 90): hard-delete decided intake
 * requests 90 days after the decision, spam after 7.
 */
export interface IntakePurgePayload {
    tenantId?: string;
}

/**
 * One inbound email delivery to fetch and file (sub-phase 2.6c, decision
 * 122): enqueued by the webhook with the delivery row's id as the job id.
 */
export interface IntakeEmailFetchPayload {
    tenantId: string;
    inboundId: string;
}

/**
 * Nightly repeats (sub-phase 2.5d): make each due occurrence as the person
 * who set the repeat, re-resolved. No `tenantId` sweeps every workspace with
 * a running repeat; a `tenantId` re-runs one.
 */
export interface WorkItemRecurrencePayload {
    tenantId?: string;
}

/**
 * The daily digest (sub-phase 2.7c, owner decision 133): 08:10 in
 * `NOTIFICATIONS_TZ`, one email per ACTIVE member of each live workspace with
 * their due items and the day's unread notifications of their DAILY types. A
 * `tenantId` re-runs one workspace.
 */
export interface NotificationDigestPayload {
    tenantId?: string;
}

/**
 * Notification retention (sub-phase 2.7c, owner decision 135): Done rows 90
 * days after they were marked Done, read rows 180 days after they were read;
 * unread rows are kept. A `tenantId` narrows it to one workspace.
 */
export interface NotificationPurgePayload {
    tenantId?: string;
}

/**
 * The Monday timesheet reminder (sub-phase 3.4c, owner decision 276): every
 * live workspace with approval on, or the one named.
 */
/** API key expiry reminders (sub-phase 5.2a): daily, every live workspace; `tenantId` narrows a manual run. */
export interface ApiKeyExpiryPayload {
    tenantId?: string;
}

export interface ApiIdempotencyPurgePayload {
    tenantId?: string;
}

// ─── Webhooks (sub-phase 5.2c; docs/porting/maps/5.2.md, "Jobs") ───

/** One attempt of one webhook delivery (on demand; job id per delivery and attempt time). */
export interface WebhookDeliveryPayload {
    tenantId: string;
    deliveryId: string;
}

/** The 5-minute sweep: lapsed leases, due deliveries whose job is missing, due holds. */
export interface WebhookDeliverySweepPayload {
    tenantId?: string;
}

/** The nightly purge of deliveries past the log's 30 days (decision 657). */
export interface WebhookDeliveryPurgePayload {
    tenantId?: string;
}

// ─── Imports (sub-phase 5.5a) ───

/** An import's dry run (5.5a, decision 731): the import to plan. */
export interface ImportDryRunPayload {
    tenantId: string;
    importId: string;
}

/** One chunk of an import (5.5a, decision 735): the cursor's ordinal it expects (-1 the project's step). */
export interface ImportWritePayload {
    tenantId: string;
    importId: string;
    ordinal: number;
}

/** An import's undo (5.5a, decision 733). */
export interface ImportUndoPayload {
    tenantId: string;
    importId: string;
}

export interface ImportWatchdogPayload {
    tenantId?: string;
}

export interface ImportStagedPurgePayload {
    tenantId?: string;
}

/** Sub-phase 5.5b (decision 722): a connected source unused for 30 days is removed, its credential destroyed. */
export interface ImportSourceExpiryPayload {
    tenantId?: string;
}

export interface TimesheetReminderPayload {
    tenantId?: string;
}

/**
 * Search vectors (sub-phase 2.7f, ADR 0008): nightly, the sources whose vector
 * is missing or older than `SEARCH_VECTOR_REVISION` in every live workspace;
 * on demand (an admin's request) every source of one workspace (`force`), run
 * as the admin who asked, re-resolved when it runs (`requestedByUserId`).
 */
export interface SearchIndexRebuildPayload {
    tenantId?: string;
    force?: boolean;
    requestedByUserId?: string;
}

/**
 * The one-time conversion of stored plain text to item-text documents
 * (sub-phase 4.1g, decisions 370 and 373). Nightly: every live workspace with
 * text left, as its system user. On demand: one workspace (`tenantId`), as
 * the admin who asked, re-resolved when it runs (`requestedByUserId`).
 */
export interface RichTextConversionPayload {
    tenantId?: string;
    requestedByUserId?: string;
}

/**
 * Calendar sync (roadmap 3.3b; ADR 0011; decision 233): every 15 minutes the
 * dispatcher enqueues one run per live connection (and a teardown per
 * connection being disconnected); a run pushes one connection's items and
 * milestones; a teardown deletes Islestone's events, then the token, then the
 * rows (decision 239). No payload names a person: each run reads the
 * connection's own member and re-resolves them.
 */
export interface CalendarSyncDispatchPayload {
    tenantId?: string;
}
export interface CalendarSyncConnectionPayload {
    tenantId: string;
    connectionId: string;
}
/**
 * One upload's malware check, detection, hash and promotion (sub-phase 4.4a;
 * docs/porting/maps/4.4.md, "The upload path", step 4). Enqueued when an
 * upload finishes (4.4b), by its own retry and by `file-check-sweep`.
 */
export interface FileCheckPayload {
    tenantId: string;
    uploadId: string;
}

/** Every 15 minutes: re-queue unclaimed finished uploads and PENDING files due a retry (4.4a). No `tenantId` sweeps every live workspace. */
export interface FileCheckSweepPayload {
    tenantId?: string;
}

/** Every 15 minutes: drain `StoredFileRemoval` into the store (4.4a). No `tenantId` drains every workspace and the orphans. */
export interface FileRemovalPayload {
    tenantId?: string;
}

/** Nightly: held files after 30 days, attachments past `ATTACHMENT_PURGE_DAYS`, then unattached stored files (4.4a). */
export interface AttachmentPurgePayload {
    tenantId?: string;
}

/** One available image's thumbnail and stripped preview copy (4.4b, decisions 458 and 459). */
export interface FileThumbnailPayload {
    tenantId: string;
    storedFileId: string;
}

/**
 * A person asked for a re-check of a held file (4.4c, decision 462): the held
 * bytes are scanned again, as that person re-resolved when the job runs.
 */
export interface FileRecheckPayload {
    tenantId: string;
    storedFileId: string;
    /** The attachment the person reached the file through: its parent's view rule is asked again. */
    attachmentId: string;
    requestedByUserId: string;
}

/** Hourly: end uploads older than 24 hours, return their reservations (4.4b). No `tenantId` sweeps every workspace that has some. */
export interface FileUploadExpiryPayload {
    tenantId?: string;
}

/**
 * A completed checklist record's PDF (sub-phase 4.5c; decision 474): rendered
 * and filed through 4.4's file path. Enqueued after a completion, by its own
 * retry (`attempt`), by `checklist-record-pdf-sweep`, and as the one
 * re-render of a PDF whose check could not finish (`rerender`).
 */
export interface ChecklistRecordPdfPayload {
    tenantId: string;
    recordId: string;
    /** The retry this run is (1 the first retry); absent on a first run. */
    attempt?: number;
    /** Render again a PDF whose check ended UNCHECKED and nobody allowed. */
    rerender?: boolean;
    /** Queued by the sweep: a failure waits for the next sweep instead of queuing its own retries. */
    fromSweep?: boolean;
}

/**
 * An electrical design's documentation pack PDF (sub-phase 4.6g; decisions
 * 408 and 417): rendered in the worker as the person who asked, re-resolved
 * when it runs, and filed on the canvas's page through 4.4's file path.
 * Enqueued by `POST /pages/:pageId/electrical-pdf`, at most once a page a
 * minute.
 */
export interface ElectricalPackPdfPayload {
    tenantId: string;
    pageId: string;
    requestedByUserId: string;
}

/** Every 15 minutes: completed records with no PDF after 10 minutes, and PDFs that could not be checked (4.5c). No `tenantId` sweeps every live workspace. */
export interface ChecklistRecordPdfSweepPayload {
    tenantId?: string;
}

/** A completed checklist record's bells and emails, once its PDF's check ended (4.5c; decision 475). */
export interface ChecklistRecordSendPayload {
    tenantId: string;
    recordId: string;
}

export interface CalendarTeardownPayload {
    tenantId: string;
    connectionId: string;
}

/** Daily rebalance of projects whose sort keys passed the length bound (ADR 0002 §5). */
export interface WorkItemSortKeyRebalancePayload {
    tenantId?: string;
}

// ─── Automation (sub-phase 5.1a; docs/porting/maps/5.1.md, "Jobs") ───

/** An automation event as it travels through the queue: ids and enums only (the map's rule 6). */
export interface SerializedAutomationEvent {
    event: string;
    tenantId: string;
    entityType: string;
    entityId: string;
    actorUserId: string | null;
    actorType: string | null;
    /** ISO time the bus stamped. */
    emittedAt: string;
    stableKey: string;
    data: Record<string, unknown>;
}

/**
 * One event to match against the workspace's rules (on demand, enqueued by
 * the bus after the commit that recorded the event, the map's rule 1).
 * `targetRuleId` with `triggeredBy: 'MANUAL'` is a person's "Run again" of
 * one execution's event for one rule (decision 623), audited by the usecase
 * that enqueued it.
 */
export interface AutomationEventDispatchPayload {
    tenantId: string;
    event: SerializedAutomationEvent;
    targetRuleId?: string;
    /**
     * `SCHEDULE` (a date trigger from the daily date sweep) and `RECURRING` (a
     * recurring rule's fire) are 5.1d's, each with the rule in `targetRuleId`:
     * those events are emitted for one rule, never broadcast (decision 620).
     */
    triggeredBy?: 'EVENT' | 'MANUAL' | 'SCHEDULE' | 'RECURRING';
    triggeredByUserId?: string;
    /** "Run now" on an item (5.1b): only `targetRuleId` runs, its trigger filter set aside (the event is made from the item, not emitted). */
    runNow?: boolean;
}

/**
 * A rule's Next rule or Otherwise rule (decision 612), enqueued by the
 * dispatcher after an execution settles, with the rule's delay. The source
 * execution names the cascade (decision 621).
 */
export interface AutomationRuleChainDispatchPayload {
    tenantId: string;
    ruleId: string;
    sourceExecutionId: string;
    branch: 'next' | 'otherwise';
}

/** Every 5 minutes: executions past their timeout, and stuck ones (decision 623). */
export interface AutomationWatchdogPayload {
    tenantId?: string;
}

/** 03:35 UTC: executions older than 90 days and spent usage counts (decision 628). */
export interface AutomationExecutionPurgePayload {
    tenantId?: string;
}

/** 00:20 in NOTIFICATIONS_TZ (5.1d, decision 620): the date triggers' daily sweep, every workspace or one. */
export interface AutomationScheduleSweepPayload {
    tenantId?: string;
}

/** Every 15 minutes (5.1d, decision 620): recurring rules whose next fire has passed, every workspace or one. */
export interface AutomationRecurringSweepPayload {
    tenantId?: string;
}

/**
 * One emailed reply to a comment address to read and post (sub-phase 5.4d,
 * decision 715): enqueued by the webhook, one per delivery and attempt.
 */
export interface CommentEmailFetchPayload {
    tenantId: string;
    inboundId: string;
}

/**
 * One Slack event the receiver acknowledged and did not answer inline
 * (sub-phase 5.4a; the map's "Jobs"): the app removed from the Slack
 * workspace, or its token revoked. Housekeeping, as the workspace's system
 * user; the job id is the event's.
 */
export interface ChatEventPayload {
    tenantId: string;
    /** For the bell's link to Settings → Chat; null leaves the bell without one. */
    tenantSlug: string | null;
    connectionId: string;
    kind: 'app_uninstalled' | 'tokens_revoked';
}

/**
 * One Slack `link_shared` (5.4a; decisions 708 and 709): the previews built
 * for the poster's linked membership, then `chat.unfurl`. The links are the
 * event's work-item URLs on the deployment's host, at most five; nothing else
 * of the message travels.
 */
export interface ChatPreviewPayload {
    tenantId: string;
    /** The connection's workspace: a link previews only when it names this one (rule 16). */
    tenantSlug: string;
    connectionId: string;
    /** The poster's Slack user id. */
    providerUserId: string;
    channel: string;
    unfurlId: string | null;
    source: 'composer' | 'conversations_history' | null;
    shareTs: string | null;
    links: string[];
}

/** A disconnected Slack workspace's teardown (5.4a; rule 25): `apps.uninstall`, then the token, then the rows. */
export interface ChatTeardownPayload {
    tenantId: string;
    connectionId: string;
}

/**
 * One automation execution's post to one chat channel (5.4b; C13): queued by
 * Notify after its bells commit. Ids only: the rule's words and the item's
 * fields are read when the job runs, under the rule's scope, and nothing is
 * posted from the payload. `attempt` counts from 1; a 429 or a 5xx queues the
 * next, at most three.
 */
export interface ChatChannelPostPayload {
    tenantId: string;
    /** For the item's link and the bell's link; null leaves them without one. */
    tenantSlug: string | null;
    executionId: string;
    ruleId: string;
    channelId: string;
    /** The work item the event is about, or null. */
    workItemId: string | null;
    /** The event's entity, for a link to a page when there is no item. */
    entityType: string;
    entityId: string;
    attempt: number;
}

/** Every 15 minutes (5.4d): pending replies whose job was lost are queued again. */
export interface CommentEmailSweepPayload {
    tenantId?: string;
}

/** 04:25 UTC (5.4d): received replies after 30 days and expired comment addresses. */
export interface CommentEmailPurgePayload {
    tenantId?: string;
}

/**
 * Every key of `T` required to be PRESENT, keeping each key's own value type.
 *
 * The executor registrations name payload fields one by one rather than
 * spreading, because a payload forwarded opaquely is how a scoped job silently
 * becomes an unscoped one. That discipline is right and stays. What it lacked
 * was a way to tell "this field is deliberately not forwarded" from "nobody
 * updated this call site" — and an OPTIONAL field cannot tell them apart,
 * because `{tenantId, provider}` type-checks perfectly against a payload whose
 * third field is `requestedByUserId?: string`.
 *
 * That is not hypothetical. In inflect-compliance (#2870) a requester field was
 * added to a payload and threaded through the route and the job; the executor
 * in between kept naming two fields, the compiler had nothing to say, and every
 * manual run recorded itself as an unattended schedule for the life of the fix.
 *
 * Annotating the forwarded object with this type makes the NAMING mandatory
 * while leaving the VALUE optional — `Required<T>` would strip `| undefined`
 * from the value too and force a real user id onto a scheduled dispatch, which
 * has none and should not invent one.
 */
export type NamesEveryField<T> = { [K in keyof Required<T>]: T[K] };

export interface JobPayloadMap {
    'health-check': HealthCheckPayload;
    'notification-outbox-flush': NotificationOutboxFlushPayload;
    'audit-outbox-flush': AuditOutboxFlushPayload;
    'key-rotation': KeyRotationPayload;
    'tenant-dek-rotation': TenantDekRotationPayload;
    'work-item-due-notification': WorkItemDueNotificationPayload;
    'work-item-purge': WorkItemPurgePayload;
    'goal-purge': GoalPurgePayload;
    'page-purge': PagePurgePayload;
    'page-sortkey-rebalance': PageSortKeyRebalancePayload;
    'page-version-compaction': PageVersionCompactionPayload;
    'work-item-sortkey-rebalance': WorkItemSortKeyRebalancePayload;
    'cycle-rollover': CycleRolloverPayload;
    'intake-snooze-wake': IntakeSnoozeWakePayload;
    'intake-purge': IntakePurgePayload;
    'intake-email-fetch': IntakeEmailFetchPayload;
    'work-item-recurrence': WorkItemRecurrencePayload;
    'notification-digest': NotificationDigestPayload;
    'notification-purge': NotificationPurgePayload;
    'timesheet-reminder': TimesheetReminderPayload;
    'api-key-expiry': ApiKeyExpiryPayload;
    'api-idempotency-purge': ApiIdempotencyPurgePayload;
    'webhook-delivery': WebhookDeliveryPayload;
    'webhook-delivery-sweep': WebhookDeliverySweepPayload;
    'webhook-delivery-purge': WebhookDeliveryPurgePayload;
    'search-index-rebuild': SearchIndexRebuildPayload;
    'rich-text-conversion': RichTextConversionPayload;
    'calendar-sync-dispatch': CalendarSyncDispatchPayload;
    'calendar-sync-connection': CalendarSyncConnectionPayload;
    'calendar-teardown': CalendarTeardownPayload;
    'file-check': FileCheckPayload;
    'file-check-sweep': FileCheckSweepPayload;
    'file-removal': FileRemovalPayload;
    'attachment-purge': AttachmentPurgePayload;
    'file-thumbnail': FileThumbnailPayload;
    'file-upload-expiry': FileUploadExpiryPayload;
    'file-recheck': FileRecheckPayload;
    'checklist-record-pdf': ChecklistRecordPdfPayload;
    'checklist-record-pdf-sweep': ChecklistRecordPdfSweepPayload;
    'checklist-record-send': ChecklistRecordSendPayload;
    'electrical-pack-pdf': ElectricalPackPdfPayload;
    'automation-event-dispatch': AutomationEventDispatchPayload;
    'automation-rule-chain-dispatch': AutomationRuleChainDispatchPayload;
    'automation-watchdog': AutomationWatchdogPayload;
    'automation-execution-purge': AutomationExecutionPurgePayload;
    'automation-schedule-sweep': AutomationScheduleSweepPayload;
    'automation-recurring-sweep': AutomationRecurringSweepPayload;
    'comment-email-fetch': CommentEmailFetchPayload;
    'comment-email-sweep': CommentEmailSweepPayload;
    'comment-email-purge': CommentEmailPurgePayload;
    'import-dry-run': ImportDryRunPayload;
    'import-write': ImportWritePayload;
    'import-undo': ImportUndoPayload;
    'import-watchdog': ImportWatchdogPayload;
    'import-staged-purge': ImportStagedPurgePayload;
    'chat-event': ChatEventPayload;
    'chat-preview': ChatPreviewPayload;
    'chat-teardown': ChatTeardownPayload;
    'chat-channel-post': ChatChannelPostPayload;
    'import-source-expiry': ImportSourceExpiryPayload;
}

/** Union of all valid job names */
export type JobName = keyof JobPayloadMap;

/** Extract the payload type for a given job name */
export type JobPayload<T extends JobName> = JobPayloadMap[T];

// ─── Default Queue Options ───

/** Default retry/backoff settings per job */
export const JOB_DEFAULTS: Record<JobName, {
    attempts: number;
    backoff: { type: 'exponential' | 'fixed'; delay: number };
    removeOnComplete: number | boolean;
    removeOnFail: number | boolean;
}> = {
    'health-check': {
        attempts: 1,
        backoff: { type: 'fixed', delay: 1000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'notification-outbox-flush': {
        // ONE attempt, and the cadence is why. This runs every ten minutes, so
        // "retry" already has a name: the next tick. A BullMQ retry five
        // seconds after a failure re-enters the same dead SMTP host or the same
        // unreachable database, and three of those per tick turns an outage
        // into a retry storm against a third party's mail server.
        //
        // Nothing is lost by declining the retry. A row is claimed atomically
        // before its send and its `attempts` column is the optimistic-
        // concurrency token, so a pass that dies mid-batch leaves every
        // unclaimed row PENDING for the next pass and every claimed one
        // accounted for. Per-MESSAGE retry is a different mechanism that still
        // applies: `processOutbox` gives each row three attempts before it goes
        // permanently FAILED, and those are spread across ticks rather than
        // burned inside one.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 50,
        removeOnFail: 200,
    },
    'audit-outbox-flush': {
        // ONE attempt, for the same reason as `notification-outbox-flush`:
        // this runs every five minutes, so "retry" already has a name — the
        // next tick. A BullMQ retry seconds after a failure re-enters the same
        // unreachable database.
        //
        // Nothing is lost by declining it. Each row is claimed atomically
        // before its replay and `attempts` is the optimistic-concurrency
        // token, so a pass that dies mid-batch leaves unclaimed rows PENDING
        // for the next pass. Per-ROW retry is the separate mechanism that
        // still applies: five attempts with backoff before a row is parked
        // FAILED, and a parked row is never deleted.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 50,
        removeOnFail: 200,
    },
    'key-rotation': {
        // Do NOT auto-retry: a partial rotation needs operator review.
        // The job is idempotent, so the operator can re-enqueue after
        // investigating; we'd rather they see "this one failed" in the
        // completed-with-errors state than have the queue silently
        // retry and potentially compound the problem.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'tenant-dek-rotation': {
        // Same posture as key-rotation: a partial sweep means
        // `Tenant.previousEncryptedDek` is still populated and reads
        // continue working via the dual-DEK fallback. The operator
        // re-enqueues manually after investigating any failure;
        // silent auto-retry could compound a partial-progress bug.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'work-item-due-notification': {
        // Two attempts with exponential back-off from 5 s (the source's
        // `task-due-notification` options): a retry the same morning is
        // harmless, the dedupe key absorbs a re-run.
        attempts: 2,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'work-item-purge': {
        // One attempt: the next daily run is the retry, and every batch it
        // finished is already committed.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'goal-purge': {
        // One attempt: the next nightly run is the retry, and every page it
        // finished is already committed.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'page-purge': {
        // One attempt: the next nightly run is the retry, and every pass it
        // finished is already committed.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'page-version-compaction': {
        // One attempt: the next nightly run is the retry, and every page it
        // thinned is already committed.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'page-sortkey-rebalance': {
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'work-item-sortkey-rebalance': {
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'notification-digest': {
        // Two attempts, ten minutes apart: a retry mails nobody twice (the
        // outbox dedupes per address, workspace and day), and a digest that
        // failed at 08:10 is still worth sending at 08:20.
        attempts: 2,
        backoff: { type: 'fixed', delay: 600_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'notification-purge': {
        // Two attempts: a retry deletes only what is still past its window.
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'api-key-expiry': {
        // Two attempts: a retry writes only the bells still missing (each is
        // deduplicated per key and expiry).
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'api-idempotency-purge': {
        // Two attempts: a retry deletes what is still past its expiry; a run
        // missed loses nothing (an expired row is taken over by its next use).
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'webhook-delivery': {
        // One attempt each: an attempt's own failure is the delivery's retry
        // schedule (decision 656), never BullMQ's. A database or queue error
        // before the claim leaves the row due, and the sweep queues it again.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 1000,
        removeOnFail: 1000,
    },
    'webhook-delivery-sweep': {
        // The next sweep five minutes later is the retry.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 50,
        removeOnFail: 100,
    },
    'webhook-delivery-purge': {
        // Each page is committed on its own; a retry deletes what is still past the window.
        attempts: 3,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'timesheet-reminder': {
        // Two attempts: a retry writes only the bells still missing (each is
        // deduplicated per person and week).
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'search-index-rebuild': {
        // Two attempts: a retry rewrites only what is still missing or old
        // (a forced run rewrites every row again, which changes nothing).
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'rich-text-conversion': {
        // Two attempts: a retry converts only what still has no document
        // (every write is conditional on it), so it changes nothing twice.
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'work-item-recurrence': {
        // Two attempts, five minutes apart: a retry makes nothing twice (each
        // occurrence is claimed on its stamped date, and the occurrence unique
        // backs it).
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'cycle-rollover': {
        // Two attempts, five minutes apart: a retry the same night is
        // harmless (closed cycles are not closed twice), and a cycle left
        // ended until the next night holds its items a day longer.
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'intake-snooze-wake': {
        // Two attempts, five minutes apart: a retry is harmless (the wake is
        // conditional), and a request left snoozed until the next morning
        // comes back a day late.
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'intake-email-fetch': {
        // Five attempts, backing off from 30 seconds: Resend or the download
        // may be briefly unavailable. A retry is harmless (the delivery row is
        // claimed per attempt, a stored message is never stored twice), and
        // the last attempt settles the row FAILED itself.
        attempts: 5,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'intake-purge': {
        // One attempt: the next daily run is the retry, and every batch it
        // finished is already committed.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'calendar-sync-dispatch': {
        // One attempt: the next quarter hour is the retry.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'calendar-sync-connection': {
        // One attempt (the map's "the next bucket is the retry"): a run is a
        // reconcile, so the next one repeats exactly what is still missing; a
        // revoked token is terminal and never retried.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'calendar-teardown': {
        // Three attempts a few minutes apart; a teardown still unfinished is
        // enqueued again by the dispatcher every quarter hour.
        attempts: 3,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'file-check': {
        // Three attempts for a crash or a database error; a check that gave
        // no answer is not a failure here: it records its own retry by
        // `nextCheckAt` (1, 5, 30 minutes, 2 and 6 hours) and returns.
        attempts: 3,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: 500,
        removeOnFail: 500,
    },
    'file-check-sweep': {
        // One attempt: the next quarter hour is the retry.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'file-removal': {
        // One attempt: the next quarter hour is the retry, and every row it
        // drained is already gone.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'attachment-purge': {
        // One attempt: the next nightly run is the retry, and every page it
        // finished is already committed.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'file-recheck': {
        // One attempt: a scanner that gives no answer leaves the file held,
        // and the person may ask again.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'file-thumbnail': {
        // Three attempts for a store or database error; an image sharp cannot
        // read is not retried (it ends with no thumbnail, and the file is
        // still downloaded).
        attempts: 3,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'file-upload-expiry': {
        // One attempt: the next hour is the retry.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'checklist-record-pdf': {
        // One attempt: a failed render queues its own retry (1, 5 and 30
        // minutes, then hourly for a day), and the sweep is the backstop.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'checklist-record-pdf-sweep': {
        // One attempt: the next quarter hour is the retry.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'checklist-record-send': {
        // Three attempts for a database error; a send that ran is recorded
        // (`CHECKLIST_RECORD_SENT`) and never runs twice.
        attempts: 3,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'electrical-pack-pdf': {
        // One attempt: a failed render files nothing, and the person may ask
        // again (the panel says the PDF was not made).
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'automation-event-dispatch': {
        // Three attempts for a database or queue error before any execution
        // was claimed; a claimed execution is never run twice (the
        // idempotency key's unique index), and an action is never retried
        // automatically (decision 623).
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: 500,
        removeOnFail: 1000,
    },
    'automation-rule-chain-dispatch': {
        // As the event dispatch: the chained execution's key (`<source>:next`)
        // claims it once.
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: 500,
        removeOnFail: 1000,
    },
    'automation-watchdog': {
        // The next sweep five minutes later is the retry.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 50,
        removeOnFail: 100,
    },
    'automation-execution-purge': {
        attempts: 3,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'automation-schedule-sweep': {
        // A retry fires nothing twice: each fire's key names the entity and
        // its date, and the day after makes up a missed night (the catch-up).
        attempts: 3,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'automation-recurring-sweep': {
        // The next sweep 15 minutes later is the retry: an unclaimed time stays due.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 50,
        removeOnFail: 100,
    },
    'import-dry-run': {
        // One attempt: the chain's own restart is the retry (the watchdog, a
        // new dry run); a failure stops the import FAILED with its code.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        // Removed when it ends, so the watchdog may enqueue the same id again.
        removeOnComplete: true,
        removeOnFail: true,
    },
    'import-write': {
        // One attempt per chunk (decision 735): an interrupted chunk left
        // nothing, and the watchdog or a resume runs it again.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: true,
        removeOnFail: true,
    },
    'import-undo': {
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: true,
        removeOnFail: true,
    },
    'import-watchdog': {
        // The next sweep a quarter of an hour later is the retry.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 50,
        removeOnFail: 100,
    },
    'chat-event': {
        // An uninstall or a revoked token: local writes only, so a retry is
        // cheap; three attempts backing off from 10 seconds.
        attempts: 3,
        backoff: { type: 'exponential', delay: 10_000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'chat-preview': {
        // One attempt (the map's "Jobs"): a preview late is worse than none.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'chat-teardown': {
        // `apps.uninstall` may meet a throttle or an outage; the connection
        // waits in DISCONNECTING until a later attempt finishes it.
        attempts: 5,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'chat-channel-post': {
        // Three attempts (the map's "Delivery"), counted by the job itself:
        // a 429 queues the next after its `Retry-After` (at most 60 seconds),
        // a 5xx or a lost answer after a backoff, each a job of its own
        // (`ChatChannelPostPayload.attempt`). The queue never retries one.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'comment-email-fetch': {
        // As `intake-email-fetch`: five attempts backing off from 30 seconds;
        // each attempt claims the reply under a lease, and the last one
        // settles it FAILED itself. A message becomes one comment at most.
        attempts: 5,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'comment-email-sweep': {
        // The next quarter hour is the retry.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 50,
        removeOnFail: 100,
    },
    'comment-email-purge': {
        // The next daily run is the retry; every page it removed is committed.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'import-staged-purge': {
        // Two attempts: a retry deletes only what is still due.
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
    'import-source-expiry': {
        // Two attempts: a retry removes only what is still unused (each source re-read under its lock).
        attempts: 2,
        backoff: { type: 'fixed', delay: 300_000 },
        removeOnComplete: 30,
        removeOnFail: 100,
    },
};

/** The single queue name used for all jobs (BullMQ supports named jobs within a queue) */
export const QUEUE_NAME = 'islestone-jobs';
