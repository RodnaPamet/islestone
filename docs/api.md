# The public API

Islestone's public API, version 1, for programs: a sync job, a report, an integration of your own. It is reached only with an API key, at `/api/v1/`, and its contract is the OpenAPI document at [`/api/v1/openapi.json`](../public/api/v1/openapi.json) (OpenAPI 3.1). Sub-phase 5.2a built the keys and the reads, 5.2b the writes and idempotent requests, 5.2c webhooks (see "Webhooks" below and [`docs/webhooks.md`](webhooks.md)). The decisions are ADR 0020 (owner decisions 641 to 660) and the porting map `docs/porting/maps/5.2.md`.

The internal API under `/api/t/<workspace>/…` is the app's own: it changes whenever the app does, and it answers 401 to a request carrying an API key.

## API keys

Make a key in **Settings → API keys** ("API key"). You choose:

- **A name**, 1 to 100 characters, to recognise it later.
- **Scopes**, at least one, from a closed list. You can name only the scopes whose permissions you hold.

  | Scope | What it allows |
  |---|---|
  | `workspace:read` | Reading projects, teams and their statuses, work item types, labels, cycles, milestones, custom fields and members |
  | `work_items:read` | Reading work items with their relations, links and comments |
  | `work_items:write` | Creating and changing work items: their fields, assignee, waiting on, cycle, milestone, labels, custom-field values, relations and links |
  | `comments:write` | Commenting on work items, and changing or deleting your own comments |
  | `work_items:delete` | Deleting and restoring work items |

- **Projects**: every project you can see, or at most 50 named ones. A key limited to projects sees only those; if they are all deleted it sees nothing.
- **Expiry**: none, or the key's last day, at most 365 days ahead. You are reminded in the app seven days before a key expires.

The key is shown **once**, when it is made. Copy it then; Islestone keeps only its SHA-256 and a short prefix (`islk_` and seven characters) to show you which key is which. A key looks like `islk_` followed by 43 letters, digits, `-` and `_`.

**A key acts for you.** Every request it makes runs as the member who made it, with your permissions as they are when the request arrives, cut to the key's scopes and projects. If your role is narrowed, so is the key. If you are deactivated, the key is refused until you are active again; if you leave the workspace, the key is revoked. A key never does what only a person may do (record time, respond to a review, sign off a checklist, make another key).

**Replace key** makes a new key with the same name, scopes and projects and a new expiry; the old key keeps working for 24 hours, so a program can move to the new one without a gap. Replacing the new key again ends the old one at once.

**Revoke** ends a key at once (through the undo toast: the revoke is sent when it closes). An Owner or Admin sees every key in the workspace and can revoke any of them; the key's person is told in the app.

## Calling the API

```sh
curl -H "Authorization: Bearer $ISLESTONE_API_KEY" https://islestone.cloud/api/v1/workspace
```

- **Authentication**: `Authorization: Bearer islk_…` on every request. No cookie is read, and there is no CORS: call the API from a server, never from a browser page.
- **The workspace is the key's.** URLs carry no workspace; `GET /api/v1/workspace` answers its slug and name, and the calling key's scopes, expiry and projects.
- **Ids and keys.** Every object has an `id`. A work item's path parameter also takes its key (`ISL-123`), including a key it had before it moved project.
- **Names are the app's words**: a work item's status is `statusId` and `statusCategory`, never a model name.
- **Dates**: date-only fields (`dueDate`, `startDate`, a cycle's `startsOn`) are `YYYY-MM-DD` and carry no time zone; timestamps are ISO 8601 in UTC.
- **Rich text**: a description or comment is answered twice, as an item-text document (`description`, `body`) and as its plain text (`descriptionText`, `bodyText`). A write takes either: a document, or a plain string, converted by its lines (never read as Markdown). A string's `<@memberId>` tokens mention those members, as your own text in the app would: the key writes as you.

### The routes

| Route | Scope | Answers |
|---|---|---|
| `GET /workspace` | any live key | The workspace and the calling key |
| `GET /members` | `workspace:read` | Active members with their role |
| `GET /projects` | `workspace:read` | Projects the key may see (`teamId`, `archived=true`) |
| `GET /projects/{projectId}` | `workspace:read` | One project |
| `GET /projects/{projectId}/milestones` | `workspace:read` | Its milestones with their progress |
| `GET /projects/{projectId}/custom-fields` | `workspace:read` | Its custom fields with their options (`archived=true`) |
| `GET /teams` | `workspace:read` | Teams |
| `GET /teams/{teamId}/statuses` | `workspace:read` | A team's statuses in workflow order (`archived=true`) |
| `GET /work-item-types` | `workspace:read` | Work item types (`archived=true`) |
| `GET /labels` | `workspace:read` | Labels (`teamId`) |
| `GET /cycles` | `workspace:read` | Cycles (`teamId`, `status`: `upcoming`, `current`, `ended`, `completed`) |
| `GET /work-items` | `work_items:read` | A page of work items, filtered and ordered |
| `GET /work-items/{workItemId}` | `work_items:read` | One work item, by id or key |
| `GET /work-items/{workItemId}/relations` | `work_items:read` | Its relations |
| `GET /work-items/{workItemId}/links` | `work_items:read` | Its links |
| `GET /work-items/{workItemId}/comments` | `work_items:read` | A page of its comments, oldest first |
| `POST /work-items` | `work_items:write` | Creates a work item (201) |
| `PATCH /work-items/{workItemId}` | `work_items:write` | Changes its title, description, priority, type or dates, or its status alone |
| `DELETE /work-items/{workItemId}` | `work_items:delete` | Deletes it with its sub-items (`deletedCount`) |
| `POST /work-items/{workItemId}/restore` | `work_items:delete` | Restores a deleted item, by its id, with what was deleted with it |
| `PUT /work-items/{workItemId}/assignee` | `work_items:write` | Assigns it (`assigneeId`, `null` for nobody) |
| `PUT /work-items/{workItemId}/waiting-on` | `work_items:write` | Names the member an open item waits on (`waitingOnId`, or `null`) |
| `PUT /work-items/{workItemId}/cycle` | `work_items:write` | Puts it in a cycle of its team that is not completed (`cycleId`, or `null`) |
| `PUT /work-items/{workItemId}/milestone` | `work_items:write` | Puts it in a milestone of its project (`milestoneId`, or `null`) |
| `PUT /work-items/{workItemId}/labels` | `work_items:write` | Replaces its labels with the ones named (`labelIds`) |
| `PUT /work-items/{workItemId}/custom-fields/{fieldId}` | `work_items:write` | Sets one custom field's value, parsed against its type (`value`, `null` clears it) |
| `POST /work-items/{workItemId}/relations` | `work_items:write` | Relates it to another item, by id or key: `BLOCKS`, `RELATES` or `DUPLICATES` (201) |
| `DELETE /work-items/{workItemId}/relations/{relationId}` | `work_items:write` | Removes one of its relations |
| `POST /work-items/{workItemId}/links` | `work_items:write` | Links a URL, pull request or commit (201) |
| `DELETE /work-items/{workItemId}/links/{linkId}` | `work_items:write` | Removes one of its links |
| `POST /work-items/{workItemId}/comments` | `comments:write` | Comments on it (201) |
| `PATCH /work-items/{workItemId}/comments/{commentId}` | `comments:write` | Changes your own comment |
| `DELETE /work-items/{workItemId}/comments/{commentId}` | `comments:write` | Deletes your own comment |

The document lists every parameter and field. `GET /work-items` takes the list's filters (`projectId`, `teamId`, `typeId`, `statusId`, `statusCategory`, `priority`, `labelId`, `parentId`, `assigneeId`, `createdById`, `cycleId`, `milestoneId`, `waitingOnId`, `due`, `q`, `includeArchived`) and an order (`order`, `dir`).

### Writes

Every write goes through the same rules a person's change in the app does: the item's type's field set (400 `FIELD_SET_UNMET` naming the fields a create or a change leaves out, 400 `FIELD_HIDDEN` for a field the type hides), a project that is archived (409 `PROJECT_ARCHIVED`), a closed item for waiting on (409 `ITEM_CLOSED`), a start after the due date (400 `START_AFTER_DUE`), the blocks cycle (409), the item's bells, its watchers' notices, its Activity and the workspace's automations. The audit trail records each write as yours, made through the key (`via: api_key` and the key's id). What only a person may do is not in v1: an estimate, an item's answer, a review response, time.

- **A body** is JSON, at most 1,000,000 bytes (413 above). A field the route does not take is a 400, never ignored.
- **Status alone.** `PATCH /work-items/{id}` changes the status (`statusId`, another status of the item's team) only when it names nothing else; with another field it is 400 `STATUS_CHANGED_ALONE`. Send two requests.
- **Versions.** A work item's answer carries `version` and an `ETag: "<version>"`. Send it back as `If-Match: "<version>"`: a title or description change without it is 428, and any change naming a version the item has moved past is 409 `VERSION_CONFLICT` (read it again, then decide). The other changes take `If-Match` when you name it and do not need it.
- **Your own comments.** A key changes and deletes only its person's comments (403 otherwise), and never moderates another member's, even an Owner's key. An item's marked answer cannot be changed or deleted (409 `ANSWER_LOCKED`).

### Idempotent requests

A `POST` may carry `Idempotency-Key: <value>`, 1 to 255 visible ASCII characters (a UUID is usual; 400 `IDEMPOTENCY_KEY_INVALID` otherwise). Send the same value when you send the same request again after a timeout or a dropped connection:

- the same value, method, path and body (byte for byte) within 24 hours answers the first request's answer again, with `Idempotent-Replayed: true`, and writes nothing;
- the same value with a different request is 422 `IDEMPOTENCY_KEY_REUSED`;
- the same value while the first request is still being answered is 409 `IDEMPOTENCY_KEY_IN_USE`: wait, then send it again.

Only a success is kept. A request answered with an error frees its value, so you can fix the request and send it with the same value. A value is your key's alone (another key's same value is another request), and after 24 hours it is new again. Islestone keeps the value's and the request's SHA-256 and the answer encrypted, never the value or the body. `PATCH`, `PUT` and `DELETE` ignore the header: send them again as they are.

### Pages

Two routes answer a page at a time (`docs/pagination.md`): `limit` (1 to 100) and `cursor`. A page answers `{ items, pageInfo: { hasNextPage, nextCursor } }`; pass `nextCursor` back as `cursor` until `hasNextPage` is false. A cursor is opaque and belongs to the same filters and order; a changed filter starts again from the first page. The other lists answer `{ items }` whole.

### Errors

Every error is the same envelope:

```json
{ "error": { "code": "FORBIDDEN", "message": "This API key does not have the work_items:read scope.", "requestId": "…" } }
```

| Status | When |
|---|---|
| 400 | A parameter or body is not valid (`details` names it) |
| 401 | The key is missing, malformed, unknown, revoked or expired, or its person is not active. The message never says which. |
| 403 | The key lacks the route's scope, or its person lacks the permission behind it. Recorded in the workspace's audit trail. |
| 404 | Not found, or not visible to the key (another workspace's, another project's, deleted) |
| 409 | A conflict: a stale version (`VERSION_CONFLICT`), an archived project, an idempotent request still being answered (`IDEMPOTENCY_KEY_IN_USE`) |
| 413 | The body is larger than 1,000,000 bytes |
| 422 | An `Idempotency-Key` used for a different request (`IDEMPOTENCY_KEY_REUSED`) |
| 428 | A title or description change without `If-Match` |
| 429 | A limit was reached; `Retry-After` says how many seconds to wait |

A refusal's reason is `error.details.reason` where the status alone does not say it (`VERSION_CONFLICT`, `FIELD_SET_UNMET`, `FIELD_HIDDEN`, `STATUS_CHANGED_ALONE`, `IDEMPOTENCY_KEY_INVALID`, a scope's `SCOPE_REQUIRED`), and `error.code` for the idempotency conflicts (`IDEMPOTENCY_KEY_REUSED`, `IDEMPOTENCY_KEY_IN_USE`).

Every response carries `X-API-Version`, the date of the error contract.

### Limits

| Bucket | Limit |
|---|---|
| One address, before the key is checked | 600 requests a minute |
| One key, reads | 120 a minute |
| One key, writes | 60 a minute |
| One workspace, every key together | 1,200 a minute |

## Webhooks

The other direction: a webhook sends a signed `POST` to a URL a workspace admin chose each time one of the chosen events happens (5.2c; ADR 0020 §13). Webhooks are set up in Settings → Webhooks by a holder of `integrations.manage`, never through v1 or with a key. A delivery's body is `{ type, id, occurredAt, workspace, actor, data }` through the same serializer as v1 (so `statusId`, never `stateId`), with `data.workItem` naming an item's key, title, status and project key; its headers are Standard Webhooks' (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,…`). The events, the payload, how to verify a signature in three languages, the retries and holds and the delivery log are [`docs/webhooks.md`](webhooks.md).

## Versioning

v1 changes only additively: a new route, a new optional parameter, a new field. A program must ignore fields it does not know. A change that would break a program is `/api/v2/`, and v1 is kept for twelve months after v2 is published. The committed OpenAPI document is rebuilt from the route table on every change, and CI refuses one that differs.

## For contributors

- Every v1 route is a row of `V1_ROUTES` (`src/lib/api/v1/routes.ts`) and a file `src/app/api/v1/<path>/route.ts` exporting `withApiKey('<scope>', handler)` with the row's scope written literally (`tests/unit/api-v1/routes.test.ts` holds both). The handler calls the usecase a person's route calls with the key's context, never a repository.
- Responses go through `src/lib/api/v1/serialize.ts`, the one place model names become API names (ADR 0006), and are described by the Zod schemas in `src/lib/api/v1/schemas.ts`.
- `npm run openapi:v1` rebuilds `public/api/v1/openapi.json`; commit it with the change. `npm run openapi:v1 -- --check` is CI's check.
- `tests/integration/api-v1-matrix/` drives every row through its handler. Reads (`scopes.test.ts`): its scope answers the documented shape, the other scope is a 403, a Viewer's key reads, another workspace's id is a 404. Writes (`writes.test.ts`): its scope alone answers the row's status and shape, every other scope and a read-only key are a 403, a Viewer's key is a 403, another workspace's ids and a key limited to another project are a 404; a write row without its case there fails the suite.
- A write row names its request schema (`request`), its status (`status`, 201 for a create) and whether `If-Match` is asked (`ifMatch`); every POST row is idempotent (`isIdempotent`). The handler reads the parsed body from `withApiKey`'s `body` and answers `created(...)` for a 201.
- Idempotent requests are `src/app-layer/usecases/api-idempotency.ts` over `ApiIdempotentRequest` (row-level security; its answer in the encryption manifest), claimed before the handler and finished or released after it by `withApiKey`; the hourly `api-idempotency-purge` job deletes the rows past their expiry (`tests/integration/api-v1-writes.test.ts`).
