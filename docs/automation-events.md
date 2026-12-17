# Automation events and rule dispatch

The contributor guide for the backend of automation rules: "when this happens, do that" (sub-phase 5.1a; `docs/porting/maps/5.1.md`, decisions 612 to 634; ADR 0019). 5.1a ships the engine with no page: rules are created through the API. The Automations page and the builder are 5.1b's, the flow view 5.1c's ("The flow view (5.1c)" below), date triggers, recurring rules, "Call webhook" and "Add review step" 5.1d's ("Schedules, webhooks and review steps (5.1d)" below). **Build on these primitives; never write a second bus, dispatcher or executor.**

Copied and adapted from inflect-compliance's `docs/automation-events.md` at `5528464fc54a8681956f3b9ce23ca9c075f0420e` (BUSL-1.1): its structure kept, its compliance examples replaced by Islestone's, its action list and the canvas sub-flows removed, and the loop limits, the execution limits, the actor and the reserved events added.

## What it provides

```
src/app-layer/automation/
├── events.ts            the catalogue: each event's entity type and where its work item is; the reserved names
├── event-contracts.ts   one typed data payload per event (ids and enums only)
├── event-fields.ts      the fields a trigger filter may name, per event
├── filters.ts           matchesFilter() for a rule's trigger filter
├── conditions.ts        a rule's conditions on the item as it is now (the list's filter grammar)
├── automation-bus.ts    emit / subscribe / the dispatcher seam, the cascade mark
├── bus-bootstrap.ts     wires the bus to BullMQ at startup
├── automation-context.ts the execution's context: the system user cut to the action's keys
├── action-executor.ts   executeAction(): Notify, Create work item, Set field, Assign, Add comment, Add review step, Call webhook
├── engine.ts            the dispatcher and the Next and Otherwise rules: limits, depth, revisit, holds
├── emit-item.ts         emitWorkItemEvent(): the work-item emitters' one shape
└── index.ts             the barrel: emitAutomationEvent and the catalogue

src/app-layer/repositories/AutomationRuleRepository.ts       rules
src/app-layer/repositories/AutomationExecutionRepository.ts  executions, usage counts, created items
src/app-layer/usecases/automation-rule.ts                    rules and the execution limits
src/app-layer/usecases/automation-execution.ts               the log, cancel and "Run again"
src/app-layer/policies/automation.policies.ts                automations.view / automations.manage
src/app-layer/notifications/automation.ts                    the four bells
src/app-layer/jobs/automation.ts                             dispatch, chained rules, the watchdog, the purge
src/app-layer/jobs/automation-schedules.ts                   the date sweep and the recurring sweep (5.1d)
src/app-layer/usecases/automation-schedule.ts                a recurring rule's calendar and next fire (5.1d)
src/app-layer/domain/automation/                             date-triggers.ts, recurring.ts: pure, property-tested (5.1d)
src/lib/automation/schedule.ts                               the schedule's schema, client-safe (5.1d)
```

**Persistence.** `prisma/schema/automation.prisma`: `AutomationRule` (the workspace's, or one project's), `AutomationExecution` (one attempt of one rule for one event), `AutomationCreatedWorkItem` (the item a "Create work item" made, for decision 626's one-open-item check), `TenantAutomationSettings` (an Admin's lower limits) and `TenantAutomationUsage` (the hourly counts). Migrations `20270120120000_…` to `20270120120500_automations` (each new enum value in its own migration). A rule's action configuration is encrypted as one document (`actionConfigJson`, in the manifest); names, descriptions and execution rows are plaintext and hold no content.

**Event contracts.** `AutomationDomainEvent` is a discriminated union, one variant per catalogue name. A payload carries ids and enums only (the map's rule 6): never a title, a description, a comment's text or a field's value. `_catalogueCheck` fails the build when the catalogue and the contracts disagree, and `tests/guards/automation-event-catalog-coherence.test.ts` fails when a catalogue name has no emitter or a reserved name has one.

**The bus.** One per process, on `globalThis` (Next.js bundles the startup hook and the route handlers into different module instances). `emit()` stamps the workspace, the actor and its type and the time from the `RequestContext` (never the producer's), and, when an automation's execution caused the event, the cascade (`data.__automationChain`: root, source, depth); it fans out to in-process subscribers and hands off to the dispatcher. Until `installAutomationBusDispatcher` runs (`src/instrumentation-node.ts`, `scripts/worker.ts`, `scripts/collab.ts`) the dispatcher is a no-op, so a script or a test dispatches nothing.

**After the commit, never from a rollback** (the map's rule 1). `emitAutomationEvent(ctx, event, db)` called with the transaction client defers the dispatch to the transaction's collector (`deferAfterCommit` in `src/lib/live/collector.ts`); `runInTenantContext` runs it after the commit and drops it on a rollback. Called without a client, it dispatches at once. It never throws.

**The dispatcher** (`engine.ts`, `automation-event-dispatch`, one job per event). It reads the workspace's live, On, unheld rules on the event (project rules of the event's project and workspace rules, by priority then age; at most 500), keeps those whose trigger filter passes, and runs at most 100 of them, recording the rest `LIMIT_REACHED`. For each: the depth and revisit refusals, then one transaction that records the execution Pending (unique `(tenantId, idempotencyKey)`: a repeated job writes nothing), counts it against the hourly limits and claims it Running; then the conditions and the action; then one settle to Succeeded, Failed or Skipped, the run of failures, a hold and its audit entry, the bells, and the Next or Otherwise rule (`automation-rule-chain-dispatch`, with the rule's delay).

**What an execution acts as** (decision 617; ADR 0003 §4 as amended). `automationContext()`: the workspace's system user, `actorType: 'AUTOMATION'`, `ctx.automation`, and `appPermissions` holding only the two reads and `AUTOMATION_ACTION_KEYS` of its action. Every audit entry written under it carries `via: 'automation'`, `ruleId` and `executionId` (`withAutomationStamp` in `src/app-layer/events/audit.ts`). `actsAsPerson` refuses it wherever a person's own act is required.

---

## Adding a new automation event

Four small changes, in this order.

### 1. Catalogue entry — `events.ts`

```ts
export const AUTOMATION_EVENTS = {
    // ...
    MILESTONE_COMPLETED: { entityType: 'Milestone', item: 'none' },
} as const satisfies Record<string, AutomationEventSpec>;
```

`item` says where the event's work item is: the entity itself, its `data.workItemId`, or none. A rule on an event with no item may not test conditions or change an item. Add the event's filterable fields to `event-fields.ts`: ids and enums only.

### 2. Contract variant — `event-contracts.ts`

```ts
export interface MilestoneCompletedData {
    projectId: string;
    milestoneId: string;
}
// and its line in the map of names to data
```

Forget this and `_catalogueCheck` fails.

### 3. Emit from the usecase, inside its transaction

```ts
import { emitAutomationEvent } from '../automation';

await logEvent(db, ctx, { action: 'MILESTONE_COMPLETED', /* … */ });
await emitAutomationEvent(
    ctx,
    {
        event: 'MILESTONE_COMPLETED',
        entityType: 'Milestone',
        entityId: milestone.id,
        stableKey: `${milestone.id}:v${milestone.version}`,
        data: { projectId: milestone.projectId, milestoneId: milestone.id },
    },
    db,
);
```

A work item's event goes through `emitWorkItemEvent(ctx, event, item, version, extra, db)` (`emit-item.ts`), which fills the item's project and team and the stable key `<id>:v<version>`. Always pass the transaction client: the event then leaves only if the transaction commits. Read any before-state you need (a `fromStateId`) once and pass it to both the audit entry and the event.

**`stableKey` names a version** (the map's rule 5): the dispatcher keys each rule's execution on `<ruleId>:<stableKey>`, so a re-delivered job never runs an action twice. `<id>:v<version>` for a change, a deletion's or move's own id for those, a row's own id for an insert.

### 4. Test the wiring

Run the usecase against the database with a bus dispatcher that collects events, and assert one event with the expected data and key, and none after a rollback (`tests/integration/automations.test.ts`). The catalogue guard then sees the emitter.

---

## Reserved events

`RESERVED_AUTOMATION_EVENTS` names what a later part emits: source control (5.3). (5.1d moved the date and recurring triggers out of it; 5.4b removed chat's `CHAT_MESSAGE_RECEIVED` by decision 713: no rule fires on chat messages, and the name is unknown, not reserved.) A rule naming one is refused at save (`TRIGGER_RESERVED`); the dispatcher refuses an event outside the catalogue. Move a name from the reserved list into the catalogue in the change that adds its emitter.

---

## Calling the bus directly

Anywhere you have a `RequestContext`:

```ts
import { emitAutomationEvent } from '@/app-layer/automation';

await emitAutomationEvent(ctx, { event: 'CYCLE_COMPLETED', entityType: 'Cycle', entityId: cycle.id, stableKey: `${cycle.id}:completed`, data: { projectId: null, teamId: cycle.teamId } }, db);
```

- The workspace, the actor's type and the time are stamped by the bus; a producer cannot supply them.
- A job's write names no person: its actor is the system user.
- Handler and dispatcher errors never propagate out of `emit()`.

---

## Loops

- **Depth** (decision 621): one counter across Next rules and every event an execution's writes cause. An execution past depth 5 is Skipped `DEPTH_LIMIT`.
- **Revisit**: a rule that would run again for the same entity under the same root is Skipped `REVISIT`, which ends two rules answering each other at once.
- **The save**: a Next or Otherwise rule that would lead back to the rule is refused (`RULE_WOULD_CYCLE`).

## Limits and failures

- **Execution limits** (decision 622): 5,000 executions an hour a workspace and 500 a rule, lowerable by an Admin (`PUT /automation-settings`); past one, Skipped `LIMIT_REACHED`, and one `AUTOMATION_LIMIT_REACHED` bell a scope and hour to the ACTIVE holders of `automations.manage`.
- **Failures** (decision 623): an action's refusal is a Failed execution with its code (the usecase's own reason, else one by status) and never retried; ten in a row, a setting the rule names that is gone, or its project archived put it on hold (`AUTOMATION_RULE_HELD`, audited). Turning it On clears the hold. "Run again" (`POST /automation-rules/:id/re-trigger`) replays one execution's event for that rule.
- **The watchdog** (`automation-watchdog`, every five minutes): Running past the rule's timeout (15 minutes when unset) is Timed out; Pending for 30 minutes is Failed `NEVER_STARTED`.
- **The log** (decision 628): `automation-execution-purge` (03:35 UTC) drops executions after 90 days with one counts-only audit entry. The log is its own record: the audit extension skips `AutomationExecution` (decision 778), so an execution's record, claim and settle write no `entity_lifecycle` row; what its action changes is audited by the usecase the action runs, and a person's cancel and "Run again" by their own entries.

---

## Extending the executor

`executeAction(ctx, rule, event, item)` switches on the action type and calls the usecase a person would call (the map's rule 4): never a repository write. To add an action type (as 5.1d added "Call webhook" and "Add review step"):

- a new `AutomationActionType` value in a migration of its own, its configuration schema in `automation.schemas.ts` (`ACTION_CONFIG_BY_TYPE`), its keys in `AUTOMATION_ACTION_KEYS`, and its `case`;
- return `SUCCEEDED` with an outcome of ids, `SKIPPED` with a code, or `FAILED` with a code; never throw (`failure()` turns a usecase's error into a code);
- a side effect that could repeat needs its own idempotency (the created-item table; the bell's dedupe key names the execution);
- read the workspace from the context, never from the configuration;
- an action that writes text writes it as a machine: no mentions, no person's act.

## The trigger filter

`matchesFilter` evaluates a rule's trigger filter: a recursive group (`{ logic: 'AND' | 'OR', conditions }`, at most three levels) of conditions over the event's data with `eq`, `neq`, `in`, `not_in`, `gt`, `lt` and `contains` (an array field holds the value). No filter matches every event of its trigger; a field the event does not carry never matches; the cascade mark is never read. A save refuses a field the event does not list in `event-fields.ts` (`FILTER_FIELD_UNKNOWN`). Conditions on the item as it is now are the list's own filter grammar (`conditions.ts`), evaluated by `listWorkItems` for that one item under the system user's visibility.

## Keys

`automations.view` (Owners, Admins, Members) reads rules, the log and the limits; `automations.manage` (Owners, Admins) does the rest. Building is a signed-in person's act (`assertWritesRuleAsPerson`); the saver must hold the action's own keys (`ACTION_KEY_MISSING`). Every route has a literal `requirePermission`, a rule in `route-permissions.ts` and its rows in the permission matrix (root `automations`).

## The Automations page (5.1b)

The page reads what the routes answer and nothing else. Its tabs are `/automations` (Rules), `/automations/executions` (the Execution log) and `/automations/analytics`; a rule opens at `?rule=<id>` and an execution at `?execution=<id>`, where the rule bells link (decision 639). The page asks `automationPageAffordances` on the server, and the builder disables Save, naming the keys, while the action needs one the viewer lacks (`heldKeys`, read from the same `AUTOMATION_ACTION_KEYS` table the save asks, now in `src/lib/automation/action-keys.ts`).

- **Test** is `POST /automation-rules/:ruleId/dry-run` (`automations.view`): the trigger's filter on the rule's newest execution and the conditions on an item named by key, through the list's read as the caller. It runs no action and writes nothing: no execution, audit entry or notice.
- **Run now** is the re-trigger route's `{ workItemId }` (`automations.manage`, a person): an On rule whose trigger's item is the event itself; one event with `runNow`, which the dispatcher matches to that rule alone with its filter set aside. Conditions, scope, depth and limits apply; the execution is `MANUAL` with the person, and the action acts as the automation.
- **Analytics** is `GET /automation-analytics?days=7|30|90` (`automations.view`): executions per UTC day by status, the busiest and slowest rules and the commonest codes, from at most 5,000 executions (`truncated` beyond), rates over finished executions only. Computed on every read.
- **Live**: every rule write records an `automationRule` change notice; an execution records none, and the log re-reads every 15 seconds while it is open.
- **On an item**: the Activity names the rule of an automation's write ("Automation: <rule name>"), from the audit stamp, or, for a comment, its `COMMENT_ADDED` entry; linked only for a reader of rules.

## The flow view (5.1c)

"List / Flow" on the Rules tab (`?view=flow`, decisions 612 and 613) draws the same filtered rules as cards and arrows on React Flow 13.0.3: one card per rule (its trigger, conditions and action), a solid arrow to its Next rule and a dashed one to its Otherwise rule, laid out by dagre. It is a view over the rules, never a second model: nothing about a card's place is stored.

- **The graph is pure.** `src/lib/automation/rule-graph.ts` projects rules to cards and arrows (a rule a filter left out is drawn when an arrow leads to it; an archived end is one placeholder card), lays them out (stable under the rules' order; the rules no arrow touches in rows below) and pre-checks a new arrow (`checkArrow`: the rule itself, the scope, the loop walk of the save's `chainWouldCycle`, the source action's keys). Only the flow view imports it, so dagre arrives with the flow view's chunk.
- **One door to React Flow.** `src/components/automations/AutomationFlowBuilder.tsx` is the only importer of `@xyflow/*` and its stylesheet, loaded only through `next/dynamic` (`ssr: false`) by `RuleFlowView.tsx`, behind an error boundary that offers the list; `scripts/first-load-js.mjs` fails a route whose first load carries React Flow (`react-flow__attribution`). Its attribution stays visible: `proOptions` is never passed (`tests/guards/react-flow-single-seam.test.ts`).
- **Setting a Next or Otherwise rule.** For a viewer the server says may build rules, dragging from a card's Next or Otherwise handle (or an arrow's head) onto another card sends the rule's versioned `PATCH` with `nextRuleId` or `elseRuleId`; the arrow waits as "Saving…" until the server answers. A refusal, the pre-check's or the server's (`RULE_WOULD_CYCLE`, `OUT_OF_SCOPE`, `ACTION_KEY_MISSING`, a version conflict), is a red arrow named "Not set" and a sentence above the canvas. Nothing is removed from the flow view: clearing a Next or Otherwise rule is the builder's.
- **Keyboard.** Cards are not focusable as such; each card's name is a button that opens the rule's sheet, whose Edit opens the builder, where Next and Otherwise are chosen from lists. The list view is the default.

## Schedules, webhooks and review steps (5.1d)

Owner decisions 620, 625 as amended by 659, 627, 632 and 633; `docs/porting/maps/5.1.md`, "Rules no decision names (5.1d, as built)".

- **Four triggers emitted for one rule.** `WORK_ITEM_DUE`, `CYCLE_STARTED` and `MILESTONE_DUE` (date triggers) and `RULE_SCHEDULE_FIRED` (a recurring rule) are `RULE_SCOPED_AUTOMATION_EVENTS` (`events.ts`): a date rule's offset is its own and a recurring rule's time is its own, so each fire is for ONE rule. The sweeps never use the bus: they enqueue `automation-event-dispatch` with the rule in `targetRuleId` and the cause (`SCHEDULE` or `RECURRING`, recorded as the execution's `triggeredBy`), and the dispatcher refuses such an event without a target. A webhook never listens to them (`WebhookEventName` leaves them out); "Call webhook" may still send one, under its public name (`work_item.due`, `cycle.started`, `milestone.due`, `automation_rule.schedule_fired`).
- **The schedule** is one client-safe schema, `ScheduleConfigSchema` (`src/lib/automation/schedule.ts`): `{ kind: 'DATE', offsetDays }` (−365 to 365; negative is before the date) or `{ kind: 'RECURRING', frequency, time, weekdays?, dayOfMonth? }` (`DAILY`, `WORKING_DAYS`, `WEEKLY` with one to seven ISO weekdays, `MONTHLY` with 1 to 28 or `LAST`; `HH:MM` on a quarter hour). It is `AutomationRule.scheduleConfigJson`, set exactly on a rule whose trigger a schedule drives (400 `SCHEDULE_REQUIRED` / `SCHEDULE_NOT_ALLOWED`, and the CHECK `AutomationRule_schedule_iff_trigger`). A cycle's start is heard by workspace rules only (400 `TRIGGER_WORKSPACE_ONLY`).
- **The date sweep** (`automation-schedule-sweep`, 00:20 in `NOTIFICATIONS_TZ`): for every On, unheld date rule, the open live items of live, unarchived projects due (`WorkItemRepository.dueForAutomation`, plan-checked), the milestones due and the cycles starting on today minus the offset, and the day before as the catch-up (`entityDateWindow`), each fired with the stable key `<entityId>:<date>`: a second sweep, the catch-up or a restart never fires one rule twice for one entity and date, and a moved date fires again for its new date. At most 2,000 fires a rule a sweep (a truncation is logged). "Today" is today in `NOTIFICATIONS_TZ`, as the due reminders and the cycle rollover read it; entity dates are date-only.
- **The recurring sweep** (`automation-recurring-sweep`, every 15 minutes at :02, :17, :32 and :47): every On, unheld recurring rule whose `nextFireAt` has passed fires once, for the latest missed time within 24 hours (`latestMissedFire`; older ones are skipped), with the stable key `<ruleId>:<scheduledFor>`, then moves `nextFireAt` on by one conditional claim (`AutomationRuleRepository.claimRecurringFire`, on the `nextFireAt` it read). A fire not enqueued is not claimed, so the next sweep makes it. `nextFireAt` is computed by the pure `nextRecurringFire` (`domain/automation/recurring.ts`) on every save that turns a recurring rule on or changes its schedule, and is NULL while the rule is not On (CHECK `AutomationRule_next_fire_recurring_only`). The time is read in the rule's calendar's zone (a project rule's team's working calendar, else the workspace's, else `NOTIFICATIONS_TZ`; `recurringCalendarFor`); a daylight-saving gap moves a fire to the next quarter hour that exists that day, an overlap fires once, and a fire is always on a later local day than the one before (at most once a day, decision 632). At most 50 recurring rules are On in a workspace (409 `RECURRING_LIMIT`, counted under the workspace's rule lock). A recurring rule names no item: Notify (no roles), Call webhook and Create work item only.
- **Spread over the hours.** A sweep's fires for one rule past the first 400, and for one workspace past the first 4,000, are enqueued with whole hours of delay (`fireDelayMs`), so one sweep does not spend the rule's (500) or the workspace's (5,000) hourly limit at once (decision 622). A fire the limit still refuses is `LIMIT_REACHED`; its key being taken, it is never made up.
- **Call webhook** (`WEBHOOK`, decision 659): the action names a live webhook of the workspace, or of the rule's own project (400 `OUT_OF_SCOPE`; 404 when gone), and queues one delivery on 5.2c's engine through `queueDeliveryToWebhook` (cause `AUTOMATION`, the execution's id as its event key and `executionId`), so the delivery has 5.2c's signing, retries and log and no rule holds a URL or a secret. The execution Succeeds once the delivery is queued, its outcome naming the delivery; a webhook Off, held or moved to another project fails it by name (`WEBHOOK_OFF`, `WEBHOOK_HELD`, `WEBHOOK_OUT_OF_SCOPE`), a deleted one holds the rule (`SETTING_GONE`). Saving the action asks `integrations.manage` of the saver (`SAVE_ONLY_KEYS`); the execution itself needs no key.
- **Add review step** (`ADD_REVIEW_STEP`, decision 627) calls `appendWorkItemReviewStep` (`usecases/review.ts`): one step (a name, all or any, due in working days, members and workspace recipient lists) appended after the item's live round's steps, so it is never an opened one, or into a new planned round when the item has none; it never sends the round and never responds. At most once per rule and round, held by `AutomationReviewStepAddition` (`(tenantId, ruleId, roundId)` unique, insert-only for `app_user`) in the step's own transaction, so a person who removes the step does not see it added again. A closed item is Skipped `ITEM_CLOSED`; a step the review rules refuse (a reviewer who is the assignee, a full round) fails with the review's code. It needs `work_items.edit`.
- **The builder** writes the schedule (`ScheduleFields` in `builder/TriggerFields.tsx`: days before, on or after the date; a frequency, a quarter-hour time, weekdays or a day of the month, with the calendar's zone named), and the rule's sheet says it in words (`scheduleWords`) with an On recurring rule's next fire. "Call webhook" lists the webhooks the viewer may read (`integrations.manage`) in the rule's scope.

## Chat channels on Notify (5.4b)

Owner decisions 710 to 713; `docs/chat.md`, "Chat channels"; `docs/porting/maps/5.4.md`, "Rules no decision names (5.4b, as built)".

- **The target.** `NotifyConfig.chatChannelIds` (`src/lib/automation/action-config.ts`): at most five channel ids, no repeats, default none; a Notify names at least one recipient (a person, a list or a role) or a channel. Notify gained a target, not a new action type: no migration of `AutomationActionType`.
- **The save** asks `integrations.manage` of the saver when the action names a channel (`saveKeysFor` in `src/lib/automation/action-keys.ts`, beside "Call webhook"; `ACTION_KEY_MISSING`), and `checkRule` refuses a channel that is not the workspace's (404 `Chat channel not found`). A removed channel may stay named, so a rule can be changed or turned off; its executions fail until then.
- **The execution.** Notify writes its bells and emails in its transaction as before; after that commit it calls `queueChatChannelPosts` (`usecases/chat-channel.ts`), which queues one `chat-channel-post` a channel that takes posts now (job id `chat-channel-post-<execution>-<channel>-<attempt>`, so an execution queues each post once). The execution Succeeds once one post is queued, as "Call webhook" succeeds once its delivery is queued, its outcome `{ notified, mailed, channels: [{ id, result }] }`; with none queued it Fails with `CHAT_CHANNEL_GONE`, `CHAT_CHANNEL_SHARED`, `CHAT_POST_NOT_QUEUED` or `CHAT_UNAVAILABLE`, its detail naming channel ids and results only. The post's own outcome is the job's (`chat.channel_posts` metric and its log line), not written back to the execution.
- **Limits.** The execution limits, depth and revisit apply before Notify runs, so a flood that is Skipped `LIMIT_REACHED` queues no post (`tests/integration/chat-channels.test.ts`).
- **The builder** lists the channels taking posts (`ChannelsField` in `builder/ActionFields.tsx`, `GET /chat/channels`) only for a viewer holding `integrations.manage`, and says a rule naming channels needs that key to anyone else; the rule's sheet says "and post to #ops" for a reader of the channels and "a chat channel" for anyone else (`rule-words.ts`). Two templates (category "Chat channels") ask for a channel (`draftProblems`' `chatChannel`).

## Testing map

- `tests/integration/automations.test.ts`: the event flow and the rollback, the actor and its audit stamp, the loop and the depth, the flood, the failing action and its hold, "Run again", the created item, the watchdog, the purge, the creator-left bell, two workspaces.
- `tests/integration/permission-matrix/automations.test.ts`: every route as each role.
- `tests/unit/automation/automation-engine-parts.test.ts`: the filter, the configurations, the keys, the person predicate, the stamp, the mark, the refusal codes, the cycle check.
- `tests/integration/automations-page.test.ts`: Test, Run now, the analytics, the Activity's rule name, the rule notice.
- `tests/rendered/automations.test.tsx` and `tests/unit/automation/rule-draft.test.ts`: the page, the sheets, the builder and its model.
- `tests/unit/automation/rule-graph.test.ts`, `tests/rendered/automation-flow.test.tsx` and `tests/guards/react-flow-single-seam.test.ts`: the flow view's graph, layout and pre-check, the view, and its one door.
- `tests/guards/automation-event-catalog-coherence.test.ts` and `tests/guards/person-only-predicate.test.ts`.
- `tests/integration/chat-channels.test.ts`, `tests/unit/automation/rule-words-channels.test.ts` and the channel cases of `tests/rendered/automations.test.tsx`: Notify's channels, from the save to the post, and the flood with channel targets.
- `tests/integration/automation-schedules.test.ts`, `tests/unit/automation/schedules.test.ts` and `tests/rendered/automation-schedules.test.tsx`: the schedules' saves and limits, both sweeps, Call webhook, Add review step and two workspaces; the schedule's schema, the date window and the recurring fires under daylight saving (property-tested); the builder's schedule and the sheet's words.

## Don'ts

- **Don't** write `AutomationExecution` rows or statuses outside the engine; cancel and "Run again" are the only routes that touch them.
- **Don't** emit inside a transaction without passing its client: an event from a rolled-back write is a lie.
- **Don't** put a title, text or value in an event's data, an execution row or an audit entry.
- **Don't** act on an item through a repository from an action: the usecase is where field sets, the Done check, versions and notices live.
- **Don't** give an execution a key its action does not need, or let anything a rule does count as a person's act.
- **Don't** re-export the bus from a new barrel: everything is at `@/app-layer/automation`.
