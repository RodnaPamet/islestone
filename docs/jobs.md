# Background jobs

Sub-phase 1.6. Work that does not belong in a request runs on a BullMQ queue
backed by Redis, in a separate worker process.

Copied and edited from inflect-compliance's job layer at
`5528464fc54a8681956f3b9ce23ca9c075f0420e` and its `docs/worker-autoscaling.md`
(`PROVENANCE.md`, "Copied: jobs, notifications and observability"). Five jobs
are registered: 1.6's two, and sub-phase 1.5b's audit-outbox drain and two key
rotations (`PROVENANCE.md`, "Copied: rotation and outbox drain"). Every later
job is an addition to the registry, the payload map and the schedule or the
on-demand list.

## The pieces

```
enqueue(name, payload)            scripts/scheduler.ts (once per deploy)
  src/app-layer/jobs/queue.ts       registers SCHEDULED_JOBS as repeatables
           │                                    │
           ▼                                    ▼
      Redis: BullMQ queue `islestone-jobs` (noeviction)
           │
           ▼
scripts/worker.ts  ──►  executorRegistry.execute(name, payload)
  (concurrency 5)        src/app-layer/jobs/executor-registry.ts
                              │
                              ▼
                        registered executors
```

The worker runs five jobs at once and has no queue-wide rate limiter (owner
decision 779, 2026-12-17): the 50 jobs a minute inherited from 1.6 capped the
whole product at 3,000 jobs an hour, below one workspace's 5,000 automation
executions an hour (decision 622), and a burst of item writes, each an
`automation-event-dispatch` job, held emails, file checks and every other job
behind it. Concurrency bounds the database work; a flood is bounded by the
feature's own limits (the automation execution limits, the webhook engine's
in-flight cap, the calendar dispatcher's 5,000).

| File | What |
|---|---|
| `src/app-layer/jobs/types.ts` | `JobPayloadMap` (the job names and their typed payloads), `JOB_DEFAULTS` (attempts, backoff, retention per job), `JobRunResult`, `QUEUE_NAME` and `NamesEveryField`. (The due-item shapes 1.6 kept for an email due digest left with that digest in 2.7c.) |
| `queue.ts` | `enqueue(name, payload, options?)`: typed, refuses a custom job id BullMQ would reject (`:` and the like), carries the caller's trace context in the payload. `closeQueue()` closes the queue and quits its connection. |
| `executor-registry.ts` | One executor per job name, registered once (a duplicate throws). `execute` never throws: a failure becomes a `JobRunResult` with `success: false`, and a `NonRetryableJobError` also sets `noRetry`. |
| `schedules.ts` | `SCHEDULED_JOBS` (the cron table) and `RETIRED_SCHEDULER_NAMES`. |
| `register-schedules.ts` | Upserts every scheduled job and removes schedulers this app defines but no longer schedules, never one it does not know. |
| `non-retryable.ts` | `NonRetryableJobError(message, 'terminal' \| 'rate_limited')`: thrown by a job whose retry cannot succeed. The worker turns it into BullMQ's `UnrecoverableError` and `job.queue.retry_bypassed` counts it. 5.3's integration errors extend it, so the registry never imports integration code. |
| `fan-out.ts`, `drain-pages.ts`, `tenant-job-lookup.ts` | Helpers for jobs that fan out per workspace: deterministic, BullMQ-valid job ids per time bucket; a paged read that cannot skip rows; finding a workspace's job by id. `findTenantJob` serves the two rotation status routes; the other two are unused today. |
| `worker-heartbeat.ts` | The worker writes `islestone:worker:heartbeat` with an 8-minute TTL after each completed job; `scripts/worker-healthcheck.ts` exits non-zero when the key is gone. The `health-check` job's two-minute cadence keeps it fresh on an idle worker. |

## The jobs

| Job | Schedule | Attempts | What |
|---|---|---|---|
| `health-check` | every 2 minutes | 1 | Answers `pong` with its payload. Proves the queue, the worker and the registry agree, and keeps the heartbeat fresh. |
| `notification-outbox-flush` | every 10 minutes | 1 | Drains the email outbox (`processOutbox`, `docs/notifications.md`). Every workspace by default; a payload naming `tenantId` drains only that one. One attempt, because the next tick is the retry and each row has its own three. |
| `audit-outbox-flush` | every 5 minutes | 1 | Replays queued audit entries onto the hash chain, oldest event first (`docs/audit-trail.md`, "The drain"). Every workspace by default, or the `tenantId` the payload names; `limit` and `maxAttempts` per pass. One attempt, because the next tick is the retry and each row has its own five. |
| `key-rotation` | on demand | 1 | Master-key rotation for one workspace: re-wraps its DEK and re-encrypts its `v1:` ciphertexts under the new `DATA_ENCRYPTION_KEY` (`docs/encryption.md`). Enqueued by `POST /api/t/:slug/admin/key-rotation` (OWNER-only). A run with errors is a failed job; the operator reads it and re-enqueues (the sweep is idempotent). |
| `work-item-due-notification` | daily, 08:00 in `NOTIFICATIONS_TZ` | 2 | In-app due reminders for open work items due today, tomorrow or in seven days, to the ACTIVE assignee and the ACTIVE member the item waits on (one reminder when they are the same person; decision 137), and, since 2.8a, the pending reviewers of each open review step due today, on the next working day or overdue (once; decision 161) (`docs/notifications.md`). Every live workspace, each scanned inside its own context in pages of 500, one write and one read-back per page; or the `tenantId` the payload names. Idempotent through the dedupe key. |
| `work-item-purge` | daily, 02:30 UTC | 1 | Hard-deletes work items and projects soft-deleted more than `WORK_ITEM_PURGE_DAYS` (30) ago, per workspace in batches of 500, as the workspace system user; a project that time entries name is left as a tombstone (issue #117, decision 281); one counts-only `WORK_ITEM_PURGED` entry per workspace, tombstones counted (`docs/work-items.md`, "The purge and project tombstones"). The cross-workspace find is `runWithoutRls({ reason: 'cross-tenant-sweep' })`. |
| `goal-purge` | daily, 02:35 UTC | 1 | Hard-deletes goals and initiatives soft-deleted more than `GOAL_PURGE_DAYS` (30) ago (decision 219), per live workspace in pages of 200 under the goal-tree lock, as the workspace system user; the items naming a page of goals are locked in id order first and counted; the database clears every link (`ON DELETE SET NULL` on the one column); one counts-only `GOALS_PURGED` entry per workspace (`docs/goals.md`). The cross-workspace find is `runWithoutRls({ reason: 'cross-tenant-sweep' })`. |
| `page-purge` | daily, 02:50 UTC | 1 | Sub-phase 4.1a (owner decision 344): hard-deletes page groups soft-deleted more than `PAGE_PURGE_DAYS` (30) ago, per live workspace as its system user, whole groups only (at most ten a transaction), under the page-tree lock with the rows locked in id order; their content rows cascade; one counts-only `PAGES_PURGED` entry per workspace (`docs/pages.md`). The cross-workspace find is `runWithoutRls({ reason: 'cross-tenant-sweep' })`. |
| `page-sortkey-rebalance` | daily, 03:55 UTC | 1 | Sub-phase 4.1a: rewrites a page sibling group's `sortKey`s (one parent in one tree), in order and deleted rows included, once any passes 64 characters (ADR 0002 §5), one group per transaction under the page-tree lock (`docs/pages.md`). |
| `page-version-compaction` | daily, 03:30 UTC | 1 | Sub-phase 4.1e (owner decision 349): thins each page's automatic versions, keeping every one for 7 days, then the last of each UTC day to 90 days, then the last of each ISO week, at most 500 a page; saved and before-restore versions are never touched. Per live workspace holding automatic versions as its system user, at most 5,000 pages a run, one transaction a page; one counts-only `PAGE_VERSIONS_COMPACTED` entry per workspace that lost any (`docs/pages.md`, "Versions"). The cross-workspace find is `runWithoutRls({ reason: 'cross-tenant-sweep' })`; a payload `tenantId` narrows it to one workspace. |
| `work-item-sortkey-rebalance` | daily, 03:45 UTC | 1 | Rewrites a project's `sortKey`s, in order, once any passes 64 characters (ADR 0002 §5). |
| `cycle-rollover` | daily, 00:10 in `NOTIFICATIONS_TZ` | 2 | Sub-phase 2.5a (owner decisions 63 and 64): per team, keeps an enabled cycle schedule filled, closes every open cycle whose last day has passed (a conditional update, so once), and moves its unfinished items (Backlog, Unstarted, Started; live, in a live and unarchived project) to the team's next cycle, or out of cycles when the team says so or no next cycle exists. As the workspace system user (it acts for nobody); one `WORK_ITEM_CYCLE_CHANGED` per moved item and one counts-only `CYCLE_COMPLETED` per cycle; no bell or mail. Workspaces with an open cycle or an enabled schedule, deleted ones skipped (`runWithoutRls({ reason: 'cross-tenant-sweep' })` for the list), each in its own context; one workspace's failure leaves the others' work committed. |
| `intake-snooze-wake` | daily, 08:05 in `NOTIFICATIONS_TZ` | 2 | Sub-phase 2.6a (owner decision 90): snoozed intake requests whose date has come go back to new (a conditional update, so once), with a counts-only `INTAKE_REQUESTS_WOKEN` per batch and a bell to whoever snoozed each while they still hold `intake.view`. As the workspace system user; workspaces with a snoozed request, deleted ones skipped, each in its own context. |
| `intake-purge` | daily, 02:50 UTC | 1 | Sub-phase 2.6a (owner decision 90): hard-deletes intake requests decided more than 90 days ago, spam after 7, in batches of 500 with a counts-only `INTAKE_REQUESTS_PURGED` per batch. The work item an accepted request became is untouched. From 2.6c it also deletes settled inbound email deliveries older than 30 days (`INTAKE_INBOUND_EMAILS_PURGED`, counts only). As the workspace system user. |
| `work-item-recurrence` | daily, 00:30 in `NOTIFICATIONS_TZ` | 2 | Sub-phase 2.5d (owner decisions 68 to 70): for each running repeat whose next occurrence is within its lead days, re-resolves the person who set it (`resolveMemberContext`) and, as them, in one transaction, claims the stamped next date (a conditional update, so once; the `(recurrenceId, occurrenceOn)` unique backs it) and makes the copy through the request's own create (`createWorkItemInTx`), projected from the source as it is (`templateToCreateInput`); only the latest due occurrence after an outage, the rest counted. An owner no longer an active member, without `work_items.create` or without sight of the project, a deleted source, an archived project or a reached end puts the repeat on hold with the reason, written as the workspace system user naming the owner; a copy is never made as the system user. Workspaces with a running repeat, deleted ones skipped; one rule's failure rolls back its claim and leaves the others committed. |
| `notification-digest` | daily, 08:10 in `NOTIFICATIONS_TZ` | 2, ten minutes apart | Sub-phase 2.7c (owner decision 133): one `NOTIFICATION_DIGEST` email per ACTIVE member of each live workspace (email on) with something DAILY in their preferences: their open items due soon, assigned or waiting on them, and the day's unread notifications of their daily types, re-checked for project visibility, `intake.view` and liveness when it is built; never a description or comment (`docs/notifications.md`, "The daily digest"). Members in pages of 200, each page's reads batched; deduplicated per address and day by the outbox, so a retry mails nobody twice. Replaces 1.6's due digest, which was never scheduled. |
| `notification-purge` | daily, 03:10 UTC | 2 | Sub-phase 2.7c (owner decision 135): deletes notifications marked Done more than 90 days ago and read ones more than 180 days ago; unread ones are kept. Workspaces with a row past its window, deleted ones skipped (`runWithoutRls({ reason: 'cross-tenant-sweep' })`), each as its system user, in batches of 2,000 with a counts-only `NOTIFICATIONS_PURGED` entry. |
| `search-index-rebuild` | daily, 02:40 in `NOTIFICATIONS_TZ`; on demand | 2 | Sub-phase 2.7f (ADR 0008): writes the search vector of every description and live comment whose vector is missing or older than `SEARCH_VECTOR_REVISION`, in each live workspace with a work item (found under `runWithoutRls({ reason: 'cross-tenant-sweep' })`), as its system user, in pages of 500 (each its own transaction, at most 200 pages of each kind a run), removing any vector of a deleted comment, with a counts-only `SEARCH_INDEX_REBUILT` entry. On demand (`POST /api/t/<slug>/admin/search-index/rebuild`, `admin.manage`): one workspace, every source, as the admin who asked, re-resolved when it runs (`NonRetryableJobError` if they left or lost the key). |
| `rich-text-conversion` | daily, 03:50 UTC; on demand | 2, five minutes apart | Sub-phase 4.1g (decisions 370 and 373): converts every work-item description, item comment and item-template description that holds text and no document into an item-text document, in each live workspace holding such a row (found under `runWithoutRls({ reason: 'cross-tenant-sweep' })`), as its system user, in pages of 500 on the partial pending indexes (each its own transaction, at most 200 pages of each kind a run; the next run continues), locking items then comments in id order, writing conditionally on the ciphertext read, replacing each row's search vector with its time kept; no version, `updatedAt`, mention, bell or per-row audit entry; one counts-only `RICH_TEXT_CONVERTED` per workspace and run that converted something. On demand (`POST /api/t/<slug>/admin/rich-text-conversion`, `admin.manage`, audited `RICH_TEXT_CONVERSION_REQUESTED`): one workspace, as the admin who asked, re-resolved when it runs (`NonRetryableJobError` if they left or lost the key). A converted workspace's run reads nothing (`docs/work-items.md`, "Rich text (4.1g)"). |
| `timesheet-reminder` | weekly, Mondays 09:20 in `NOTIFICATIONS_TZ` | 2 | Sub-phase 3.4c (decision 276): in each live workspace with "Timesheets need approval" on (found under `runWithoutRls({ reason: 'cross-tenant-sweep' })`), as its system user, one `TIMESHEET_REMINDER` bell to every ACTIVE member holding `time.track` who recorded time in last week and has not submitted it, under their preference, deduplicated per person and week. Writes no time and no timesheet (`docs/time-tracking.md`). |
| `calendar-sync-dispatch` | every 15 minutes, UTC | 1 | Roadmap 3.3b (ADR 0011, decision 233): queues one `calendar-sync-connection` per CONNECTED calendar connection of a live workspace and one `calendar-teardown` per connection being disconnected, at most 5,000 of each (found under `runWithoutRls({ reason: 'cross-tenant-sweep' })`), with colon-free job ids bucketed per minute and per quarter hour. Nothing runs while `CALENDAR_SYNC` is closed (`docs/calendar-sync.md`). |
| `calendar-sync-connection` | on demand | 1 | One connection's read-back and push: the dispatcher, the connect callback and `enqueueCalendarSync` after a change to what a member's calendar shows. Re-resolves the member (`resolveMemberContext`; gone or inactive, or sync no longer allowed: the teardown, never a system context), refreshes the token (persisted at rotation), reads the calendar back first (3.3c: a moved day applied as the member or refused and put back, a deleted event no longer pushed, a deleted calendar moving the connection to CALENDAR_REMOVED; `docs/calendar-sync.md`, "The read-back"), then pushes their open assigned items and their projects' milestones through the pure reconcile. A refused token is terminal: REVOKED, destroyed, one `CALENDAR_CONNECTION_REVOKED` as the system user, `NonRetryableJobError`; a throttle is not. The next quarter hour is the retry. |
| `calendar-teardown` | on demand | 3 | One connection's teardown (decision 239): every recorded event deleted remotely first, then the Islestone calendar if empty, then the token with the connection, after its rows; a failed delete keeps its row (PENDING_DELETE) and the job, then the dispatcher, retries; a refused token finishes locally. As the workspace system user. |
| `intake-email-fetch` | on demand | 5, exponential from 30 s | Sub-phase 2.6c (owner decision 122): one inbound email delivery. Enqueued by the webhook (`receiveInboundEmailEvent`) with the delivery's id as the job id, so BullMQ keeps one per delivery. Claims the pending row, retrieves the email from Resend's API, downloads the raw message (pinned hosts, `safeFetch`, a capped read), and makes the request or follow-up in one transaction, as the workspace system user. A settled row is skipped; a message already stored is not stored twice; a failure a retry cannot fix settles the row `FAILED`, and the fifth attempt does too (`docs/intake.md`, "Inbound email (2.6c)"). |
| `comment-email-fetch` | on demand | 5, exponential from 30 s | Sub-phase 5.4d (decisions 715 and 716): one emailed reply to a comment address. Enqueued by the webhook (`receiveCommentEmailEvent`) and by the sweep, one job id per reply and attempt. Claims the pending reply under a lease, reads it from Resend (2.6c's modules), and posts its text above the quoted history as the addressee member's comment (re-resolved, `via: 'email'`) or settles it with its code and, when it was the member's own, one `EMAIL_COMMENT_NOT_POSTED` bell (`docs/intake.md`, "Comment by email (5.4d)"). |
| `comment-email-sweep` | every 15 minutes, at :09 | 1 | Sub-phase 5.4d: per live workspace with pending replies, queues again a reply received more than 15 minutes ago with no live lease. |
| `comment-email-purge` | daily, 04:25 UTC | 1 | Sub-phase 5.4d: deletes settled replies received more than 30 days ago and expired comment addresses, per live workspace as its system user; one counts-only `EMAIL_COMMENTS_PURGED` per workspace. |
| `automation-event-dispatch` | on demand | 3, exponential from 5 s | Sub-phase 5.1a (decisions 612 and 617; `docs/automation-events.md`): one committed automation event, enqueued by the bus's dispatcher after the commit, or by "Run again" naming one rule. Reads the workspace's live, On, unheld rules on the event (at most 500), keeps those whose trigger filter passes, runs at most 100 and records the rest `LIMIT_REACHED`; each execution recorded Pending under `<ruleId>:<stableKey>` (so a repeated job writes nothing twice), counted against the hourly limits, claimed, acted on as the workspace's system user cut to the action's keys, and settled. The attempts cover a database or queue error: a claimed execution is never run twice, and an action's refusal is a Failed execution, never retried (decision 623). |
| `automation-rule-chain-dispatch` | on demand | 3, exponential from 5 s | Sub-phase 5.1a (decision 612): a rule's Next rule after a success or its Otherwise rule after its conditions failed, enqueued by the dispatcher with the rule's delay; runs on its source's event one deeper, keyed `<sourceExecutionId>:next|otherwise`, only while the rule is On and not held. |
| `automation-watchdog` | every 5 minutes, at :03 | 1 | Sub-phase 5.1a (decision 623): per live workspace with executions, an execution Running past its rule's timeout (15 minutes when unset) becomes Timed out and one still Pending after 30 minutes becomes Failed `NEVER_STARTED`, each a conditional write. Holds no rule. The cross-workspace find is `runWithoutRls({ reason: 'cross-tenant-sweep' })`. |
| `automation-execution-purge` | daily, 03:35 UTC | 3, exponential from 1 minute | Sub-phase 5.1a (decision 628): deletes executions older than 90 days, in pages of 1,000 (at most 100 a workspace a run), and hourly usage counts older than two days, as each workspace's system user; one counts-only `AUTOMATION_EXECUTIONS_PURGED` per workspace that lost rows. The cross-workspace find is `runWithoutRls({ reason: 'cross-tenant-sweep' })`. |
| `api-idempotency-purge` | hourly, at minute 23 | 2, five minutes apart | Sub-phase 5.2b (decision 643; ADR 0020): deletes the `ApiIdempotentRequest` rows past their 24 hours. The workspaces holding one are found across workspaces (`runWithoutRls({ reason: 'cross-tenant-sweep' })`, deleted workspaces skipped); each is purged in its own context as its system user, in pages of 5,000 (at most 100 pages a run). Counts in the log only: a row is a cache of an answer, never a record. A run that misses a row loses nothing, because a request that meets an expired row takes it over (`docs/api.md`, "Idempotent requests"). |
| `api-key-expiry` | daily, 07:40 in `NOTIFICATIONS_TZ` | 2, five minutes apart | Sub-phase 5.2a (decision 649; ADR 0020): one `API_KEY_EXPIRING` bell to the person of every live key, in a live workspace, whose expiry falls in the next seven days, read once across workspaces on the partial index `TenantApiKey_expiring` (`runWithoutRls({ reason: 'cross-tenant-sweep' })`, at most 50,000 keys) and written in each workspace's context as its system user, under the person's preference; deduplicated per key and expiry, so a retry or a second run the same day writes nothing more. A key with no expiry is never read. Writes no key: expiry itself is checked when a key is verified. Before the 08:10 digest that carries the reminder by email (`docs/notifications.md`, "API keys (5.2a)"). |
| `webhook-delivery` | on demand, delayed by the retry schedule | 1 | Sub-phase 5.2c (decisions 655 and 656; `docs/webhooks.md`): one attempt of one delivery, as the workspace's system user. Claims the row with a two-minute lease (`SENDING`), posts it through `safeFetch` (`src/app-layer/events/webhook-send.ts`: https, the address checked on this attempt, no redirect, 10 seconds, the response read to 1 KB and dropped), records a `WebhookDeliveryAttempt` and settles: Succeeded, Failed, or Waiting with the next attempt's time (eight attempts, ±20 % jitter, a 429's `Retry-After` up to 6 hours). At most four in flight a webhook: a fifth is put back 30 seconds. A webhook Off, held or deleted cancels the delivery. Its own BullMQ attempt is one: the retry schedule is the delivery's, and the sweep re-queues a job that was lost. Enqueued by `automation-event-dispatch` after its rules, by "Send test" and by "Send again" (`ON_DEMAND_JOBS`). |
| `webhook-delivery-sweep` | every 5 minutes, at :01, :06, … | 1 | Sub-phase 5.2c (decision 656): across workspaces (`cross-tenant-sweep`), each worked in its own context as its system user: an attempt whose lease lapsed is recorded `TIMED_OUT` and tried again, or the delivery failed after the eighth; a delivery due more than a minute ago is queued again (its job was lost); a webhook On whose deliveries have all failed for 3 days, at least 20 of them, is put on hold with its `WEBHOOK_HELD` bell. |
| `webhook-delivery-purge` | daily, 03:45 UTC | 3, exponential from 1 minute | Sub-phase 5.2c (decision 657): deletes the deliveries older than 30 days (their attempts by cascade), per live workspace as its system user in bounded pages, each committed on its own, one counts-only `WEBHOOK_DELIVERIES_PURGED` per workspace. |
| `import-dry-run` | on demand | 1 | Sub-phase 5.5a (decision 731; `docs/imports.md`): one import's dry run, as the person who asked, re-resolved (`IMPORTER_GONE`, `IMPORTER_REFUSED` otherwise): the CSV file read once into the encrypted staged copy and deleted, every row planned, the counts and the people written. Nothing of the workspace is written. A failure stops the import `FAILED` with its code; the watchdog's next look or a new dry run is the retry. |
| `import-write` | on demand | 1 | Sub-phase 5.5a (decision 735): one chunk of an import, at most 100 items or 30 seconds, in one transaction in the project's write queue under the graph lock with `app.import_id` set, as the importing person re-resolved; then the next chunk (`importJobId`, one job id a chunk), and at the end the outcome counts and the `IMPORT_COMPLETED` bell. A stale or duplicate chunk finds the cursor moved and writes nothing; at most three imports write at once in the deployment (decision 740). Closed by `IMPORTS`, it does nothing. |
| `import-undo` | on demand | 1 | Sub-phase 5.5a (decision 733): an undo's soft delete of the items an import created and nobody changed, as one group, as the person who asked (`admin.manage` and `work_items.delete`), re-resolved. |
| `import-watchdog` | every 15 minutes, at :09, :24, :39, :54 | 1 | Sub-phase 5.5a: an import in `CHECKING`, `IMPORTING` or `UNDOING` that has not moved for 30 minutes gets its job again, read across workspaces (`runWithoutRls({ reason: 'cross-tenant-sweep' })`, at most 500); a stale duplicate finds the cursor moved. Closed by `IMPORTS`, it does nothing. |
| `import-staged-purge` | daily, 03:37 UTC | 2 | Sub-phase 5.5a (decision 731): deletes the staged copy of imports completed, undone or cancelled more than 30 days ago (`stagedPurgedAt`), and cancels an import never started and left 30 days, deleting its file. |
| `chat-event` | on demand | 3, exponential from 10 s | Sub-phase 5.4a (`docs/chat.md`): Slack's `app_uninstalled` or `tokens_revoked` for a connection, enqueued by the events receiver (`receiveSlackEvent`, one job id per Slack event id) or by a call Slack refused for its credential (`stopOnRefusedCredential`). Moves the connection to Stopped in Slack with its token destroyed in the same write, audits `CHAT_STOPPED` and rings `CHAT_CONNECTION_STOPPED` to the holders of `integrations.manage` (`stopChatConnectionAtProvider`, as the workspace's system user; a connection already stopped changes nothing). |
| `chat-preview` | on demand | 1 | Sub-phase 5.4a (decisions 708, 709 and 712): one `link_shared` event's item previews, enqueued by the events receiver after its signature, the connection, the composer and the event's dedupe. Re-reads the poster's link and member (`resolveMemberContext`), asks `conversations.info` and sends nothing unless the channel is the organisation's own, reads each linked item as the poster and sends `chat.unfurl` with its key, title, status, assignee, due date and project key; an unlinked poster gets Slack's own prompt. One attempt: a preview late is worth nothing. |
| `chat-teardown` | on demand | 5, exponential from 30 s | Sub-phase 5.4a (decision 701; the map's rule 25): a disconnected connection's removal, enqueued by `disconnectChatConnection` (one job id per connection). Calls `apps.uninstall` with the connection's own token first (a token Slack no longer honours counts as already removed), then deletes the connection's chat channels (5.4b), the linked accounts and the connection, as the workspace's system user; one `CHAT_TORN_DOWN` (`channelsRemoved` among its counts). |
| `chat-channel-post` | on demand | 1 (the job queues its own next attempt) | Sub-phase 5.4b (decisions 710 to 712; `docs/chat.md`, "Chat channels"): one automation rule's post to one chat channel, enqueued by Notify after its bells commit (`queueChatChannelPosts`, job id `chat-channel-post-<execution>-<channel>-<attempt>`). As the workspace's system user it reads the rule, the channel and the item (under the rule's scope) again, asks `conversations.info` whether the channel is still the organisation's own and calls `chat.postMessage` (`runChatChannelPost`). A 429 is tried again after its `Retry-After` (1 to 60 s), a 5xx or a lost answer after 5 then 30 s, three attempts in all, each queued by the job with its delay; Slack's removals and a channel found shared stop the channel with one `CHAT_CHANNEL_REMOVED` bell; any other answer is final. |
| `import-source-expiry` | daily, 03:40 UTC | 2 | Sub-phase 5.5b (decision 722): removes every connected import source unused for 30 days (its last use, else its connection) once no import of it is checking, importing or undoing, read across workspaces (`runWithoutRls({ reason: 'cross-tenant-sweep' })`, at most 500 a run), each re-read under its row lock in its workspace's context as the system user; the credential is destroyed, the row kept, audited `IMPORT_SOURCE_REMOVED` (`reason: 'unused'`). Closed by `IMPORTS`, it does nothing. |
| `tenant-dek-rotation` | on demand | 1 | The per-workspace DEK sweep: re-encrypts every `v2:` ciphertext from the previous DEK to the new one, then clears `Tenant.previousEncryptedDek`. Enqueued by `rotateTenantDek` (`POST /api/t/:slug/admin/tenant-dek-rotation`). Reports progress (`phase`, counts) through the job, which the route's GET returns. |

The two rotations, `intake-email-fetch`, `comment-email-fetch`, the two automation dispatches, `webhook-delivery` and the three chat jobs are listed in `ON_DEMAND_JOBS`
(`tests/guards/runtime-wiring-coverage.test.ts`) with the code that enqueues
them, which the guard checks (`intake-email-fetch` acts for nobody and runs as
the workspace system user). A rotation's payload carries `initiatedByUserId`, and the
job resolves that person again when it runs (`resolveRotationActor`,
`src/app-layer/jobs/rotation-actor.ts`): while they are an ACTIVE member holding
`admin.tenant_lifecycle` the job acts as them; otherwise it still finishes, as
the workspace system user, and its audit entries and result record who asked
and why they were not acted for. That fallback is an owner decision
(2026-11-19) for the two rotations only; every other job that does what a
person asked stops when that person does not resolve (`docs/encryption.md`,
"Who a rotation acts as").

Each executor names the payload fields it forwards (`NamesEveryField`), so a
field added to a payload fails `tsc` until it is forwarded or left out on
purpose: a dropped `tenantId` would turn a one-workspace run into a drain of
every workspace. `tests/guards/executor-payload-forwarding.test.ts` refuses an
executor that ignores its payload.

## Adding a job

1. A key in `JobPayloadMap` with its payload interface, and its
   `JOB_DEFAULTS` entry (`tsc` requires both).
2. `executorRegistry.register('<name>', async (payload) => …)` in
   `executor-registry.ts`, the body wrapped in `runJob` (below) and the
   payload fields named.
3. Either an entry in `SCHEDULED_JOBS`, or an `ON_DEMAND_JOBS` entry with its
   reason in `tests/guards/runtime-wiring-coverage.test.ts`. A job that is
   neither fails CI: it would never run.
4. A job that resolves people to mail must check that their workspace is
   live (`tests/guards/cross-tenant-recipient-liveness.test.ts`).
5. Nothing the worker reaches may import the NextAuth seam or import
   `next/headers`, `next/navigation` or `server-only` statically
   (`tests/guards/worker-import-graph.test.ts`): the worker is plain Node.

A job that writes rows needing a `User` foreign key and acts for nobody uses
`buildTenantSystemJobContext` (`src/app-layer/context-system.ts`): the
workspace's system user, `sys_<tenantId>`, which the database refuses as a
sign-in, membership, credential or session. The call that first creates it
writes one `SYSTEM_USER_CREATED` audit entry in the same transaction (owner
decision, 2026-11-19). A job that does what a person
asked resolves that person's membership again when it runs
(`resolveInitiatorContext`, `resolveMemberContext`); a `null` is a refusal,
never a reason to fall back to a system context.

## Running it

```bash
docker compose up -d          # Redis with noeviction and a password, Postgres
npm run scheduler             # register the repeatable jobs once (tsx)
npm run worker                # the long-running worker (tsx)
npm run build:worker          # bundle worker, scheduler and healthcheck into dist/ (esbuild)
node dist/worker-healthcheck.mjs   # exit 0 when the heartbeat is fresh
```

The worker reads `REDIS_URL` and the database variables from the
environment (`.env.local` is not loaded by `tsx`; export it first). It also
registers the schedules itself at boot, so a skipped scheduler step does not
leave the crons unregistered. On SIGTERM it stops taking jobs, waits for the
running ones, flushes the audit-stream buffers and the telemetry, and exits.

## Redis

- **`REDIS_URL` is required in production and must carry a password**:
  `src/env.ts` refuses the value, and `src/instrumentation-node.ts` refuses
  the start, naming the variable.
- **The eviction policy must be `noeviction`**: an evicting Redis drops
  queued jobs under memory pressure. `docker-compose.yml` sets it, and the web
  process checks it at boot (`verifyRedisEvictionPolicy`): an error in the log
  in production, a warning elsewhere, never a refusal to start, because a
  managed Redis may not answer `CONFIG GET`.
- The rate limiter's Upstash store (`RATE_LIMIT_MODE`) is a separate service
  and is not this Redis.
