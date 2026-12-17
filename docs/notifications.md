# Notifications

Sub-phase 1.6. Two channels, one per audience:

- **The bell** (in-app): a `Notification` row per user and workspace, pushed
  live over server-sent events and listed by the notification routes.
- **Email**: a `NotificationOutbox` row per message, sent later by the outbox
  drain, so a request never waits on a mail relay and a failed send is
  retried.

Copied and edited from inflect-compliance's notification modules at
`5528464fc54a8681956f3b9ce23ca9c075f0420e` and from its
`docs/scheduled-notification-system.md` (`PROVENANCE.md`, "Copied: jobs,
notifications and observability"). Only the work-item kinds are ported; due
reminders arrived in 2.2; the bell UI came with the application shell in 1.7
(`docs/app-shell.md`). Sub-phase 2.7c (owner decisions 132 to 136) added the
Inbox, per-member preferences, the waiting-on email, the daily digest that
replaced 1.6's unwired due digest, retention and Settings → Notifications
(see "The Inbox", "Preferences", "The daily digest" and "Retention" below).
Sub-phase 2.7d (owner decisions 127 to 130) added the mention bell and email
(see "Mentions" below). Sub-phase 2.7e (owner decisions 138 to 142) added
recipient lists and their send-time resolver (see "Recipient lists" below).

## Tables

All four are workspace tables with the usual row-level security
(`tenant_isolation`, `tenant_isolation_insert`, `superuser_bypass`, FORCE) and
a two-workspace test (`tests/integration/notification-tables-isolation.test.ts`;
`tests/integration/notification-preferences.test.ts` for the preferences).

| Table | What | `app_user` |
|---|---|---|
| `Notification` | One bell row: `type`, `title`, `body`, `linkUrl`, `read`, a unique `dedupeKey`; since 2.7c `readAt`, `archivedAt` (the Inbox's Done) and `workItemId` (`(workItemId, tenantId)` → `WorkItem`, `ON DELETE SET NULL ("workItemId")`: a purged item leaves the row and its link). | SELECT, INSERT, UPDATE, DELETE |
| `NotificationPreference` | 2.7c: one row per member and type (`@@id([tenantId, userId, type])`): `inApp`, `emailDelivery` (`OFF`, `IMMEDIATE`, `DAILY`; a CHECK allows `IMMEDIATE` only for `WORK_ITEM_ASSIGNED`, `WORK_ITEM_WAITING_ON` and, since 2.7d, `WORK_ITEM_MENTIONED`). `(tenantId, userId)` → `TenantMembership`, cascade: a removed member's rows go. No row is the type's default. | SELECT, INSERT, UPDATE, DELETE |
| `NotificationOutbox` | One email: recipient, subject, text and HTML body, `status` (`PENDING` / `SENT` / `FAILED`), `attempts`, `sendAfter`, `lastError`, a unique `dedupeKey`. | SELECT, INSERT, UPDATE |
| `TenantNotificationSettings` | Per workspace: email on or off, sender name and address, a BCC mailbox, the muted bell types. | SELECT, INSERT, UPDATE |

The outbox and the settings row are never deleted by the application; a
workspace purge cascades as the table owner. The outbox's `toEmail` is
personal data and is encrypted in place by the PII extension
(`src/lib/security/pii-middleware.ts`); `subject`, `bodyText` and `bodyHtml`
are classified not-sensitive in `tests/guards/encryption-manifest-coverage.test.ts`
(they are generated from templates, and the drain must read them to send).

The bell's column is `body`, not inflect's `message` (ADR 0006 bans the word
in identifiers), and the settings' BCC column is `bccMailbox`, inflect's
`complianceMailbox`.

## The bell

Five writers, all in `src/app-layer/notifications/`:

| Writer | Type | Dedupe key |
|---|---|---|
| `createAssignmentNotification` (`assignment.ts`) | `WORK_ITEM_ASSIGNED`; `WORK_ITEM_WAITING_ON` (2.4b: the person an item now waits on, unless they named themselves) | `tenant:TYPE:item:user:YYYY-MM-DD` |
| `createWatcherNotifications` (`watcher.ts`) | `WORK_ITEM_WATCH_UPDATE` | per watcher, item, kind, discriminator and day |
| `createWorkItemDueNotification(s)` (`work-item-due.ts`, 2.2) | `WORK_ITEM_DUE` | `tenant:WORK_ITEM_DUE:window:item:user:YYYY-MM-DD` (the run day in `NOTIFICATIONS_TZ`) |
| `createMentionNotifications` (`mention.ts`, 2.7d) | `WORK_ITEM_MENTIONED` (a person newly mentioned in a comment or a description, never the author) | `tenant:WORK_ITEM_MENTIONED:item:<commentId or description>:user:YYYY-MM-DD` |
| `createIntakeNotifications` (`intake.ts`, 2.6a) | `INTAKE_REQUEST_RECEIVED` (the project's notify list, never the sender), `INTAKE_REQUEST_WOKEN` (whoever snoozed it) | `tenant:TYPE:request:user` (WOKEN also per wake day); recipients re-checked for `intake.view` ([docs/intake.md](intake.md)) |

Each one, in order:

1. asks `isInAppTypeEnabled` (`settings.ts`) which of its recipients the type
   may ring, and writes no row for the others: not a row, not an event. Since
   2.7c that is each recipient's preference under the workspace's mute list
   (`memberDeliveries`: the settings row and the batch's preference rows, two
   reads for the whole batch, never one per recipient). It is the only check
   a bell writer makes; there is no second path;
2. inserts with `createMany({ skipDuplicates: true })`, so a repeat the same
   day collapses and the caller's transaction is never aborted by a unique
   violation;
3. for each person whose row it inserted, records a content-free
   `{ kind: 'notification', userId }` change notice in the transaction it
   writes in (`recordNotice`, sub-phase 4.3a, decision 426), published after
   the commit on the workspace's change-notice channel, so a bell a job
   writes reaches the person's open tabs too. Nothing is read back: the
   bell refetches its rows through the API (docs/live-updates.md, "The
   bell").

The work-item writers fill `workItemId` (2.7c); the intake bells leave it
NULL.

`in-app-types.ts` lists the mutable types, built from the writers' copy
tables, so a listed type always has a writer that honours its mute
(`tests/unit/notifications/in-app-types.test.ts`). The links are the caller's:
2.3 owns the work-item route and its path helper.

The work-item usecases (sub-phase 2.2, `docs/work-items.md`) call them after
their transaction commits, each in a short transaction of its own, swallowing
errors: an assignment rings the assignee (the email is an outbox row written
inside the transaction; a bulk assign sends one digest); a state change, a
comment, an assignment and a material edit ring the item's ACTIVE watchers,
never the actor; and a due date on the 7, 1 or 0-day window rings the
assignee and the person the item waits on, as does the daily
`work-item-due-notification` job (owner decision 137, 2.7a: the same
`WORK_ITEM_DUE` type and windows, so one mute governs both; the waited-on
person's copy reads "waiting on you"; an unassigned item still rings the
person it waits on; one row when they are the same person; only ACTIVE
members; naming who an item waits on rings today's window for them too). A due date is
date-only: its day is read from the value's UTC date parts and never shifted
by a zone; only "today" is computed in `NOTIFICATIONS_TZ`.

### Routes

| Route | Method | What |
|---|---|---|
| `/api/t/<slug>/notifications` | GET | Without `view`: the caller's own bell rows in this workspace not marked Done, the newest 50 (the bell). With `view=unread\|all\|done` (2.7c): one Inbox page, cursor-paginated (`limit`, `cursor`; docs/pagination.md), optionally of one `type`, with `unreadCount`. |
| `/api/t/<slug>/notifications/<id>` | PUT | Mark one read (body `{}`, the bell's call); a row that is not the caller's is a silent no-op. |
| `/api/t/<slug>/notifications/<id>` | PATCH | 2.7c: `{ read?, done? }`: read or unread, Done or back in the Inbox; Done also marks it read. Another member's row is a silent no-op. |
| `/api/t/<slug>/notifications/bulk` | POST | 2.7c: `{ action: 'mark-all-read' }`, or `{ action: 'update', ids (≤ 200), read?, done? }`; only the caller's rows change. |
| `/api/t/<slug>/notification-preferences` | GET, PUT | 2.7c: the caller's preferences (see "Preferences"). |

Every role may read and change its own bell and Inbox (`assertCanRead`); no
route takes a permission key, because nobody acts on anybody else's rows: the
repository filters every read and write by user and workspace
(`tests/integration/notification-per-user-scope.test.ts`).
The bell hears its live updates through the change-notice stream
(`GET /api/t/<slug>/change-notices`, sub-phase 4.3a; docs/live-updates.md):
a `notification` notice naming the person makes it refetch its rows,
debounced 500 ms, and it polls every 5 minutes while the stream is live and
every 60 seconds while it is down. The stream re-checks its person's
membership and session every minute and ends at once on an `access` notice,
and the notices travel through Redis, so every process's streams hear every
process's writes. 1.6's in-process bus, the `/notifications/stream` route and
`NEXT_PUBLIC_NOTIFICATIONS_SSE` are retired.

## Email

### Enqueue

`enqueueEmail(db, input)` (`enqueue.ts`) takes a typed payload per
`EmailNotificationType` (`EmailPayloadByType`, exhaustive), builds the
message from its template, and inserts a PENDING outbox row. It skips the
write when the workspace turned email off. The dedupe key is
`tenant:type:hashForLookup(address):entity:day`: the address is hashed, so
the key holds no personal data, and a repeat the same day is skipped without
aborting the caller's transaction
(`tests/integration/notification-enqueue-duplicate-in-transaction.test.ts`).

The member templates, react-email components rendered to HTML with a
plain-text twin (`templates.ts`, `email/`):

- `WORK_ITEM_ASSIGNED`: the assignee's notice.
- `WORK_ITEM_WAITING_ON` (2.7c): the person an item now waits on, and who
  set it.
- `NOTIFICATION_DIGEST` (2.7c): the daily digest (see "The daily digest").
- `WORK_ITEM_MENTIONED` (2.7d): who mentioned the person, on which item, with
  a link; never the text (see "Mentions").

`DUE_DIGEST` is retired (2.7c, owner decision 133): it never had a caller, its
dispatcher and template are gone, and its payload type is `never`, so nothing
can enqueue one. The enum value stays because Postgres cannot drop it.

The immediate emails ask the member's preference first (`emailDeliveryFor`,
the same resolution as the bell's): `enqueueAssignedEmail` (inside the
assigning transaction), the waiting-on email (in the waiting-on bell's
short transaction after the commit) and the mention email (in the mention
bell's, 2.7d, one batch read for its recipients through `memberDeliveries`)
are written only while the choice, under the workspace's email switch, is
`IMMEDIATE` (the default for all three). A DAILY
choice leaves the bell row to the digest.

Every link goes through `appLink` (`app-link.ts`), absolute against
`NEXT_PUBLIC_APP_URL`: a relative link opens nothing in a mail client
(`tests/unit/notification-templates.test.ts`).

### The drain

`processOutbox` (`processOutbox.ts`) reads PENDING rows due now, oldest first,
and for each one:

1. **claims** it with a conditional update that bumps `attempts` and moves
   `sendAfter` forward by a lease (`OUTBOX_CLAIM_LEASE_MS`, 15 minutes), so
   a second pass running at the same time, or the next tick, cannot send it
   again while the first send is in flight;
2. sends it through the mailer, from the workspace's sender and with its BCC
   mailbox;
3. settles it `SENT`, or back to `PENDING` with its original `sendAfter` and
   the error (retried next pass), or `FAILED` on the last attempt
   (`maxAttempts`, 3).

A workspace with email turned off is skipped, not failed. Called without a
workspace it drains every workspace (the scheduled job); with one, only that
workspace (the admin action).

The job `notification-outbox-flush` runs it every ten minutes (see
`docs/jobs.md`).

### Outsiders as recipients (2.6b)

A public intake form's requester is not a member, so no member's
preference or membership applies to them. Four email types are
written for them, each from inside the transaction that decides it, with the
decrypted address passed to `enqueueEmail`: `INTAKE_CONFIRM_ADDRESS` (when
they ask for updates; deduplicated per address and form a day, so one form
cannot be used to mail an address repeatedly), and, only after they confirm
their address, `INTAKE_ACCEPTED`, `INTAKE_DECLINED` (never for spam) and
`INTAKE_MERGED` (deduplicated per request). Each names the form and the
request's short reference, never the text the requester typed, and links
nowhere into the app (the confirmation page is outside it). The workspace's
email switch applies as for every other email. See `docs/intake.md`,
"Public forms (2.6b)".

From 2.6c an emailed request's sender is such a recipient too.
`INTAKE_RECEIVED_ACK`, added in a migration of its own, acknowledges a new
emailed request, only when the sender check is `VERIFIED` (owner decision
123), once per request; it names the reference only and carries a
`Reply-To`: the request's reply address, so the sender's reply threads onto
the request. `NotificationOutbox.replyTo` holds it (our own intake address,
not personal data), and the mailer passes it to nodemailer. A `VERIFIED`
sender's address counts as confirmed, so the accepted, declined and merged
notices reach it; nothing is ever sent to an unauthenticated sender, to an
auto-reply or bounce, or about a follow-up. See `docs/intake.md`, "Inbound
email (2.6c)". Outbound mail goes through Resend's SMTP once an operator
configures it (`docs/deployment.md`, "Email (Resend)").

### Sender address

The `From` header is the workspace's `defaultFromEmail`, and when the
workspace has no settings row, the deployment's `SMTP_FROM`
(`deploymentSenderAddress` in `src/lib/email/sender-identity.ts`, the single
owner of that fallback). With neither, the placeholder
`UNCONFIGURED_SENDER`, an address under the reserved `.invalid` domain, which no relay accepts, so a deployment that
forgot to configure a sender fails loudly. `defaultFromEmail` has no column
default on purpose; `defaultFromName` defaults to `Islestone`
(`tests/unit/notification-sender-fallback.test.ts`,
`tests/integration/notification-settings-column-default.test.ts`).

### The transport

`src/lib/mailer.ts`. With `SMTP_HOST` set, `initMailerFromEnv` (run at start by
`src/instrumentation-node.ts` and the worker, and lazily by the first send of
a module copy nothing initialised) installs the SMTP transport: `nodemailer`
(MIT-0, ADR 0007 E8), port `SMTP_PORT` (587 by default, 465 for implicit TLS),
credentials when both `SMTP_USER` and `SMTP_PASS` are set, and the sender from
`deploymentSenderAddress()`. Its log line names the host, port and sender and
whether credentials are set, never the password.

Without `SMTP_HOST`, mail stays on the console sink: each message is logged,
`sendEmail` reports `delivered: false`, and the drain still claims and settles
rows. Production says so at WARN at start and for every dropped message.

No log line carries a recipient's address, the subject or the body: the mailer
logs the lookup hash of each address (`hashForLookup`, the hash `User.emailHash`
and the dedupe key use) and the template (`recipientLogFields`; owner decision
2026-11-19). `tests/unit/mailer.test.ts` fails if a plain address reaches a log
call.

## Settings

`GET` and `PUT /api/t/<slug>/notification-settings` (`admin.manage`): email
on or off, sender name and address, the BCC mailbox, the muted bell types,
the outbox counts by status, and the list of mutable types. A change is
sanitised (`sanitizePlainText` on the sender name) and audited
(`NOTIFICATION_SETTINGS_UPDATED`).

`POST /api/t/<slug>/notification-settings/run-job` with `{ "jobType": "processOutbox" }`
(`admin.manage`) drains this workspace's outbox now, at most 100 rows, and
writes a `NOTIFICATION_OUTBOX_PROCESSED` audit entry with the counts.

Settings → Notifications (`/t/<slug>/settings/notifications`, 2.7c, owner
decision 136) is the page over these routes: the email switch, the sender,
the BCC mailbox, the in-app mutes, the outbox counts and "Send queued email
now". It is behind the Settings gate (`settingsPageAccess`), and offers the
settings only to a caller the API admits (`mayManageNotificationSettings`,
asked on the server: `admin.manage` and the admin tier); anybody else is told
so and nothing is read. These settings are the ceiling members' preferences
show.

## The Inbox (2.7c)

`/t/<slug>/inbox` (owner decision 134; `src/components/inbox/`): the member's
own notifications as the tabs Unread, All (not Done) and Done (ADR 0006: Done
is the Inbox's archive verb), optionally of one kind, newest first, with
"Load more". Each row opens (marking it read and following its link), is
marked read or unread, and is marked Done, or on the Done tab moved back;
Done goes through the undo toast (`SITE_CONTRACTS` in
`tests/guards/undo-toast-coverage.test.ts`). "Mark all read" clears the
unread count. While focus is in the list, J and K move the selection, E marks
it Done and U toggles read (`useKeyboardShortcut` with `within`: a bare key is
never bound for the whole page). The bell's list leaves Done rows out, and its
"View all" link opens the Inbox.

## Preferences (2.7c)

Owner decision 132. Per member and notification type, the bell on or off and
email off, at once or in the daily digest. One client-safe module holds the
rules, `src/lib/notifications/preferences.ts`:

- `PREFERENCE_TYPES`: the types a bell writer emits (held equal to
  `listInAppNotificationTypes`); `GENERAL` has no row.
- `PREFERENCE_DEFAULTS`, exhaustive over `NotificationType`: the bell on for
  every type; email `IMMEDIATE` for assigned, waiting on and mentions,
  `DAILY` for due dates and watched items, `OFF` for intake.
- `IMMEDIATE_EMAIL_TYPES`: assigned, waiting on and, since 2.7d, mentioned
  (the CHECK, widened in `20261205120200_mentions`, holds the same list).
- `resolveDelivery`: the member's row (or the default) under the workspace's
  `TenantNotificationSettings`, the ceiling: a type the workspace muted rings
  nobody, and with its email switch off nobody is mailed. A member's choice
  only narrows. The digest lists a type's unread bell rows, so `DAILY` with
  the bell off sends nothing (`BELL_OFF`), except for due dates, which the
  digest reads from the items (`DIGEST_READS_ITEMS`).

`GET /notification-preferences` returns one row per type: the choice, whether
it is the default, what the writers do, the cap and its reason, and the email
choices the type offers. `PUT { rows }` changes some types, or `{ type, reset:
true }` returns one to its default (its row is deleted); `IMMEDIATE` where it is
not offered is a 400 `IMMEDIATE_NOT_OFFERED`, `DAILY` with the bell off a 400
`DAILY_NEEDS_IN_APP`; a change is audited `NOTIFICATION_PREFERENCES_UPDATED`
with the changed types, before and after. The page is
`/t/<slug>/inbox/preferences`: the grid from the server, a capped cell
disabled with its reason.

## The daily digest (2.7c)

Owner decision 133. The job `notification-digest`
(`src/app-layer/jobs/notification-digest.ts`) runs at 08:10 in
`NOTIFICATIONS_TZ`, after the 08:00 due bells. For each LIVE workspace (a
soft-deleted one keeps its memberships, so it resolves the live workspaces
itself: `tests/guards/cross-tenant-recipient-liveness.test.ts`) whose email is
on, for each ACTIVE member with something `DAILY`, in pages of 200 members, it
writes one `NOTIFICATION_DIGEST` email through `enqueueEmail` with:

- their open work items due soon (overdue, today, or within `DUE_SOON_DAYS`),
  assigned to them or waiting on them, when their due-date email is `DAILY`;
- the unread notifications still in their Inbox, created in the last 24
  hours, of the other types they receive daily (the due bells are never
  listed: the due section replaces them).

Everything is re-checked when the digest is built: the item is live, in a live
and unarchived project, and visible to the member's role
(`resolveProjectVisibility`; a GUEST sees none until 8.4); a notification
whose item is gone is dropped; an intake notification goes only to a member
who still holds `intake.view`. Each section shows at most 50 lines and counts
the rest. The email carries keys, titles, due dates and the bell rows' stored
copy, never a description or a comment. It is deduplicated per workspace,
address and day (`enqueueEmail`), so a retry mails nobody twice
(`tests/integration/notification-digest.test.ts`).

## Mentions (2.7d)

Owner decisions 128 and 130 ([docs/work-items.md](work-items.md), "Mentions
(2.7d)"). A person's own comment or description that newly mentions an
active member who can see the project records a `Mention` row in the write's
transaction; after the commit `emitMentionBells` (`work-item-shared.ts`)
rings them, never the author, in one short transaction:

- the bell, `WORK_ITEM_MENTIONED`, through `createMentionNotifications`
  (`mention.ts`), which asks `isInAppTypeEnabled` first like every writer:
  "Ada Lovelace mentioned you in a comment on ISL-12 "Title"." (or "in the
  description of"), linked to the item;
- the email, `WORK_ITEM_MENTIONED` (`email/work-item-mentioned.tsx`), when the
  person's mention preference resolves to `IMMEDIATE` (the default), deduped
  per address, source and day by `enqueueEmail`; with `DAILY` the bell row is
  listed in the digest instead.

Neither carried the comment's or the description's text (decision 130):
both are encrypted, and the bell's `body` and the outbox are plaintext. From
5.4d (decision 714) the mention email **of a comment** carries the comment's
text and a reply address while comment by email is open ("Comment by email
(5.4d)" below); the bell and the description's mention email still do not. The
comment's watcher fan-out skips the people it just mentioned, who were added
as watchers in the same write (decision 128), so they get one notification,
not two. Machine-made text (intake accept, templates, repeat copies) records
and rings nobody (decision 129).

## Recipient lists (2.7e)

Owner decisions 79 and 138 to 142 (ADR 0006 "Recipient list"; the map
`docs/porting/maps/2.7.md`, part 6). A recipient list is a named set of people
to notify: the workspace's (`RecipientList.projectId` NULL) or one project's,
its people in `RecipientListMember` (each an ACTIVE member when added; the
membership FK cascades, so a removed member leaves every list). Lists are
archived and restored, never deleted (decision 141; `app_user` holds no
DELETE on them). Migration `20261206120000_recipient_lists`.

**One resolver, at send time.** `resolveListRecipients(db, tenantId, { listIds,
projectId?, alsoUserIds?, may })` (`src/app-layer/notifications/recipient-list.ts`)
is the only reader of a list for sending; every later feature that names a list
(reviews in 2.8, checklists, notify actions, reports, minutes) calls it. The
stored membership is never "may receive": each call re-checks that the
workspace is live (it is a member of the census in
`tests/guards/cross-tenant-recipient-liveness.test.ts`), that the list is
live and the workspace's or the named project's, and, for each person, that
they are an ACTIVE member whose permissions hold what the caller asks (`may`)
and whose role sees the project. Each person is counted once across the lists
and `alsoUserIds`. The bell or email writer then asks the person's own
preference (`isInAppTypeEnabled`, `emailDeliveryFor`), as for every
notification.

Two callers today:

- **An item's watchers** (decision 139). `POST /work-items/:id/watchers/recipient-list
  { listId }` (`work_items.edit`) copies the people the list resolves to (who
  read work items and see the item's project) onto the watchers, as ordinary
  watchers each free to stop watching; the rest are skipped and counted. One
  audit entry, `WORK_ITEM_WATCHERS_ADDED_FROM_LIST`, names the list and the
  people added. Nobody is notified, as adding a watcher notifies nobody.
- **A project's intake** (decision 142). `ProjectIntake.recipientListId` names
  one list beside the notify list's member rows; a new request's
  `INTAKE_REQUEST_RECEIVED` bell rings the union, each person once, who hold
  `intake.view`, never the sender (`notifyIntakeReceived`). An archived list
  rings nobody until it is restored.

## Reviews (2.8a)

Owner decision 161 ([docs/work-items.md](work-items.md), "Reviews (2.8a)"; ADR 0009). Four bell types, written by `createReviewNotifications` / `createReviewNotificationBatch` (`src/app-layer/notifications/review.ts`), which ask `isInAppTypeEnabled` first like every writer and set `workItemId`:

| Type | To | Default |
|---|---|---|
| `WORK_ITEM_REVIEW_REQUESTED` | each reviewer when their step opens, or when they are added to an open one; worded "has no reviewers left" to the assignee and whoever sent the round when a step is left with nobody | bell; email at once |
| `WORK_ITEM_REVIEW_DUE` | the pending reviewers of an open step due today, on the next working day, or overdue (once), from the 08:00 `work-item-due-notification` job | bell; daily digest |
| `WORK_ITEM_REVIEW_RETURNED` | the assignee and whoever sent the round, when a reviewer returns the item | bell; email at once |
| `WORK_ITEM_REVIEW_COMPLETED` | the same people, when a round completes | bell only |

Immediate email is offered for requested and returned: decision 132's `IMMEDIATE_EMAIL_TYPES` and the CHECK `NotificationPreference_immediate_types` gain the two (migration `20261208120600_reviews`). The emails (`EmailNotificationType.WORK_ITEM_REVIEW_REQUESTED`, `WORK_ITEM_REVIEW_RETURNED`; `email/work-item-review.tsx`) go to a person whose preference resolves to `IMMEDIATE`, deduped per address, step and day. After the commit `emitReviewNotices` (`work-item-shared.ts`) rings them; nobody is told of their own act, and a response then fans out to the watchers (kind `reviewed`), skipping the people the review bells reached. The bells and emails name who, which item and which step; never the response text (decision 157).

The reminders are deduplicated per window, step and person (a step's due day is fixed when it opens): ACTIVE members whose role sees the project, live items in live, unarchived projects, in pages of 500. The digest lists the day's unread review rows of a member's daily types, like the other work-item types.

## Calendar changes not applied (3.3c)

Owner decisions 227 and 230 ([docs/calendar-sync.md](calendar-sync.md), "The read-back"; ADR 0011 §1). One bell type, `CALENDAR_CHANGE_NOT_APPLIED` (migration `20261219120000_notification_type_calendar_change`, alone), written by `createCalendarChangeNotAppliedNotification` (`src/app-layer/notifications/calendar-change.ts`), which asks `isInAppTypeEnabled` first like every writer: to the member whose moved calendar day was not applied (a stale change, a refused edit, a moved milestone event). It names the item's key (and sets `workItemId`) or the milestone's name and links to it; never text. **In-app only, never email**: `IN_APP_ONLY_TYPES` in `src/lib/notifications/preferences.ts` (the default `{ inApp: true, email: 'OFF' }`, `emailChoicesFor` offers OFF alone, `choiceRefusal` answers 400 `EMAIL_NOT_OFFERED`, `resolveDelivery` never mails it) and the CHECK `NotificationPreference_in_app_only_types` (migration `20261219120100_calendar_read_back`). One per synced event and changed day (the dedupe key carries the event's client id and the day). The workspace may mute it like any listed type (`in-app-types.ts`).

## Timesheets (3.4c)

Owner decision 276 ([docs/time-tracking.md](time-tracking.md), "Timesheets (3.4c)"; ADR 0012 §8). Four bell types, each alone in its migration (`20261222120000` to `20261222120300`), written by `createTimesheetNotifications` (`src/app-layer/notifications/timesheet.ts`), which asks `isInAppTypeEnabled` first like every writer; no row names a work item (`workItemId` NULL):

| Type | To | Default |
|---|---|---|
| `TIMESHEET_SUBMITTED` | whoever approves weeks: the people of the settings' workspace recipient list who hold `time.approve` (`resolveListRecipients`), else every ACTIVE holder of `time.approve`, at most 50; never the week's person; links to the Timesheets page | bell only |
| `TIMESHEET_RETURNED` | the person, when an approver returns their week or reopens an approved one ("Timesheet reopened"); links to their week | bell; email at once |
| `TIMESHEET_APPROVED` | the person, when their week is approved | bell only |
| `TIMESHEET_REMINDER` | while approval is on, every ACTIVE member holding `time.track` who recorded time last week and has not submitted it, from the `timesheet-reminder` job (Mondays 09:20 in `NOTIFICATIONS_TZ`), once per person and week | bell only |

Immediate email is offered for a returned week: `IMMEDIATE_EMAIL_TYPES` and the CHECK `NotificationPreference_immediate_types` gain it (migration `20261222120500_timesheets`); the email (`EmailNotificationType.TIMESHEET_RETURNED`, alone in `20261222120400`; `email/timesheet-returned.tsx`) names the week and who, deduped per address, week row version and day. After the commit `emitTimesheetNotices` (`usecases/timesheet.ts`) rings them; nobody is told of their own act. The bells and the email never carry the explanation's text. A decision rings once per version of the week's row. The digest lists a member's daily timesheet rows, the submitted ones only while they still hold `time.approve` and their own week's while they still hold `time.track`.
## Time off changed for you (3.5a)

Owner decision 300 ([docs/workload.md](workload.md); ADR 0013 §8). One bell type, `TIME_OFF_CHANGED_BY_OTHER` (migration `20261223120000_notification_type_time_off`, alone), written by `createTimeOffChangedNotification` (`src/app-layer/notifications/time-off.ts`) after the commit of a time-off write whose writer (a holder of `workload.manage`) is not the person, asking `isInAppTypeEnabled` first like every writer. It names who and the dates ("Ana recorded time off for you on 7 Dec 2026.", "Ana removed your time off on …"), never the type, and links to the Workload page; `workItemId` is NULL. **In-app only, never email**: `IN_APP_ONLY_TYPES` and the CHECK `NotificationPreference_in_app_only_types` (re-created in migration `20261223120100_workload` naming both in-app-only types). One per write (the request id in the dedupe key). No over-capacity notification exists.

## Page mentions (4.1c)

Owner decisions 354 and 364 ([docs/pages.md](pages.md), "Mentions, embeds and links"). One bell type, `PAGE_MENTIONED` (migration `20270104120000_notification_type_page_mentioned`, alone), and one email type of the same name (`20270104120100_email_type_page_mentioned`, alone). After the collaboration server's store commits a newly recorded person mention, `emitPageMentionBells` (`src/app-layer/usecases/page-mention.ts`) rings each newly mentioned person (never the author) through `createPageMentionNotifications` (`src/app-layer/notifications/page-mention.ts`, asking `isInAppTypeEnabled` first): "You were mentioned on a page", "Ana mentioned you on "Plans".", linking to the page; the row carries `pageId` (`Notification.pageId`, `(pageId, tenantId)` → `Page`, `ON DELETE SET NULL ("pageId")`, migration `20270104120200_page_mentions_and_watchers`) and no `workItemId`. Then, for those whose preference is `IMMEDIATE` (the default; `IMMEDIATE_EMAIL_TYPES` and the CHECK `NotificationPreference_immediate_types` name it), one `PAGE_MENTIONED` email (`page-mentioned.tsx`) naming who and which page and linking to it, never the page's text (decision 130). The daily digest lists a `DAILY` member's unread `PAGE_MENTIONED` rows only when they still hold `pages.view` and the page is live and theirs to read (a workspace page, or one of a project their role sees). Page watchers (`PageWatcher`) are rung by a new comment (`PAGE_COMMENTED`, below). A mention in a page comment rings `PAGE_MENTIONED` the same way, from the comment's own write (4.1d).

## Page comments (4.1d)

Owner decision 364 ([docs/pages.md](pages.md), "Comments"). One bell type, `PAGE_COMMENTED` (migration `20270105120000_notification_type_page_commented`, alone), and no email type: in the bell and the daily digest only, so the preference CHECK is unchanged and its default is `DAILY` (`PREFERENCE_DEFAULTS`). After a page comment or reply commits, `addPageComment` (`src/app-layer/usecases/page-comment.ts`) first rings the people it newly mentions (`PAGE_MENTIONED`, above), then each of the page's watchers who is an ACTIVE member with `pages.view` and may still read the page (`pageMentionableAmong`), never the author and never someone the comment just mentioned, through `createPageCommentNotifications` (`src/app-layer/notifications/page-comment.ts`, asking `isInAppTypeEnabled` first): "New comment on a page", "Ana commented on "Plans"." or "Ana replied to a comment on "Plans".", linking to the page with `?comment=<id>`, which opens that conversation; the row carries `pageId`, deduped per comment and person. The commenter becomes a watcher, so a reply rings whoever started the conversation. An edit rings only the people it newly mentions; resolving, reopening and deleting ring nobody. Never the comment's text (decision 130). The digest lists a `DAILY` member's unread `PAGE_COMMENTED` rows under the same check as page mentions (`pages.view`, the page live and theirs to read).

## Checklists (4.5b)

Owner decision 475, the part 4.5b builds ([docs/checklists.md](checklists.md), "Checklist records (4.5b)"). One bell type, `CHECKLIST_SIGN_OFF_REQUESTED` (migration `20270114120100_notification_type_checklist_sign_off_requested`, alone), and one email type of the same name (`20270114120200_email_type_checklist_sign_off_requested`, alone); it joins `IMMEDIATE_EMAIL_TYPES` and the preference CHECK (replaced in `20270114120300_checklist_records`), and its default is the bell with an immediate email. The writer is `createChecklistSignOffNotifications` (`src/app-layer/notifications/checklist.ts`, asking `isInAppTypeEnabled` first), called after the commit of the write that made a section ready:

- **"Sign-off requested"** to the named signer, when the last result or file their section needed arrives, when they are named on a section that is already ready, and when a move puts a sign-off back in front of them. Never to the person whose own write made it ready when they are the signer.
- **"A sign-off needs a signer"** to the checklist record's starter, or the workspace's Owners when the starter is gone, when a member's removal leaves a sign-off with no name. It reuses the type (owner decision 541).

One row per sign-off row, kind and person (the dedupe key), so a result changed back and forth does not ring twice, while a sign-off a move replaced rings for its successor. The row and the email name the checklist, the checklist record's own name, the project and the section, and link to the checklist record; never a remark, guidance, a result or a file name. The email (`checklist-sign-off-requested.tsx`) goes through `enqueueEmail` to a member whose resolved delivery is `IMMEDIATE`. The completed record's notification is 4.5c's, below.

## Checklists (4.5c)

Owner decision 475's other part ([docs/checklists.md](checklists.md), "The PDF and its sending (4.5c)"). One bell type and one email type, `CHECKLIST_RECORD_COMPLETED` (migrations `20270116120200_notification_type_checklist_record_completed` and `…120300_email_type_checklist_record_completed`, each alone); it joins `IMMEDIATE_EMAIL_TYPES` and the preference CHECK, and `NO_DAILY_EMAIL_TYPES` with its CHECK `NotificationPreference_no_daily_types` (400 `DAILY_NOT_OFFERED`: a digest carries no attachment). Its default is the bell with an immediate email.

- **When**: once a record, after the PDF's file check ends (`checklist-record-send`, queued by the check's continuation; an advisory lock and the `CHECKLIST_RECORD_SENT` entry make a second run send nothing), as the workspace's system user. **Without the PDF** (owner decision 554): at once when the deployment has no file store (the PDF job's `NO_STORE` queues the send; the sweep queues it ten minutes after completion as a backstop), and when the PDF sweep's window (a day and an hour) has passed with no live PDF (the sweep queues the send, for a week after that cut, never for a record already sent). The same people get the same bell, and an email with no attachment that says the PDF is not available as one; a PDF filed later is not sent again.
- **Who**: `resolveListRecipients` over the record's recipient list, with the starter, the person who completed it and the signers beside it (`alsoUserIds`), each once; ACTIVE members holding `checklists.view` who see the project; the workspace live (the census in `tests/guards/cross-tenant-recipient-liveness.test.ts` holds it through the resolver). No outside address.
- **The bell** (`createChecklistRecordCompletedNotifications`, asking `isInAppTypeEnabled` first): "Checklist record completed", naming the checklist, the record's name, the project and the counts, linked to the record; one per record and person.
- **The email** (`checklist-record-completed.tsx`) through `enqueueEmail`, deduplicated per recipient, record and day, to a member whose resolved delivery is `IMMEDIATE`, with the same short text and link and a placeholder where the note about the PDF goes. **It names the record's live PDF** (`NotificationOutbox.attachmentId`, allowed for this type only by CHECK and naming only a record's `GENERATED` file by trigger; `checklist-record-send.ts` is its only writer, `tests/guards/outbox-attachment-seam.test.ts`).
- **The drain** (`processOutbox`) resolves the attachment when it sends, under the row's lease (`resolveOutboxAttachment`, `outbox-attachment.ts`): the file is read in its workspace's context, streamed from the store and attached only while its check is CLEAN, the store holds the bytes recorded and it is at most 10 MB; the note says "The checklist record's PDF is attached.", "The PDF was too large to attach. Open the checklist record to download it." or "The PDF is not available as an attachment. Open the checklist record to see it." The bytes never enter the row or a log. **The workspace's BCC mailbox is never copied on this type** (`NO_BCC_EMAIL_TYPES`).
- Decisions 130 and 364 ("an email never carries the text") have this one exception, the email's attachment; the bell and the email's own text never carry a remark, a check's title, a person's name or a file name.

## Automations (5.1a)

Owner decisions 622 to 624 and 631 ([docs/automation-events.md](automation-events.md); ADR 0019). Four bell types, each added in its own migration (`20270120120000_notification_type_automation_notice` to `…120300_notification_type_automation_author_left`), and one email type, `AUTOMATION_NOTICE` (`…120400_email_type_automation_notice`). Every writer is `src/app-layer/notifications/automation.ts` and asks `isInAppTypeEnabled` first.

- **`AUTOMATION_NOTICE`**, a rule's Notify action (decision 624): to the members, recipient lists (resolved at send time by `resolveListRecipients`) and item roles the rule names, each an ACTIVE member who may read the event's kind and see its project, never the system user. Title "Automation: <rule name>", body the rule's own words (sanitised plain text, at most 280 characters, with the item's key, title and state placed), linked to the item or page; the row carries `workItemId` or `pageId`; one per execution and person. Its email (`automation-notice.tsx`) follows the person's preference: `IMMEDIATE` is offered (it joins `IMMEDIATE_EMAIL_TYPES` and the preference CHECK), the default is `DAILY`, and the daily digest lists it re-checked as a work-item or page row when it names one, and for the ACTIVE member it was sent to otherwise. It never carries an item's description, a comment or a field's value.
- **`AUTOMATION_RULE_HELD`** (decision 623): to the ACTIVE holders of `automations.manage` when a rule is put on hold (ten failures in a row, a setting it names gone, its project archived), naming the rule and the reason; once per hold.
- **`AUTOMATION_LIMIT_REACHED`** (decision 622): to the same people, once per scope (the workspace, or one rule) and hour, when an execution is Skipped "Limit reached".
- **`AUTOMATION_AUTHOR_LEFT`** (decision 631): to the same people other than the person, after `removeTenantMember`'s commit, when the removed member created live rules, naming up to three; once per person. The rules keep running.

The last three are **in-app only**: `IN_APP_ONLY_TYPES` and the CHECK `NotificationPreference_in_app_only_types` (re-created in `20270120120500_automations`). They link to Settings until 5.1b's Automations page exists. No automation bell names an item's content, and none is written for a person's own rule edits.

## API keys (5.2a)

Owner decisions 645, 646 and 649 ([docs/api.md](api.md); ADR 0020). Two bell types, each added in its own migration (`20270121120000_notification_type_api_key_expiring`, `…120100_notification_type_api_key_revoked`). Every writer is `src/app-layer/notifications/api-key.ts` and asks `isInAppTypeEnabled` first; each links to Settings → API keys and names the key by its name and display prefix, never its secret.

- **`API_KEY_EXPIRING`**: to the person whose key expires within seven days, from the daily `api-key-expiry` job (07:40 in `NOTIFICATIONS_TZ`); only keys with an expiry (decision 649), live, in a live workspace; one per key and expiry date (a replaced key's new date reminds again). In the app by default, and in the daily digest (`DAILY`, the default); `IMMEDIATE` is not offered.
- **`API_KEY_REVOKED`**: to the person whose key an Owner or Admin revoked (`api_keys.manage`), after the revoke's commit, naming the key and the admin who revoked it; never for one's own revoke, a replacement or a member's removal. **In-app only**: `IN_APP_ONLY_TYPES` and the CHECK `NotificationPreference_in_app_only_types` (re-created in `20270121120200_api_keys`).

## Webhooks (5.2c)

Owner decisions 653 and 656 ([docs/webhooks.md](webhooks.md); ADR 0020 §13). One bell type, added in its own migration (`20270123120000_notification_type_webhook_held`); its writer is `src/app-layer/notifications/webhook.ts` and asks `isInAppTypeEnabled` first.

- **`WEBHOOK_HELD`**: a webhook was put on hold (repeated failures for three days, a refused URL, or its project archived), to the ACTIVE holders of `integrations.manage` (at most 50), since no person owns a webhook. Rung after the commit that holds it, by the delivery, the sweep or the queueing; one row a webhook, hold and person. It names the webhook, its host and why, links to its page in Settings → Webhooks, and never carries the URL's path or query or a payload. **In-app only**: `IN_APP_ONLY_TYPES` and the CHECK `NotificationPreference_in_app_only_types` (re-created in `20270123120100_webhooks`).

## Comment by email (5.4d)

Owner decisions 714 and 715 ([docs/intake.md](intake.md), "Comment by email
(5.4d)"; `docs/porting/maps/5.4.md`). Two bell types and one email type, each
added in its own migration (`20270125120000_notification_type_work_item_commented`,
`…120100_notification_type_email_comment_not_posted`,
`…120200_email_type_work_item_commented`); the writers are
`src/app-layer/notifications/comment-email.ts` and ask `isInAppTypeEnabled`
first.

- **`WORK_ITEM_COMMENTED`**, "Comments on items you watch": after a comment's
  commit, `emitCommentNotices` (`usecases/comment-email.ts`) tells the item's
  ACTIVE watchers who may read it, never the author and never the people the
  same comment mentioned (they hear the mention). **Off by default, bell and
  email** (`PREFERENCE_DEFAULTS`): the existing bells are unchanged, so a
  watcher who chose nothing still gets the watched-item bell. A watcher whose
  bell for it is on gets it in place of the watched-item bell for that
  comment ("Ada commented on ISL-12 "Title".", never the text); its email is
  `IMMEDIATE` or `DAILY` by preference (`IMMEDIATE_EMAIL_TYPES` and the
  preference CHECK, re-created in `20270125120300_comment_email`); `DAILY`
  needs the bell, which the digest lists.
- The email (`email/work-item-commented.tsx`) and the **mention email of a
  comment** (`email/work-item-mentioned.tsx`) carry the comment's text,
  rendered from its item-text document through 4.1e's static renderer and
  `sanitizeRichTextHtml` (`src/lib/comment-email/comment-text.ts`; a person
  mention as their name, anyone not a member "someone"; at most 10,000
  characters), and, for a recipient who holds `work_items.comment`, a
  `Reply-To` of their comment address for the item, under "Reply to this
  email to comment". This amends decision 130 for these two emails alone;
  every bell, the description's mention email and the digest still carry no
  text, and the digest no reply address. While `EMAIL_COMMENTS` is closed
  neither email carries the text or a `Reply-To`, and no address is made.
- **`EMAIL_COMMENT_NOT_POSTED`**: one per received reply that was the member's
  own (its `From` matched their sign-in address) but could not be posted: not
  verified, no longer allowed to comment, the item deleted or its project
  archived, or no text above the quoted email. It names the item (a work item
  no longer live as "a work item") and the reason, never the reply's text.
  **In-app only** (`IN_APP_ONLY_TYPES` and the CHECK
  `NotificationPreference_in_app_only_types`): a refused reply is never
  answered by email, so an auto-responder can never loop with Islestone.

The comment's text sits in the outbox row's plaintext `bodyText` and
`bodyHtml` only until the email is sent (owner decision 756):
`processOutbox` blanks the body of these two types
(`BODY_CLEARED_AFTER_SEND_EMAIL_TYPES`: `bodyText` emptied, `bodyHtml` NULL)
in the same write that settles the row SENT, so a retry after a failed send
still finds its body, and every other type keeps its body. The subject (the
item's key and title) and the `Reply-To` are kept; a row that fails for good
keeps its body until the outbox's own retention. The recipient's address
stays encrypted (`toEmail`). A watcher who turns the comment bell on gets it
in place of the watched-item bell for that comment (decision 755), and every
refusal of the member's own reply but a throttled one rings
`EMAIL_COMMENT_NOT_POSTED` (decision 757).

## Slack (5.4a, 5.4b)

Owner decision 703 ([docs/chat.md](chat.md); ADR 0022). One bell type,
`CHAT_CONNECTION_STOPPED`, added in its own migration
(`20270127120000_notification_type_chat_connection_stopped`); its writer is
`createChatConnectionStoppedNotifications`
(`src/app-layer/notifications/chat.ts`), which asks `isInAppTypeEnabled`
first.

- **`CHAT_CONNECTION_STOPPED`**, "Slack disconnected": Slack stopped a
  connection (the app uninstalled, its token revoked, or a call refused for
  its credential), to the ACTIVE holders of `integrations.manage` (at most
  50), rung after the commit that moves the connection to Stopped in Slack;
  one row a connection, stop and person. It says why, links to Settings →
  Chat, and names no Slack workspace, person or channel. **In-app only**:
  `IN_APP_ONLY_TYPES` and the CHECK `NotificationPreference_in_app_only_types`
  (re-created in `20270127120100_chat`). A person's own Disconnect rings
  nobody.

- **`CHAT_CHANNEL_REMOVED`** (5.4b; migration
  `20270129120000_notification_type_chat_channel_removed`, the preference
  CHECK re-created in `20270129120100_chat_channels` with 5.4a's whole list),
  "Islestone can no longer post to a Slack channel": a rule's post found the
  channel gone, archived or left by the app, or shared with another
  organisation (decision 712), to the ACTIVE holders of `integrations.manage`
  (at most 50), written in the transaction that marks the channel, under its
  row's lock, so a second post meeting the same answer rings nobody. It says
  why, links to Settings → Chat, and names no channel, rule or Slack
  workspace. **In-app only**, as `CHAT_CONNECTION_STOPPED`. A person's own
  "Remove" or `/islestone channel remove` rings nobody. Its writer is
  `createChatChannelRemovedNotifications`.

No act from Slack writes a bell of its own: a work item created from Slack
rings what any create rings (`emitCreatedItemBells`), as the member who made
it.

## Retention (2.7c)

Owner decision 135. The nightly `notification-purge` (03:10 UTC) deletes, per
live workspace and as its system user, the notifications marked Done more than
90 days ago and the read ones read more than 180 days ago (from `createdAt`
for a row read before `readAt` existed). Unread rows still in the Inbox are
kept however old. Bounded batches, each with a counts-only audit entry
(`NOTIFICATIONS_PURGED`; `purgeExpiredNotifications` in
`src/app-layer/usecases/notification-retention.ts`).
