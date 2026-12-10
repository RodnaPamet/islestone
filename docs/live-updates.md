# Live updates

Sub-phases 4.3a, 4.3b and 4.3c (`docs/porting/maps/4.3.md`; ADR 0005 §3 to §5 as amended for 4.3; ADR 0006, "Live words of sub-phase 4.3"; owner decisions 421 to 442, 482, 483 and 487). What is built: content-free change notices recorded by every writer of a table a live view shows and published after the commit, the change-notice stream that carries them to the browser filtered per subscriber, the bell folded into it, the client that holds the tab's stream with its "Updates paused" chip, and the rows read and the list's `ids` filter (4.3a); and the live views that place or re-read on them, with the catch-up and the `live.refetches` counter (4.3b, "The live views" below); and presence, "Here now" (4.3c, "Presence" below; its server side is in `docs/collaboration.md`).

The words are ADR 0006's: a **change notice**, the **change-notice stream** (`ChangeNoticeStream`, route `/change-notices`, never shown in the UI). "Live updates" is prose and copy ("Updates paused"), never a status value.

## Change notices

A notice names what changed and nothing else (ADR 0005 §4, decision 428). The one schema is `ChangeNoticeSchema` in the client-safe `src/lib/live/notice-schema.ts`, re-exported by the server-only `src/lib/collab/notices.ts`; it is strict, every id matches the id pattern, every number is an integer, and a serialised notice is at most 512 characters (`parseChangeNotice`):

| Kind | Fields | Who records it |
|---|---|---|
| `access` | `userId` | a member removed or deactivated, a role or custom role changed or assigned, a sign-in session revoked (4.1b) |
| `page` | `op` (`delete`, `move`, `scope`, `comments`, `attachments`), `pageId` | a page deleted or moved; a project archived, deleted or restored (`scope`); a page comment or reply added, edited, deleted, resolved or reopened (`comments`, decision 487, amending 428; the collaboration server ignores it, since it takes no access away) |
| `pageTree` | `projectId`, or none for the workspace's tree | a page created, renamed, moved, deleted or restored |
| `workItem` | `op` (`upsert`, `delete`), `id`, `projectId`, `fromProjectId` on a move, `version` | every write that changes what an item shows |
| `workItemOrder` | `id`, `projectId` | a `sortKey` write (outside the version) |
| `workItemPart` | `id`, `projectId`, `part` | a sub-resource: `comments`, `activity`, `watchers`, `links`, `relations`, `labels`, `review`, `fields`, `subItems` |
| `resync` | `projectId` | more than 50 item notices for one project in one transaction, or a workspace over its rate |
| `project` | `op`, `id`, `version` | a project's writes |
| `cycle`, `milestone` | `op`, `id` (a milestone also `projectId`) | their writes |
| `savedView` | `op`, `id`, `userId` for a personal view | a saved view's writes |
| `notification` | `userId` | every bell row written (decision 426) |
| `checklist` | `op` (`upsert`), `id`, `projectId` (none for a workspace checklist) | a checklist created, saved as a new version, archived or restored (4.5b) |
| `checklistRecord` | `op` (`upsert`), `id`, `projectId`, `version` | every write to a checklist record, its results, its evidence and its sign-offs (4.5b); its PDF filed, and its PDF's file check (4.5c, through `FileRepository.resolveFileRows`) |

As built: a `cycle` notice carries no `version` and a `milestone` notice carries its `projectId` (so the filter can hold it to the project's visibility); `tests/unit/live/notice-schema-and-filter.test.ts` plants a title, a name, a body and an unknown key in every kind and expects each refused.

## Recording and publishing (decision 427)

- **One collector per transaction.** `runInTenantContext`, `runInTenantJobContext` and the system user's contexts (`withTenantDb`) open a collector bound to the transaction client (`withNotices` in `src/lib/db-context.ts`); `runInTenantReadContext` binds a refusing one (`refuseNotices`: a read records nothing). Repository writers call `recordNotice(db, …)` (`src/lib/live/collector.ts`); nothing is published inside the transaction.
- **Before the commit** the collector fills in what a writer did not know, in the same transaction and with one statement per table or resolver: a work item's project and version after an `updateMany`, a project's version, and through `RowResolver`s the repositories supply, the item a review row belongs to (`ReviewRepository`) and the tree a page is in (`PageRepository`), so the SQL stays with the table's owner.
- **After the commit** it coalesces (one notice per id and kind, the highest version; more than 50 item notices for one project become one `resync`, `RESYNC_THRESHOLD`), applies the workspace's rate (`notice-rate.ts`: 100 notices a second, bursts of 300, a second's excess becoming one `resync` per project touched; per process, so the app and the worker each hold one) and publishes through the ONE publish function, `publishChangeNotices`, on the workspace's Redis channel. A rolled-back or thrown transaction publishes nothing. A write through a client no wrapper bound (the global client outside a transaction) publishes its complete notices at once, an autocommit having committed; anything else is counted `unbound` and dropped.
- **The worker publishes too**: jobs write through the same wrappers, so a rollover, a repeat copy or a bell a job writes reaches open streams.
- **Failures never fail the write.** A Redis error is logged and swallowed; `live.notices` counts notices by kind and outcome (`published`, `coalesced`, `dropped`, `failed`, `unbound`), with no workspace or person attribute.
- **The seam guard.** `tests/guards/change-notice-write-seam.test.ts` (an AST walk over the repositories and the bell writers, its population from git, proved against planted fixtures) fails on a method that writes a noticed table (`WorkItem`, `Comment`, `WorkItemWatcher`, `WorkItemLink`, `WorkItemLabel`, `WorkItemRelation`, `CustomFieldValue`, the review tables, `Project`, `Cycle`, `Milestone`, `SavedView`, `Notification`, `Page`) without calling `recordNotice`, unless it is exempt with a reason (the purges' hard deletes of rows already deleted, a project's tombstone, the Inbox's purge, the collaboration server's store of a page's content); it also fails on a stale exemption, on any module but the collector calling `publishChangeNotices`, and on a transaction wrapper that stops binding a collector. A new writer of a noticed table calls `recordNotice`.
- 4.1b's nine hand-written publishers moved onto the collector; the one exception is a sign-in session's revocation (`publishSessionRevocations`), which is a person's, not a workspace's, and publishes `access` to every workspace the person is an ACTIVE member of after its own commit.

## The change-notice stream (decisions 424, 425, 437 and 439)

- **The route.** `GET /api/t/:slug/change-notices` (`text/event-stream`, Node runtime, `force-dynamic`, `withApiErrorHandling`, `getTenantCtx`, so the edge's membership, MFA and read-tier gates apply to the connect). No permission key: it is the caller's own stream (the matrix's `SELF`, every role and custom role, a guest included). An API key or an agent is refused 403 `NOT_A_PERSON` (ADR 0003 §4); a session that names no sign-in session is 401.
- **What it holds** (`openChangeNoticeStream`, `src/app-layer/usecases/change-notice-stream.ts`): the person's permission set from the request's context, their visibility by role (`resolveProjectVisibility`: every live project, or a guest's granted projects, none before 8.4) and their sign-in session and its version. The connect runs no statement beyond `getTenantCtx`'s, and the stream holds no database connection while open.
- **One Redis subscriber per process** (`src/app-layer/live/change-notice-hub.ts`). The first stream opens one subscriber connection (`islestone-app-notices`, `src/lib/live/notice-subscriber.ts`, shared with the collaboration server) on every workspace's channel; it stays connected. Each notice is fanned out in process to the streams of its workspace. A resubscribe tells every open stream `event: resync-all` (notices published meanwhile were lost).
- **The server filters before it writes** (`noticeReaches`, `src/lib/live/notice-filter.ts`): item kinds and `resync` need `work_items.view` and the project visible (a move: either project); `project` and `milestone` need `projects.view` and the project visible; `cycle` needs `cycles.view`; `savedView` needs `views.view`, and a personal view's reaches its owner only; `page` and `pageTree` need `pages.view` (a project's tree: the project visible); `notification` and `access` reach only the person they name. A guest therefore hears only its own bell and access notices.
- **Access.** An `access` notice naming the stream's person ends the stream with `event: end`, `data: {"reason":"access"}`; the client reconnects with a fresh request, which re-authenticates and reloads, or is refused.
- **The 60-second re-check, batched.** Every minute the process re-checks all its open streams: per workspace with open streams, ONE statement (`MembershipRepository.streamRecheck`) reads the memberships (ACTIVE, the role and custom role) and the sign-in sessions (live, not revoked, `sessionVersion` unchanged, the session the person's) of the streams' people. A stream whose person or session fails ends with `access`; one whose permission set changed ends too, so its reconnect reloads it. A failed re-check decides nothing; the next minute tries again.
- **The wire.** The first bytes are `retry: <1 to 5 seconds>` (jittered per stream, decision 431) and `: connected`, then `event: ready`; a comment every 25 seconds; `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`. Notices are `event: notice` with the notice as JSON. A stream lives at most 24 hours, then ends with `reason: "renew"`.
- **Caps** (decision 437; H4 sets the final values; `src/lib/live/open-notice-streams.ts`): 10 streams per person per workspace, 500 per workspace, 2,000 per process; over a cap the connect is 429 `STREAM_CAP` with `Retry-After: 30`, counted in `live.refusals`.
- **Shutdown.** `open-notice-streams.ts` is inflect-compliance's `open-run-streams.ts` copied and adapted (`PROVENANCE.md`): the shutdown's second stage, after the audit flush, ends every stream with `reason: "restart"` (`closeOpenNoticeStreams`), and the clients reconnect after their `retry:`.
- **Tests.** `tests/integration/change-notices.test.ts` drives it end to end on a real Postgres and Redis: two workspaces' writes reach only their own streams, a guest hears no item, a rolled-back transaction publishes nothing and a job's bell does, a member's removal and a role change end their streams, the batched re-check ends a revoked session's and a changed permission set's, and the per-person cap. The unit suites (`tests/unit/live/`) cover the schema and the filter over every kind and role, the collector, the hub, the rules and the client; the permission matrix admits every role and custom role (`SELF`).
- **Metrics**: `live.streams.open` (gauge), `live.streams.closed` by reason, `live.refusals` by cap, `live.notices`. Logs carry counts and reasons, never a notice's ids or a person's address.
- **Caddy.** The production site compresses every response but this one (`@compressible`, `deploy/caddy/islestone.caddy`). Checked on 2026-12-03 against the `caddy:2.10.2` image: a `text/event-stream` response proxied through `encode zstd gzip` arrived event by event and uncompressed, with or without `no-transform`; the matcher makes the stream's path independent of that behaviour.

## The bell (decision 426)

Every bell writer (`createAssignmentNotification`, `createWatcherNotifications`, `createWorkItemDueNotification(s)`, `createMentionNotifications`, the page-mention, review, intake, calendar-change, time-off and timesheet writers) records `{ kind: 'notification', userId }` for each person whose row it inserted, in the transaction it writes in; the job's writes included. The bell (`notifications-bell.tsx`) hears `notification` through `useChangeNotices` and refetches `GET /notifications`, debounced 500 ms; it revalidates on every `useLiveResync`. Its poll stays as the fallback: every 5 minutes while the stream is live, every 60 seconds otherwise.

Retired: the in-process notification bus (`notification-bus.ts`, `publishNotificationEvent`), the route `/notifications/stream` and `NEXT_PUBLIC_NOTIFICATIONS_SSE`. A bell writer no longer reads its rows back to publish them.

## The client (decisions 425, 431 and 432)

- **One provider.** `LiveUpdatesProvider` (`src/components/live/live-updates.tsx`), mounted by `AppShell` for the workspace shell, loads the stream client (`change-notice-stream.ts`) with a dynamic `import()` after the shell renders, so no page's first load carries it, and opens the tab's stream for the workspace in the URL. A browser without `EventSource` opens nothing.
- **Hooks.** `useChangeNotices(kinds, handler)` is the only way a component hears a notice; `useLiveResync(handler)` hears "revalidate what you show" (a reconnect after more than 5 seconds down, an access change, the server's `resync-all`, a hidden tab shown again), jittered 0 to 3 seconds; `useLiveUpdatesStatus()` says `connecting`, `live`, `down`, `idle` or `off` (outside the provider) and whether updates are paused. `tests/guards/change-notice-client-seam.test.ts` refuses `EventSource` anywhere but the client and the provider, the client reached by anything but the provider, and any mention of the retired `notifications/stream`.
- **Tabs.** A tab hidden for 5 minutes closes its stream (`idle`) and reopens it, with a revalidation, when it is shown. A connection the browser gave up on is retried with exponential backoff, 1 to 60 seconds, jittered. Every notice is parsed with the shared schema; an unknown kind is dropped and counted, so an older tab survives a newer server.
- **"Updates paused"** (`UpdatesPausedChip`, beside the bell): shown while the stream has been down for more than 30 seconds, with the tooltip "Changes from others appear when the connection returns"; nothing while it is up. Copy is `panels.liveUpdates.*`.

## The rows read and the `ids` filter (decision 430)

- **The rows read.** `GET /api/t/:slug/work-items/rows?ids=` (`work_items.view`, at most 100 ids, `getWorkItemRows`, `src/app-layer/usecases/work-item-rows.ts`): one statement over the primary key (`WorkItemRepository.rowsByIds`, `deletedAt` and visibility in its own `where`, archived projects' items included as on the detail), each id answered with the list's own row (`toWorkItemDto`) and `access: 'read'`, or `{ id, access: 'none' }` alike for a missing, deleted or invisible item. 400 `TOO_MANY_ROWS` above 100 or for an id that is not one. Nothing stored or audited.
- **The list's `ids` filter.** `GET /work-items?<the list's filters>&ids=…` (the list route's own key): at most 100 well-formed ids, checked in `resolveListFiltersInTx` (400 `IDS_FILTER_INVALID`), added to the list's own `where`, so a client asks a list which of a batch of changed items it holds. It is a request parameter only: not a page filter in the URL (`WORK_ITEM_FILTER_KEYS`) and not in saved views, since it names a batch, not a view.
- Both are plan-checked (`PLAN_CHECKED_QUERIES`, "live: …") and counted in the statements per request.

## End-to-end tests

A signed-in page holds a change-notice stream open, so its network is never idle: no spec waits for `networkidle` (`tests/guards/e2e-no-networkidle.test.ts`). A spec waits on content: a role, a label, `waitForHydration`, a response it names.

## The latency harness (decision 440)

`scripts/perf/budgets.json` and `scripts/perf/run.mjs`, enforced as decision 440 says, like every scenario: by the nightly 100k run, with its 25 % tolerance and one re-run (`tests/unit/perf/harness.test.ts` holds them enforced). A pull request's 10k run reports them:

| Scenario | What | 10k | 100k |
|---|---|---|---|
| `stream-connect` | connect until the stream's `ready` | p50 80, p95 250 ms | the same |
| `notice-place` | the rows read of 20 changed items | p50 60, p95 150 ms | p50 80, p95 200 ms |
| `notice-delivery` (write) | an edit by the heavy member until a second session's open stream receives its notice | p50 150, p95 500 ms | the same |
| `notice-fanout` (write) | 300 open streams in one workspace (30 accounts, ten each, the per-person cap), one edit, until the last stream receives it | p95 1,000 ms | the same |

Since 4.3a every seeded account carries the seed's password, so the fan-out signs in as the owner and the first 29 members other than the heavy member, whose own sessions already count against its cap. Measured through the built app on a fresh 10k seed (the development machine, 4 CPUs; p50 / p95): `stream-connect` 9.7 / 14.9 ms, `notice-place` 22.3 / 34.5, `notice-delivery` 24.0 / 31.9, `notice-fanout` 32.6 / 41.8 (30 samples). The rows read and the list's `ids` filter each run 8 statements (9 since 4.4b's paperclip count, owner decision 517) and read 73 and 68 buffers on that seed, whose newest rows sit together on its last pages, and 851 and 560 once the harness's writes had spread the 100 newest over the table, as a live batch is (budgets 1,700, twice the spread measurement; 1,900 at 100k).

## The live views (4.3b; decisions 429 to 431)

Every view decision 429 names hears its notices through `useChangeNotices`, and reads what changed again through its own route under the reader's own key and visibility: a notice is never data. Roadmap, Goals and Initiatives, analytics, workload, time and Settings are not live views and refresh on focus as before.

| View | Hears | Does |
|---|---|---|
| Lists (Work items, a project's, a cycle's, a milestone's, My Work's sections, sub-items), every board column, the timeline, the calendar, the detail (page and sheet), a page's item chips | `workItem`, `workItemOrder`, `workItemPart`, `resync`, `project`, `cycle`, `milestone` | placed through the work-item cache (below) |
| The Deleted view | the same | read again on a delete, on a restore of an item it shows, and on a `resync` |
| The view configuration of a live page (projects, cycles, milestones, states, lanes: `WorkConfigProvider live`) | `project`, `cycle`, `milestone` | the server page refreshed (`router.refresh()`), once a second at most; workload, analytics and intake pages read it once |
| Cycles (the list, a cycle, its counts and burn-up) | `cycle` | the named read again; not on an item change (decision 498) |
| A project's milestones and a milestone's counts | `milestone` of the project | read again; not on an item change (decision 498) |
| Saved views (the views menu, the Views page) | `savedView` (a personal view's reaches only its owner) | read again |
| The pages tree, a tree's Deleted list | `pageTree` of its tree | read again |
| A page (its title, breadcrumb, affordances) | `page` (`delete`, `move`, `scope`) of the page, `pageTree` of its tree | read again; its content is the editor's own document |
| An open page's comments panel | `page` of op `comments` of the page (decision 487) | read again |
| An open page's Attachments section, its comments' files and its images | `page` of op `attachments` of the page (4.4c: a file listed, removed, bound to a comment, checked, allowed or re-checked; the collaboration server ignores it) | read again |
| The bell (4.3a) and the Inbox | `notification` (the person's own) | read again; a row in its undo window stays hidden |

A cycle's and a milestone's counts and burn-up follow their own notice and the catch-up, never every change to an item in them (decision 498): the items list under them is live, and the counts catch up on the next notice of their own, a resync or focus. The command palette's search (`/search`, and 4.1f's Pages group, `/search/pages`) is not a live view: decision 429 does not name it, and an open palette reads as the person types, outside SWR.

Each re-read of the rows above goes through `useLiveRevalidate(kinds, keysOf)` (`live-updates.tsx`): the hook names the reads a notice concerns (a path ending `$` names that read alone; otherwise a prefix), and they are revalidated once for a burst, 500 ms after the first notice. SWR fetches only a read a component has mounted. The infinite reads (the lists, the Inbox) hear `useLiveResync` themselves.

### Checklists and records (4.5b)

Both kinds go to holders of `checklists.view` who see the notice's project (a workspace checklist's notice to every holder). An open checklist record reads again on its own `checklistRecord` notice and on any `checklist` notice (a newer version may exist now); the Checklist records lists and an item's "Checklist records" section read again on either kind. Nothing is placed from a notice: a checklist record is read whole. A failure item a Fail opened reaches mounted lists through its own `workItem` notice, as any create. A checklist's list and its editor do not read again on a notice: the editor holds a draft, and its save names the version it started from.

### Placing work items (decision 430)

`useLiveWorkItems` (`src/components/work-items/data/use-live-work-items.ts`) is called by every work-item read while mounted (`useWorkItemList`, `useWorkItem`, `useWorkItemTimeline`, `useWorkItemCalendar`, `useWorkItemRefs`, the Deleted view) and hands each notice to `live-work-items.ts`, loaded with a dynamic `import()` the first time one arrives. It takes each notice once, however many reads heard it, and works over the work-item cache's registries (`liveSurfaces()`: each mounted list's filters and loaded pages, each timeline's and calendar's filters and cached read, each chips read) and the SWR cache:

1. **Echoes are dropped.** A `workItem` notice whose version is at most every copy the tab holds (a list row, a timeline or calendar row, the detail) is the tab's own write or one already placed.
2. **A write in flight waits.** A notice for an item this tab is writing (`item-write-queue.ts`, the per-item queue `versionedWrite` uses) is judged again when the write settles, against the answer it placed.
3. **Ids are batched.** Ids are collected for 250 ms (at most 100 a read) and read once, `GET /work-items/rows?ids=`, only when a mounted list, timeline or calendar holds the item or may hold its project (a move: either project); a list of other projects never asks. One batch is read at a time.
4. **Each row is placed** by the pure `live-place.ts`: in a list (and every board column, which is a list) by `rowBelongs` and the list's order where the client can compare it (manual and updated, 2.3's rule), where it was where it cannot (a row the list did not hold then reads the list again); out of every read on `access: 'none'` (missing, deleted or invisible alike) or when it no longer belongs; in a timeline (a new row reads it again, since it draws relations and context rows around its rows) and a calendar by 3.1b's and 3.3a's placement. The property test (`tests/unit/work-items/live-place.test.ts`) holds what a list shows after a placement to the loaded prefix of what a refetch of it would show.
5. **The list route is asked** where only the server can tell whether a row belongs (`rowBelongs` answers `unknown`: free text, a due window, watching, waiting on me, to review, a goal or initiative, custom-field filters, the current cycle): `GET /work-items?<the list's own filters>&ids=<the batch's undecided ids>`, once per distinct set of filters per batch (order and direction set aside), and the change is placed with its answer, which wins over the client's rule. A list read from another route (an item's sub-items) is read again instead.
6. **The detail** (page and sheet) is read again when its version is older than the notice's or a part on it changed; a page's chips holding the item read their refs again.
7. **A delete** takes the row out of every mounted read at once and reads the Deleted view again.
8. **Other kinds.** `workItemOrder` reads the row and places it at the same version (its `sortKey` moved outside the version). `workItemPart` re-reads the mounted detail's sections, debounced 500 ms (`PART_SECTIONS`: comments the comments panel and the Activity, review the review section and the item, relations the relations panel and the timelines holding the item, sub-items the item and its sub-items table, …); a part shown on the row (labels, review, fields, watchers, sub-items) also reads the row. `resync` re-reads every mounted list, timeline, calendar, chips read and detail that may hold the project, after a random 0 to 2 seconds. `project` re-reads the reads that may hold the project; `milestone` the milestone-filtered ones of its project; `cycle` the cycle-filtered ones.

Nothing here writes to the server, and nothing in the client asks for rows by id outside the data folder (`tests/guards/work-item-views-shared-query.test.ts`, "reach the rows read and the ids filter only from the data folder"). `tests/unit/work-items/live-work-items.test.ts` drives the handler.

### A draft beside a live item

The detail's title and description follow the server's text only while they are not being changed (`detail/draft-basis.ts`): a draft is kept when someone else's change arrives, and saving it is sent on the version it started from, so the other change comes back as the versioned write's conflict, "changed by someone else", and is never overwritten.

### Catch-up and access (decision 431)

On a reconnect after more than 5 seconds down, the server's `resync-all` and a hidden tab shown again, the provider revalidates every mounted read of the workspace once (an SWR filter over the workspace's API prefix), jittered 0 to 3 seconds, and calls each `useLiveResync` listener (the infinite reads). No catch-up endpoint: the reads are the catch-up.

An `end` for `access` asks at once (the reconnect of a removed member is refused and never answers `ready`) and again when the stream is back. On `access` the provider also refreshes the server page (`router.refresh()`): the workspace layout's `getTenantServerContext` runs again, so a removed member's open page is taken to the refusal (the 404), and a changed role's affordances, which the server computes, are recomputed.

### `live.refetches` (ADR 0005 §7)

A read a notice caused is marked: the client marks the read's path for 3 seconds (`markLiveRefetch`, `src/lib/data/api-client.ts`; a revalidation through SWR's `mutate` cannot pass a header of its own) and `apiGet` sends `x-islestone-live: 1` on a marked read; the handler's own reads send it directly. `withApiErrorHandling` counts a GET carrying it in `live.refetches` by route, beside `api.request.count` (`recordLiveRefetch`). The count is close, not exact: a read of the same path a person starts within those 3 seconds is counted too. ADR 0005 §7's reopen thresholds read it: notice-driven refetches above half of all API reads, or a p75 from a write to another client above 2 seconds (`docs/performance.md`, "Live updates").

### End-to-end (decision 441)

`tests/e2e/live-views.spec.ts`: two browser contexts in one isolated workspace, the owner and an invited member; a card the owner moves moves on the member's board, a title the owner edits changes in the member's open sheet and a comment the owner adds appears in its comments panel, without a reload; the member the owner removes is refused a stream opened again and is taken to the refusal. `tests/e2e/page-comments.spec.ts` holds the page comments panel's re-read (the reply reaches the owner's open panel without a reload). The bell's is `live-updates.spec.ts` (4.3a).

## Presence (4.3c; decisions 433 to 436 and 438)

Presence does not travel on the change-notice stream: it is Yjs awareness on the collaboration server (ADR 0005 §5, R1), so it is held in memory only and never stored, audited or exported. A tab holds one socket to the collaboration server beside its one change-notice stream (`src/lib/collab/shared-socket.ts`), and every provider rides it: the page editor's and an item's presence room. "Here now" shows, on an item's detail (page and sheet) and beside a page's title, who else has it open: up to five avatars, then "+N", each named, on an item with what they are doing, idle people dimmed. A person is shown only where they may read the item or page, checked by the server with the reads' own visibility on every authentication and refresh, and the stream's notices close what changes: an `access` notice the person's rooms and pages, a `workItem` delete the item's room, a `project` delete its items' rooms. The details are `docs/collaboration.md`, "Presence" and "One socket per tab"; the end-to-end spec is `tests/e2e/presence.spec.ts`.

The canvas's "Here now" is 4.2b's (decision 433: on the same component).
