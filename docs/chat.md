# Chat: Slack

Sub-phase 5.4a (ADR 0022; `docs/porting/maps/5.4.md`; owner decisions 698 to
709). Slack lets members create work items from messages and see previews of
links to work items, each act as the member who linked their Slack account.
Channel posts through Notify are 5.4b's and are not built. Microsoft Teams is
deferred to the port of inflect-compliance's Agent 365 integration (decision
702, issue #223). Comment by email (5.4d) is in `docs/intake.md` and
`docs/notifications.md`.

## The words

ADR 0006: a **Chat connection** is one workspace's link to one Slack
workspace; a **Linked chat account** is a member's own Slack user; an **Item
preview** is the card Slack shows for a link to a work item. Slack's own words
(installation, team, unfurl, bot, message) stay inside the adapter
(`src/app-layer/integrations/providers/chat/`) and the payload parsers
(`src/lib/chat/slack/`).

## The switch

`CHAT_SLACK` (`isSlackOpen`, `src/lib/chat/switch.ts`): `1` opens, `0`
closes, unset is closed in production and open elsewhere. `isSlackAvailable`
also needs the deployment's Slack app (`SLACK_APP_ID`, `SLACK_CLIENT_ID`,
`SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`). Closed, every Slack route,
receiver, callback and page answers 404 before anything is read, and the chat
jobs do nothing. Production refuses `1` without the four values, in
`src/env.ts` and at the startup of the app and the worker
(`src/lib/security/startup-chat-check.ts`). The operator's registration steps
are in `docs/deployment.md`, "Chat".

## Connecting

An Owner or Admin (`integrations.manage`, a signed-in person: never an API
key, an automation, an agent or a job) chooses "Connect Slack" in Settings →
Chat (`POST /api/t/<slug>/chat/connections/slack`). The answer is Slack's
install URL (the bot scopes, no user scope) and a sealed state cookie bound to
the person and the workspace, single use, ten minutes
(`src/lib/chat/oauth-state.ts`, its own subkey `islestone-chat-oauth-state-v1`).
Slack returns to `/api/integrations/chat/slack/callback`, a signed-in path:
the state, its single use and its person are checked, then
`requirePermission('integrations.manage')` for the state's workspace, then
`completeSlackConnect` (`src/app-layer/usecases/chat-connection.ts`) exchanges
the code at `oauth.v2.access`.

- An org-wide Enterprise Grid install is refused and uninstalled again
  (decision 701); an install of another app is refused.
- One Slack team belongs to one workspace, by the global unique key on
  `(provider, providerWorkspaceId)`: another workspace's team is 409-like
  `in_use`, naming nothing (rule 3). A reinstall into the same workspace
  connects the same row again.
- At most five Slack connections a workspace.
- The bot token and the team's name are stored encrypted under the
  workspace's key (`ChatConnection.tokenEncrypted`, `nameEncrypted`; both
  rotations re-wrap them), with the granted scopes. Token rotation is off.
  Audited `CHAT_CONNECTED` (provider, scope count).

**Stopped in Slack.** Slack's `app_uninstalled` and `tokens_revoked` events,
or any Slack call refused for its credential, queue `chat-event`, which moves
the connection to `REMOVED_AT_PROVIDER` with the token destroyed in the same
write, audited `CHAT_STOPPED`, and rings the holders of `integrations.manage`
once (`CHAT_CONNECTION_STOPPED`, in-app only).

**Disconnecting** ("Disconnect" through the undo toast,
`DELETE /chat/connections/<id>`): the connection moves to `DISCONNECTING`
(the token kept) and `chat-teardown` calls Slack's `apps.uninstall` with it
(which revokes it), then deletes the links and the row in one transaction,
audited `CHAT_DISCONNECTED` and `CHAT_TORN_DOWN` (rule 25). A credential Slack
no longer honours means the app is already gone: the teardown finishes
locally. A throttle or an outage retries, five attempts in all; a teardown
that fails five times leaves the connection in `DISCONNECTING` with no button,
and nothing queues it again (decision 782).

## Linking your Slack account

A member links their own Slack account on "Your chat accounts"
(`/t/<slug>/account/chat`, reached from Inbox → Notification preferences, its
one entry point until 5.4b gives the page a second use, decision 787;
`work_items.view`, a signed-in person past the workspace's MFA gate; a Guest
links nothing, decision 204). "Link" (`POST /chat/identities/link`) answers
Sign in with Slack's URL (OpenID Connect, scopes `openid profile`, the
connection's Slack team named) and a sealed state carrying an OpenID nonce.
Slack returns to `/api/integrations/chat/slack/identity-callback`, a signed-in
path checked as the install's, then `completeSlackLink`
(`src/app-layer/usecases/chat-identity.ts`): the code exchanged at
`openid.connect.token`, the ID token verified by the copied `verifyIdToken`
(`src/lib/chat/id-token.ts`: asymmetric algorithms only, issuer exactly
`https://slack.com`, the app as audience, the nonce, keys from
`https://slack.com/openid/connect/keys` through `safeFetch`), and its Slack
team must be a connection of this workspace. Only the Slack user id is kept.

- One member per Slack user (another member's link is `in_use`, naming
  nothing); one link per member and connection (a member already linked to
  another Slack user there unlinks first, `already_linked`).
- Nothing in Slack links an account by itself: a Slack user with no link is
  sent to this page.
- A link ends (decision 705) by "Unlink" (through the undo toast), by an
  admin's "Remove" in Settings → Chat (`integrations.manage`, asked in the
  usecase, audited `AUTHZ_DENIED` for anyone else), with the membership (the
  key cascades), with "Sign out of all sessions" (every workspace the person
  linked in, `endChatLinksOfPerson`), with an admin's "Revoke all sessions"
  (every member of the workspace, `endChatLinksInWorkspace`), and with the
  connection. It never expires. A deactivated member's acts are refused while
  they are deactivated. Audited `CHAT_ACCOUNT_LINKED` / `CHAT_ACCOUNT_UNLINKED`.

## Receiving

Four machine callers under one `MACHINE_CALLER_PREFIXES` entry, `/api/chat`
(`tests/guards/machine-caller-paths-self-authenticate.test.ts` holds each),
each gated by `acceptSlackRequest` (`src/lib/chat/http.ts`):

1. Slack closed: 404, nothing read.
2. A per-IP containment bucket (`chat-ip`, 1,200 a minute; in the handler,
   as the inbound email webhook's).
3. The body through the capped stream (256 KB; 413 past it; bytes that are
   not UTF-8 a 400), never parsed before it is verified.
4. `X-Slack-Request-Timestamp` a whole number within 300 seconds of now and
   `X-Slack-Signature` exactly `v0=` and 64 lower-case hex digits, compared in
   constant time with the HMAC-SHA256 of `v0:<timestamp>:<raw body>` under
   `SLACK_SIGNING_SECRET` (`src/lib/chat/slack/signature.ts`). Anything else
   is 401 `SIGNATURE_REFUSED`.

The workspace is resolved from the payload's Slack team id alone, under
`runWithoutRls({ reason: 'webhook-ingest' })`; an unknown or stopped team
stores nothing. Events (`/events`) are acknowledged at once: `url_verification`
answers its challenge; `link_shared`, `app_uninstalled` and `tokens_revoked`
are deduplicated on `event_id` in Redis for two hours (and by the job's id)
and queued. Interactions (`/interactions`), `/islestone` (`/commands`) and the
form's project search (`/options`) are answered inline, within Slack's three
seconds (`src/app-layer/usecases/chat-slack.ts`).

## Acts from Slack

Every act runs as the member the Slack user linked, re-read on the act
(`resolveMemberContext`'s rule: ACTIVE, the act's keys), with `ctx.chatAct`, so every
audit entry it writes carries `via: 'slack'`, `chatConnectionId` and
`chatIdentityId` (`withChatActStamp` in `src/app-layer/events/audit.ts`). A
refusal is answered in Slack with one sentence and audited `AUTHZ_DENIED`
with `via`. Chat offers only create, preview and link: no comment,
assignment, state change, review response, time entry or sign-off.

**Create from a message** (decisions 706 and 707). "Create work item" on a
message's menu: the member's link, their keys (`work_items.create` and
`projects.view`), their visible, unarchived projects and the workspace's
types, and the message's mentions as display names (`users.info`, at most
ten, within 800 ms), then `views.open` with the form (project, type, title as
the message's first line, description as the message, and a sentence that it
links back). The reads before `views.open` are four statements
(decision 783): the connection, its workspace, the stored token, the link and
the member in one read under `webhook-ingest` (`ChatRepository.slackActorOf`,
the token decrypted with the workspace's key by `tenantFieldDecrypter`), then
the form's choices in one tenant transaction (its `set_config`, the projects,
the types); `tests/integration/chat-slack.test.ts` counts them. More than 100 projects use Slack's external select, answered by
`/options`. `/islestone new <title>` opens the same form with the title.
On submit, the item is created through `createWorkItemInTx` in the project's
create queue, refused with "Islestone is busy" after a 1.5-second wait
(`inCreateQueueWithin`); field sets, visibility and every check apply, a
refusal answered beside the field in the form. The description is the
submitted text as a plain string, recording no mention (decision 129). When
the member may edit items, the message's permalink (`chat.getPermalink`) is a
URL link added in the same transaction. `WORK_ITEM_CREATED` records
`via: 'slack'` and the connection id, never the text or the channel. The form
then shows "ISL-12 created" with a link.

**`/islestone`**: `new <title>`, `link` (the account page's link), `help`;
`channel` answers that adding channels is not available yet (5.4b); anything
else answers help.

**Item previews** (decisions 708, 709 and 712). A `link_shared` event naming
work-item URLs on the deployment's host (`/t/<slug>/work-items/<KEY>`) of the
connection's own workspace, at most five, posted in a conversation (never
while typed in the composer), is queued as `chat-preview`. The job builds the
previews for the poster's linked membership: ACTIVE with `work_items.view`,
in a channel `conversations.info` confirms is the organisation's own (a shared,
pending or undescribed channel, and a direct message, get none: decision 786), each item live and visible to
them. A preview shows the key, title, status name, assignee's name, due date,
project key and a link, never a description, comment, field value or label
(`itemPreviewBlocks`). A poster with no link gets Slack's own prompt to link,
shown to them alone. Sent with `chat.unfurl` and the bot token.

## Egress

One module calls Slack, `src/app-layer/integrations/providers/chat/provider-http.ts`:
`https://slack.com/api/<method>` for a fixed list of methods, through
`safeFetch` (private addresses refused, the answer pinned, no redirect, 10
seconds, a 1 MB body). A payload's `response_url` is followed only by
`response-url.ts`, https on `hooks.slack.com` with no credentials, port, query
or fragment, through `safeFetch`. The ID token's key set is fetched by
`id-token.ts` through `safeFetch`. `tests/guards/chat-egress.test.ts` refuses
any other `fetch`, `safeFetch` or Slack SDK import under the chat modules.
Nothing from a payload reaches a log line, an audit entry, a metric or an
error message but ids, codes and statuses.

## The model

`prisma/schema/chat.prisma`, migrations `20270127120000` (the notification
type) and `20270127120100_chat`:

- `ChatConnection`: the provider (`SLACK`), the Slack team id (unique with the
  provider across workspaces), the name and the token encrypted, the granted
  scopes, the state (`CONNECTED`, `REMOVED_AT_PROVIDER`, `DISCONNECTING`) and
  its stop reason, the person who connected it, the last activity and a
  version. CHECKs: the team id's shape, the ciphertext shape, the token held
  while connected and gone once stopped, the stop reason exactly when stopped.
  Left out of the audit extension: every act from Slack touches its
  `lastReceivedAt`, and connecting, disconnecting, a stop and the teardown are
  audited by the usecases.
- `ChatIdentity`: the connection (cascading), the member (`(tenantId, userId)`
  → `TenantMembership`, cascading), the Slack user id (unique with the
  connection), one per member and connection, when linked and last used. Left
  out of the audit extension (its link and unlink are audited by the
  usecases).

`ChatRepository` is the only module with queries against them.

## Jobs

`chat-event` (an uninstall or a revoked token, as the workspace's system user;
three attempts), `chat-preview` (one `link_shared`; one attempt), and
`chat-teardown` (a disconnect; five attempts). All on demand.
