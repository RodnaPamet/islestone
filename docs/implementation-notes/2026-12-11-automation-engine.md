# 2026-12-11 — The automation engine (sub-phase 5.1a)

The first of 5.1's four pull requests (decision 629): rules, events, dispatch, actions and limits, with no page. The decisions are `docs/porting/maps/5.1.md` (612 to 634) and ADR 0019; the choices no decision names are the map's "Rules no decision names (5.1a, as built)"; the contributor guide is `docs/automation-events.md`. This note keeps the design and the trade-offs in one place.

## Design

```
a usecase's transaction                       after the commit                     the worker
───────────────────────                       ────────────────                     ──────────
logEvent(...)                                 runAfterCommit(collector)            automation-event-dispatch
emitAutomationEvent(ctx, event, db) ──defer──▶   bus.emit(ctx, event)  ──enqueue──▶   dispatchAutomationEvent
  (rollback: dropped)                             stamp workspace, actor,             rules on the event (≤ 500)
                                                  time, cascade mark                  trigger filter
                                                                                      for each (≤ 100):
                                                                                        depth > 5? revisit?   → SKIPPED row
                                                                                        one tx: insert PENDING (unique key),
                                                                                                count the hour, claim
                                                                                        conditions on the item now
                                                                                        executeAction as Automation
                                                                                          (system user, action's keys,
                                                                                           ctx.automation) → the usecase
                                                                                        settle, failures, hold, bells
                                                                                        Next / Otherwise → chain job
```

An action's own write runs through the person's usecase under the automation context, so it emits events of its own; the bus stamps them with the execution's cascade (root, source, depth + 1), and the dispatcher refuses them past depth 5 or when the same rule comes round again for the same entity under the same root.

## Files

| File | Role |
|---|---|
| `prisma/schema/automation.prisma`, migrations `20270120120000` to `…120500` | The five tables, their CHECKs, RLS and grants; each enum value alone |
| `src/lib/live/collector.ts`, `src/lib/db-context.ts` | `deferAfterCommit` / `runAfterCommit`: the transaction's after-commit queue beside the change notices |
| `src/app-layer/automation/` | The catalogue, contracts, bus, filter, conditions, context, executor, engine, emitter helper |
| `src/app-layer/usecases/automation-rule.ts`, `automation-execution.ts` | Rules, limits, the log, cancel and "Run again" |
| `src/app-layer/jobs/automation.ts` | The two dispatches, the watchdog, the purge |
| `src/app-layer/policies/person-only.policies.ts` | `actsAsPerson`, the one person predicate |
| `src/app-layer/events/audit.ts` | `withAutomationStamp`: `via`, `ruleId`, `executionId` on every entry an execution writes |
| `src/app-layer/notifications/automation.ts` | The four bells |
| the work-item, intake, review, cycle, checklist-record and page usecases | The emitters (decision 618) |
| `src/app/api/t/[tenantSlug]/automation-*` | Seven route files under `automations.view` / `automations.manage` |

## Decisions

- **The collector, not a second seam.** 4.3a already gives every tenant transaction a collector published after the commit; automation events ride it as deferred work, so a rollback drops them and nothing new owns a transaction. The seven existing call sites, two of which enqueued inside their transaction, moved onto it.
- **The system user, cut down.** Decision 617 runs every execution as `sys_<workspace>`, whose default context is ADMIN with ADMIN's keys. The execution's context is rebuilt with role MEMBER (so visibility is every live project and no admin gate passes) and a permission set holding only the reads and the action's keys; the saver is asked for the same keys, so a rule never reaches further than its builder.
- **One predicate.** The person checks had grown (`recordsTimeAsPerson`, `setsHealthAsPerson`, …), each restating "not an API key, not a job, not the system user". They now ask `actsAsPerson`, which also refuses `ctx.automation` and `actorType: 'AUTOMATION'`; a guard holds every `…AsPerson` predicate to it, transitively.
- **Depth across events, not only chains** (decision 621). inflect counts only chained rules, so two rules answering each other's writes loop until a limit stops them. The mark travels in the event's data (never read by a filter) and the execution's context, so a Next rule and a caused event share one counter; the revisit refusal ends ping-pong at the second turn, before depth does.
- **Limits counted before the claim, in the same transaction.** The hourly count rows are locked and incremented where the execution is recorded, so a burst of jobs cannot overshoot; a refused execution is recorded Skipped and counts toward nothing. The bell is claimed once per scope and hour on the same row.
- **No retry, one re-read.** Decision 623 forbids retrying an action; a version conflict inside an action is still re-read and written once more, as the views do, because the conflict is the engine's own race with a person, not a failure of the action.
- **Created items keyed by rule and source.** A small table and an advisory lock on the pair, both inside the create's own transaction through `createWorkItem`'s hooks, so the check and the create cannot interleave with a second execution.
- **Names ADR 0006 bans.** The map spelled `AUTOMATION_CREATOR_LEFT` and `TARGET_GONE`; the vocabulary guard refuses both words schema-wide, so they are `AUTOMATION_AUTHOR_LEFT` and `SETTING_GONE` (an owner question in the report).
- **The digest learned a type.** `AUTOMATION_NOTICE` defaults to a daily email, and the digest listed only the types it knew how to re-check; it now re-checks a notice as a work-item or page row when it names one, so a default never mails nothing.
