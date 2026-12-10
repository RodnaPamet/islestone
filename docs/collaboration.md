# Collaboration

Sub-phase 4.1b (`docs/porting/maps/4.1.md`, "Collaboration (4.1b)" and "Rules no decision names (4.1b, as built)"; ADR 0005 §4 to §6; ADR 0015 §2 and §9; owner decisions 345, 346 and 357 to 363), with 4.1c's client ids and attribution (decision 354; "Rules no decision names (4.1c, as built)"), and 4.1e's page versions written by the store path and the save and restore changes of the private port (decisions 348, 349 and 361; "Rules no decision names (4.1e, as built)"), and 4.2b's canvas (a canvas is a page: its branch of the store path, its awareness and the private port's `canvas` change; `docs/porting/maps/4.2.md`, "Collaboration (4.2b)" and "Rules no decision names (4.2b, as built)"; [`docs/canvas.md`](canvas.md); decisions 387 to 390), and 4.3c's presence: one socket per tab, an item's presence room and its token, "Here now" and the caps of decision 438 (`docs/porting/maps/4.3.md`, "Presence" and "Rules no decision names (4.3c, as built)"; ADR 0005 §5; decisions 433 to 436 and 438; issue #148). This page describes what is built: the collaboration server, its token, how losing access reaches an open editor, the store path, who wrote what, the caps, the server-side write path, presence and how the server runs. The editor itself is in [`docs/pages.md`](pages.md), "The editor".

A page's body is a Yjs document. Its stored state is the source of truth (ADR 0005 §6.4); the collaboration server is the only writer of that state and its projections (§6.6); every connection carries a signed 60-second token and is re-checked on every refresh (§6.2); agents never connect (§6.12).

## The server (decisions 357 and 359)

`scripts/collab.ts` starts Hocuspocus 4 (`src/collab/server.ts`) as its own process. In production it is the `collab` service, built into the worker image as `dist/collab.mjs` (`scripts/build-worker.mjs`; no third image), named `islestone-collab`, 384 MB with a 256 MB heap, half a CPU, rolled by Watchtower like the worker and started through `scripts/wait-for-migrations.mjs`. Locally, `npm run collab` (with `COLLAB_PORT`, `COLLAB_INTERNAL_PORT`, `NEXT_PUBLIC_COLLAB_URL` and `COLLAB_INTERNAL_URL` from `.env.example`); the Playwright server starts it beside the app.

**One instance** (decision 359): documents live in its memory, there is no `@hocuspocus/extension-redis` (whose dependency `@sesamecare-oss/redlock` 1.4.0 declares `UNLICENSED`), so no page update crosses Redis, and the caps are counted exactly in memory. A second instance is a later decision.

Two listeners:

| Port | What | Reached by |
|---|---|---|
| `COLLAB_PORT` (1234) | The public WebSocket listener | Caddy, `wss://islestone.cloud/collab/…` (decision 358) |
| `COLLAB_INTERNAL_PORT` (1235) | `GET /healthz` and the app's signed `POST /internal/pages/:pageId/apply` | The app (`COLLAB_INTERNAL_URL`) and the container's healthcheck; never Caddy |

## The route through the edge (decision 358)

The same origin: `deploy/caddy/islestone.caddy` routes a request under `/collab` that carries `Connection: Upgrade` and `Upgrade: websocket` to `islestone-collab:1234`, before the app, setting `X-Forwarded-For` from the connection; anything else under `/collab` is a 404. The Next middleware never sees these requests: the token, the server's `Origin` check and its per-address upgrade limit stand in for the edge's checks. Caddy's request-body limit does not reach WebSocket frames; the server caps them itself. The `collab` service joins the shared Caddy network (`agrent_internal`) beside `app`, because Caddy runs there; its private port is reached only by name and is never routed.

The browser's address is `NEXT_PUBLIC_COLLAB_URL`, or by default the app's own origin under `/collab` with the WebSocket scheme (`src/lib/collab/url.ts`). The CSP's `connect-src` names that origin explicitly (`src/lib/security/csp.ts`).

## The collaboration token

`POST /api/t/:slug/pages/:pageId/collaboration-token` (`requirePermission('pages.view')`, through `getTenantCtx`, so the workspace MFA gate applies; `mintCollaborationToken` in `src/app-layer/usecases/page-collaboration.ts`) answers `{ token, documentName, access, expiresInMs, refreshInMs }`:

```
v1.<tenantId>.<pageId>.<userId>.<userSessionId>.<sessionVersion>.<access>.<issuedAtMs>.<nonce>.<mac>
mac = HMAC-SHA256(deriveSubkey('islestone-collaboration-token-v1'), everything before `.<mac>`)
```

- The sign-in session and its version are read from the request's own session JWT (`currentSessionClaimsOf`), never from the body; a request that names no session is a 401, and an API key cannot mint (a person opens a page in the editor).
- `access` is `write` when the caller holds `pages.edit` and the page's tree takes writes (not an archived project's), else `read`. A page the caller cannot read is a 404.
- It lives 60 seconds and has one spelling of every part (`src/lib/collab/token.ts`, the lesson of `form-token.ts`): a re-spelled MAC, version or time is malformed.
- The document name is `<tenantId>/page/<pageId>`; a name alone grants nothing.

## Authentication and staying authorised

On upgrade the server refuses an `Origin` other than the app's own (403) and more than 30 upgrades a minute from one address (429), before the socket opens. Then each page connection authenticates (`onAuthenticate`):

1. the token's MAC and age;
2. the document name equal to the token's workspace and page;
3. the connection caps (below);
4. `authorizeCollaboration`, which re-reads the sign-in session (its row live, not revoked or expired, the person's `sessionVersion` unchanged: `src/lib/security/session-liveness.ts`), the membership (ACTIVE in a live workspace, holding `pages.view`) and the page (live, in a tree the person may read, through `loadReadablePage`), and answers the access the person has now, never more than the token's.

A `read` connection is read-only: Hocuspocus applies none of its updates. Any refusal is a generic `permission-denied`; the reason is a metric, never told to the client.

**Refresh.** The editor fetches a fresh token every 45 seconds and sends it over the open connection (`onTokenSync`); each refresh re-runs every check, binds the same person, workspace and page, and may downgrade `write` to `read` or, with a new `write` token, back. A connection whose token was not refreshed within its 60 seconds is closed by the server's sweep (`token-expired`).

**Losing access at once (decision 360).** The usecases that take access away record content-free change notices into their transaction's collector, which publishes them on the workspace's Redis channel after the commit through the one guarded publish function, `publishChangeNotices` (`src/lib/collab/notices.ts`, a strict Zod schema: a notice carries a kind, an operation and ids, never a title or a value). Since 4.3a every writer of a table a live view shows records its notices the same way (docs/live-updates.md, "Recording and publishing"); a session's revocation, a person's rather than a workspace's, publishes after its own commit:

| Act | Notice |
|---|---|
| A member removed or deactivated; a role or custom role changed or assigned (`tenant-admin.ts`, `custom-roles.ts`) | `{ kind: 'access', userId }` for each person affected |
| A session revoked, "sign out other sessions", "revoke all" (`session-security.ts`, `session-tracker.ts`) | `access`, in every workspace the person is an ACTIVE member of (a session is the person's) |
| A page deleted or moved (`page.ts`) | `{ kind: 'page', op: 'delete' \| 'move', pageId }` for every page of the subtree |
| A project archived, deleted or restored (`project.ts`) | `{ kind: 'page', op: 'scope', pageId }` for each of its live pages (at most 2,000) |

The server subscribes to every workspace's channel (`src/lib/live/notice-subscriber.ts`, shared since 4.3a with the app's change-notice stream) and re-checks the connections a notice names with `authorizeCollaboration`: closed (`forbidden`) when the person may no longer read the page, downgraded to read-only (a stateless `{ type: 'access', access: 'read' }` the editor follows) when they may no longer write. Delivery is at most once; a lost notice is caught by the refresh within a minute. 4.3a built the change-notice stream and the other notice kinds on the same function and channel (docs/live-updates.md); the server ignores every kind but `access` and `page`, and a `page` notice of op `comments` (a page's comments changed, decision 487), which takes no access away.

## The store path

`onLoadDocument` reads `PageContent.state` (decrypted by the encryption extension, base64-decoded) into the document, and refuses a stored state past the cap. `onStoreDocument` (debounced 2 seconds, at most 10) encodes the state and calls `storePageContent` as the workspace's system user, in one transaction:

- the state as base64 text (decision 346), encrypted by the manifest like `contentJson` and `plainText`, and its size;
- the projections, when the state projects over the shared schema (`src/lib/pages/projection.ts`): every node, mark and attribute the schema does not know dropped, every link outside the sanitiser's schemes dropped, the result built and checked over the schema; a state that does not project keeps the stored projections (never an unvalidated one) and the store's log line says what was dropped, by count, never the content;
- `Page.contentUpdatedAt`;
- one `PAGE_EDITED` entry for each person the ten-minute window says is due (ADR 0005 §6.11), written as that person, or by the system user naming them by id when they no longer resolve; never what was written.

- from 4.1c, what the validated content names (`pageReferences`): the page's `PageItemMention` rows replaced (the work items behind "Mentioned in pages"), and the person mentions the server attributed recorded as their authors' writes (`recordPageMentionsInTx`, below); a content that did not validate, or a deleted page, leaves both as stored. The mention bells and emails ring after the commit.
- from 4.1e, the page's versions (decision 349; `docs/pages.md`, "Versions"): `storePageContent` locks the content row, reads the newest version and plans with the pure `planPageVersions` (the quiet rule, the hourly rule and any save or restore the private port queued for this store), then inserts the planned versions numbered after the newest, audits a saved one `PAGE_VERSION_SAVED` and a before-restore one `PAGE_VERSION_RESTORED` as the person who asked, and keeps `PageContent.editingSince` and `contributorIds` (who edited since the newest version; the server hands each store the people whose connections changed the document since the last one). A version holds the validated `contentJson`; a store whose state did not project records none.

**A canvas** (4.2b) has its own branch: the server reads the page's kind when it loads the document, and stores a canvas through `storeCanvasContent` instead (the canvas projection: the records the canvas schema keeps, sorted, and their texts in reading order; refused past a canvas cap with `canvas-full`; no version, mention or search vector yet). [`docs/canvas.md`](canvas.md), "The store path" and "Caps".

- from 4.4c, images (decision 457; ADR 0005 §6.7): `storePageContent` and `storeCanvasContent` read the page's own live `EMBEDDED` attachment ids in the store's transaction and hand them to the projection, which keeps an image node, a canvas asset or an image shape only when it names one of them; any other is dropped and counted, never stored in the projection and never served. The Yjs state itself is stored as it is, as for every dropped node.

A store whose state vector did not change and that has no new contributor writes nothing. `PageContentRepository.store` is the only writer of the row's state and projections, called only from `storePageContent`, which only the server calls (`tests/guards/page-content-write-seam.test.ts`); a page's create writes the row empty and the purge's cascade deletes it.

## Client ids and attribution (4.1c; decision 354)

A CRDT has no author per write: the server sees merged updates from several connections. Every Yjs item carries the client id of the document that made it, so the server keeps, per loaded page, which person each client id belongs to (`ClientClaims` in `src/collab/attribution.ts`):

- **A client id is claimed** by the first person whose connection sends a sync step 2 or an update holding structs of it that the server's document does not hold yet (`beforeSync`, `Y.parseUpdateMeta` against the document's state vector).
- **An update holding new structs of a client id another person claimed is refused** and its connection closed (`forbidden`; metric reason `client_claimed`), so nobody writes as someone else. Content another client made, which a client relays back because the server already holds it, claims nothing; a read-only connection sends no updates and claims nothing.
- **The server's own document's client id is reserved** at load (the direct connection of the server-side write path, decision 361): no person claims it, and what it writes is attributed to nobody.
- **On each store** the server walks the page's person mention nodes (at most 2,000; `mentionNodesOf`), keyed by their Yjs item id, and hands `storePageContent` everybody they name now and, for each node new since the last store (or the load), the person whose client inserted it (`mentionDelta`). A node whose client id nobody claimed while the page was loaded (written before the server started, or by the server-side path) is attributed to nobody and records nothing. The seen set moves forward only after the store commits.

The claims live in memory with the loaded document, one instance (decision 359): unloading a page forgets them, which only means older nodes are never attributed again.

## Server-side writes (decision 361)

The app never writes `PageContent`. `applyPageChange` (`src/lib/collab/internal.ts`) posts `{ tenantId, pageId, actorUserId, change: { kind: 'replace', contentJson } }` to the private port, signed with an HMAC under `deriveSubkey('islestone-collab-internal-v1')` over `<timestamp>.<body>` (one spelling, refused after 30 seconds). The server checks the signature, the body and that the acting person may still edit the page (`authorizeServerWrite`: ACTIVE, `pages.edit`, a live page in a writable tree), then applies the change through a direct connection in one Yjs transaction (`replaceDocContent`: the content validated, the fragment diffed towards it, so unchanged blocks keep their identity) and stores it before answering. Live editors see it at once; the next store keeps it. Content that does not project is a 400; when the server cannot be reached the app answers 503 (`COLLABORATION_UNAVAILABLE`) and nothing changes. 6.2's approved proposals will use `replace`.

4.1e adds two change kinds, each a person's act (`savePageVersion`, `restorePageVersion` in `usecases/page-version.ts`; the answer is `PageChangeAnswerSchema`):

- **`saveVersion { name }`** queues a saved-version request on the page's document and asks the store the direct connection's disconnect runs to record it, answering `{ stored, version }`; with editors connected it records the live document, with none the stored one (the direct connection loads it). A store that fails drops the request and answers 503, which the app passes on as 503 `COLLABORATION_UNAVAILABLE`: nothing was saved.
- **`restoreVersion { versionId }`** reads the version as the person restoring (404 `not_found` when the page holds no such version), takes the live content's projection and the people who edited since the last store, replaces the live content with the version's through `replaceDocContent` in one Yjs transaction, and queues a before-restore request carrying what it replaced, so the store records that version first; the answer names both. When that store fails the restore stays in the live document and the request waits for the next store, which records it (`stored: false`).

Both are refused like `replace` when the acting person may no longer edit the page. Since 4.2d a canvas takes both: a save records the canvas's projection and its Yjs state, and a restore reads the version's records and writes them over the live canvas in one transaction, leaving its `meta` as it is (`docs/canvas.md`, "Versions").

4.2b adds **`canvas { operations }`** (`src/lib/canvas/operations.ts`): add shapes and bindings, set a shape's props, remove shapes or bindings, the whole set checked against the live canvas before anything is written and applied in one Yjs transaction as the acting person; a refusal is 422 `{ error: 'canvas', reason }` (`INVALID_RECORD`, `EXISTS`, `NOT_FOUND`, `NOT_A_SHAPE`, `NOT_ON_CANVAS`, `NO_PAGE`, `OVER_CAP`), which `applyPageChange` reads as refused, and nothing changes. The kinds are kept apart: a canvas takes only `canvas`, a text page never takes it (400 `kind`). Nothing in the app calls it yet; a version restore (4.2d) and an approved canvas-edit proposal (6.2, decision 397) are its callers. [`docs/canvas.md`](canvas.md), "Server-side writes".

## Caps and rate limits (decision 362; H4 sets the final values)

`src/collab/limits.ts`:

| Cap | Value | When passed |
|---|---|---|
| A page's state | 4 MB | Not loaded; on store, not stored, every connection closed (`page-too-large`) and later changes refused while it is loaded |
| One message | 1 MB | Refused by the socket server before authentication (`maxPayload`) |
| Messages per document on a socket | 60 a second, bursts to 120 (decision 438: per document) | That document's connection is closed (`rate-limited`); the socket and its other documents stay |
| Bytes per document on a socket | 4 MB a minute | The same |
| Awareness | 2 KB a state, 20 updates a second per document | The state dropped; past the rate the update is dropped, never the connection closed (issue #148) |
| Connections | 30 per person per workspace, 600 per workspace (decision 438), pages and presence rooms counted together | The authentication is refused |
| Upgrades | 30 a minute per address | 429 before the socket opens |

Every refusal is a metric (`collab.refusals`, by reason, never a workspace, page or person); stores are `collab.store.duration` and `collab.store.state_bytes`; the open connections are `collab.connections.open`, by `kind` (`page`, `item`: the presence rooms counted beside pages, decision 438).

Decision 362's values, as decision 438 (2026-12-03) amended them for 4.3's presence rooms; H4 sets the final values. Each document a socket carries is its own connection (Hocuspocus authenticates each), so every rate above is per document on a socket, never shared by the socket's documents, and the connection caps count a person's documents across their sockets.

**The E2E server.** Every Playwright spec reaches the collaboration server from the loopback address, and since 4.3c every item detail opens a socket, so `scripts/collab.ts` lifts the per-address upgrade limit (`upgradesPerIpPerMinute: null`) beside `AUTH_TEST_MODE=1` and `NEXT_TEST_MODE=1`, as the app's own limits are lifted, and only there; `tests/guards/e2e-isolation.test.ts` (rule 3) holds every Playwright web server to both flags.

## Presence (decisions 363 and 433 to 436)

Carets and selections, named, inside the editor (Tiptap's collaboration caret over Yjs awareness). The server rewrites every awareness state's user to the connection's person, named as it read them from the membership and coloured from their id (ADR 0005 §5): a client cannot appear as someone else, and a connection's awareness is limited to the one Yjs client it first used.

**"Here now" (4.3c, decision 433)** shows who else has an item's detail (page and sheet) or a page open: up to five avatars, then "+N", each named on hover, on focus and to a screen reader, on an item with what they are doing ("Viewing", "Editing the description", "Writing a comment"), and dimmed and said to be away when their tab has been hidden for 2 minutes (`useTabIdle`). Never the viewer, in any of their tabs; each person once, their most engaged tab winning. It renders nothing while nobody else is here. The pure rules are `src/lib/collab/presence.ts` (`itemPresenceState`, the server's; `hereNowPeople`, the browser's), the row `src/components/presence/HereNow.tsx`, loaded on demand through `React.lazy` (`lazy-here-now.tsx`), so no route's first load carries it. A canvas's "Here now" is the same component over its page's awareness (4.2b).

- **A page** (decision 434) needs no room: its row reads the awareness of the page's own document, beside the title (`PageHereNow`, handed the editor's provider by `PageBody`). A page's carets show where each person is, so its row names who is here and not what they do.
- **A canvas** (4.2b, decision 390) is a page: its row reads the canvas document's awareness the same way (`CanvasBody` hands its provider up). Inside the canvas each editor shares its pointer and selection (`canvas: { cursor, selected }`), and the server keeps a canvas connection's awareness to the person, `idle` and that field, sanitised (`canvasPresenceState` in `src/lib/collab/presence.ts`: finite coordinates, at most 40 shape ids); each client draws the others as tldraw's own collaborator cursors and selections, never synced as records ([`docs/canvas.md`](canvas.md), "Presence").
- **An item** gets a **presence room**: the document `<tenantId>/item/<workItemId>`. Its token is `POST /api/t/:slug/work-items/:workItemId/presence-token` (`requirePermission('work_items.view')`, `mintPresenceToken` in `src/app-layer/usecases/work-item-presence.ts`): the token's format with the kind `i1` in place of `v1`, inside what the MAC signs, so neither kind is ever read as the other; the workspace, the item, the person, the sign-in session and its version; always `read`; 60 seconds, refreshed every 45; a 404 for an item the caller cannot read, a 401 without a session, a refusal for an API key, an agent or a job (`assertActingAsPerson`). The server's item branch (`authorizeItemPresence`) re-reads the session, the membership holding `work_items.view` and the item, live and in a project the person may see (`loadReadableItem`, one statement), on every authentication and every refresh. The room is read-only, never loaded from or stored to the database (`onLoadDocument` answers it empty, `onStoreDocument` returns before anything is written), and carries no content: a sync step or an update with any struct or deletion closes the connection (`presence-only`). Each awareness state is kept to the user the server sets and the client's `doing` and `idle`, an unknown `doing` read as viewing (decision 435): a comment's draft, a description's text and a cursor never enter it.
- **Losing access.** An `access` notice re-checks the person's rooms as their pages; a `workItem` notice of op `delete` re-checks the item's room, and a `project` delete the rooms of its items; each closes (`forbidden`) what the item branch now refuses, and the refresh and the sweep are the backstops.
- **Who sees whom** (decision 436). Everyone who may read the item or page sees everyone else in it, Viewers included; nobody can hide. Presence lives in the server's memory only: never stored, audited, exported or logged with a person. Agents never connect.

## One socket per tab (decision 434)

A tab opens one `HocuspocusProviderWebsocket` (`acquireCollabSocket` in `src/lib/collab/shared-socket.ts`, counted by its holders and closed 5 seconds after the last lets go, so a navigation reuses it) and attaches every provider to it: the page editor's (`use-page-collaboration.ts`) and every item's presence room (`src/components/presence/use-item-presence.ts`). The server authenticates each document on the socket apart, holds each to its own rates, and closes one document without the others.

**When the server closes a document** for a lapsed token or a rate refusal, the client reattaches the same provider and the same Y.Doc, at once for a lapsed token and after a second for a rate refusal: the sync sends the server what it lacks, so nothing typed meanwhile is lost. Issue #148 was the opposite: an awareness update past its rate closed the editor's connection, the server dropped what it had queued, and the editor opened a new document, losing what the server had not yet taken. Since 4.3c an awareness update past its rate is dropped (a removal still passes) and the connection stays; the editor sends its updates in batches of 100 ms (`flushDelay`), merged, its awareness collapsed to the latest state, so fast typing stays well inside every rate; and a reopened document keeps its Y.Doc. `tests/integration/presence.test.ts` and `tests/e2e/presence.spec.ts` hold each part.

## Shutdown

On SIGTERM the server stops taking upgrades, stores every loaded page with pending changes and closes its connections within `SHUTDOWN_COLLAB_STORE_MS` (12 seconds), then drains its audit stream and telemetry, inside the service's 20-second grace period. Editors reconnect to the next container and resend what was not acknowledged.

## Logs

Connection ids, page ids, sizes, counts and reasons; never an update, a projection, a name, a token or who is present.
