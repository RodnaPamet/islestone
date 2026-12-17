# The public API

Islestone's public API, version 1, for programs: a sync job, a report, an integration of your own. It is reached only with an API key, at `/api/v1/`, and its contract is the OpenAPI document at [`/api/v1/openapi.json`](../public/api/v1/openapi.json) (OpenAPI 3.1). Sub-phase 5.2a built the keys and the reads; writes come with 5.2b and webhooks with 5.2c. The decisions are ADR 0020 (owner decisions 641 to 660) and the porting map `docs/porting/maps/5.2.md`.

The internal API under `/api/t/<workspace>/…` is the app's own: it changes whenever the app does, and it answers 401 to a request carrying an API key.

## API keys

Make a key in **Settings → API keys** ("API key"). You choose:

- **A name**, 1 to 100 characters, to recognise it later.
- **Scopes**, at least one, from a closed list. You can name only the scopes whose permissions you hold.

  | Scope | What it reads (5.2a) |
  |---|---|
  | `workspace:read` | Projects, teams and their statuses, work item types, labels, cycles, milestones, custom fields and members |
  | `work_items:read` | Work items with their relations, links and comments |
  | `work_items:write` | Creating and changing work items (5.2b) |
  | `comments:write` | Commenting on work items (5.2b) |
  | `work_items:delete` | Deleting and restoring work items (5.2b) |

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
- **Rich text**: a description or comment is answered twice, as an item-text document (`description`, `body`) and as its plain text (`descriptionText`, `bodyText`).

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

The document lists every parameter and field. `GET /work-items` takes the list's filters (`projectId`, `teamId`, `typeId`, `statusId`, `statusCategory`, `priority`, `labelId`, `parentId`, `assigneeId`, `createdById`, `cycleId`, `milestoneId`, `waitingOnId`, `due`, `q`, `includeArchived`) and an order (`order`, `dir`).

### Pages

Two routes answer a page at a time (`docs/pagination.md`): `limit` (1 to 100) and `cursor`. A page answers `{ items, pageInfo: { hasNextPage, nextCursor } }`; pass `nextCursor` back as `cursor` until `hasNextPage` is false. A cursor is opaque and belongs to the same filters and order; a changed filter starts again from the first page. The other lists answer `{ items }` whole.

### Errors

Every error is the same envelope:

```json
{ "error": { "code": "FORBIDDEN", "message": "This API key does not have the work_items:read scope.", "requestId": "…" } }
```

| Status | When |
|---|---|
| 400 | A parameter is not valid (`details` names it) |
| 401 | The key is missing, malformed, unknown, revoked or expired, or its person is not active. The message never says which. |
| 403 | The key lacks the route's scope, or its person lacks the permission behind it. Recorded in the workspace's audit trail. |
| 404 | Not found, or not visible to the key (another workspace's, another project's, deleted) |
| 429 | A limit was reached; `Retry-After` says how many seconds to wait |

Every response carries `X-API-Version`, the date of the error contract.

### Limits

| Bucket | Limit |
|---|---|
| One address, before the key is checked | 600 requests a minute |
| One key, reads | 120 a minute |
| One key, writes (5.2b) | 60 a minute |
| One workspace, every key together | 1,200 a minute |

## Versioning

v1 changes only additively: a new route, a new optional parameter, a new field. A program must ignore fields it does not know. A change that would break a program is `/api/v2/`, and v1 is kept for twelve months after v2 is published. The committed OpenAPI document is rebuilt from the route table on every change, and CI refuses one that differs.

## For contributors

- Every v1 route is a row of `V1_ROUTES` (`src/lib/api/v1/routes.ts`) and a file `src/app/api/v1/<path>/route.ts` exporting `withApiKey('<scope>', handler)` with the row's scope written literally (`tests/unit/api-v1/routes.test.ts` holds both). The handler calls the usecase a person's route calls with the key's context, never a repository.
- Responses go through `src/lib/api/v1/serialize.ts`, the one place model names become API names (ADR 0006), and are described by the Zod schemas in `src/lib/api/v1/schemas.ts`.
- `npm run openapi:v1` rebuilds `public/api/v1/openapi.json`; commit it with the change. `npm run openapi:v1 -- --check` is CI's check.
- `tests/integration/api-v1-matrix/` drives every row through its handler: its scope answers the documented shape, the other scope is a 403, a Viewer's key reads, another workspace's id is a 404.
