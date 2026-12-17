# Imports

Sub-phases 5.5a, the importer framework and CSV, and 5.5b, Jira Cloud (`docs/porting/maps/5.5.md`, its 5.5a and 5.5b parts and "Rules no decision names (5.5a, as built)" and "(5.5b, as built)"; ADR 0021; owner decisions 719 to 743 and 761 to 776). An Owner or Admin uploads a CSV file, maps its columns, people and values, runs a **dry run** that says exactly what the import will do, then starts the **import**, a chain of background jobs that can be stopped and resumed and writes each row once however often it runs. The same file imported again adds what is new and brings changes to what nobody has edited since; an import can be undone for 30 days. From 5.5b the same chain reads a connected Jira Cloud site instead of a file (see "Jira Cloud (5.5b)"). Linear (5.5c) is not built: `ImportSourceKind` names it, but no Linear source can be made.

## The words

ADR 0006's rows (decision 741): **Import** (`WorkImport`), **Import source** (`ImportSource`, a connected Jira site since 5.5b), **Dry run** ("Check the file", "What the import will do"), **Staged copy** (`ImportStagedEntity`, never shown as a noun), **Imported entity** (`ImportedEntity`), **Mapping**, **Imported change** (`ImportedChange`), **Undo import**, "Import again". Never Run, Job, Migration, Sync, Batch, Report, Preview, Snapshot, Rollback or Revert for these.

## The switch

`IMPORTS` (`src/env.ts`, `src/lib/import/switch.ts`, `isImportOpen`): `1` opens imports, `0` closes them; unset, closed in production and open elsewhere. Closed, every import route answers one 404 before its permission check, Settings → Import is a 404 and the Settings landing page does not list it, and no import job writes: a running chain stops at its next chunk, the watchdog does nothing, and once imports open again the watchdog starts the chain where it stopped. The purge still runs. `IMPORT_JIRA` (5.5b) opens Jira Cloud imports the same way, and is always closed while `IMPORTS` is (`isJiraImportOpen`); production refuses `IMPORT_JIRA=1` without a file store (`STORAGE_PROVIDER`), in `src/env.ts` and at startup (`src/lib/security/startup-import-check.ts`), because a Jira import brings its attachments into it. Closed, every `import-sources` route is a 404 before its permission check (`whenImportSourcesOpen`), creating a Jira import is refused, and the Jira chain writes nothing. `IMPORT_LINEAR` comes with 5.5c.

## Who

Every act is `admin.manage` (decision 724) and a person's (`mayImport` in `src/app-layer/policies/import.policies.ts`: no API key, agent, automation or job; `NOT_A_PERSON`). A Member, Viewer or Guest sees nothing of it. The import's jobs act as the person who started it, or whoever last resumed it, re-resolved for every job through `resolveMemberContext` (ADR 0003): a person removed or deactivated stops the import `FAILED` `IMPORTER_GONE`, one who no longer holds a key the writes need (`importWriteKeysHeld`: `projects.create` for a new project, `work_items.create`, `work_items.assign`, `work_items.comment`, `work_items.edit`, `admin.manage` for labels, and for a Jira import `cycles.manage` and `projects.edit` for its cycles and milestones) stops it `FAILED` `IMPORTER_REFUSED`. Nothing falls back to the system user.

## The model

`prisma/schema/import.prisma`; migrations `20270126120000_notification_type_import_completed`, `20270126120100_notification_type_import_failed` (each enum value alone) and `20270126120200_imports`. Every table is a tenant table with its four policies, FORCE, its own grants and a two-tenant test (`tests/integration/import-tables-isolation.test.ts`).

- **`ImportSource`**: a connected Jira site (5.5b; a Linear workspace from 5.5c) with its encrypted credential (`credentialEncrypted`), its last four characters (`credentialHint`), when it was last used and, since migration `20270130110000_import_source_refused`, when the source last refused it (`refusedAt`). Written only by `src/app-layer/usecases/import/import-source.ts` (see "Connected sources"). A member's removal clears the credential of every source they connected, in `removeTenantMember`'s transaction (`ImportSourceRepository.removeConnectedBy`; rule 10). No DELETE for `app_user`.
- **`WorkImport`**: one import. `status` is `WorkImportStatus` (`MAPPING`, `CHECKING`, `CHECKED`, `IMPORTING`, `STOPPED`, `FAILED`, `COMPLETED`, `UNDOING`, `UNDONE`, `CANCELLED`); `scopeEncrypted` (the file's name, hash, shape, first rows and each column's values) and `mappingEncrypted` are in the encryption manifest; `dryRunCountsJson` and `outcomeCountsJson` hold counts only; `cursorJson` the next ordinal; `version` every act's `If-Match`. A partial unique index allows one import of a workspace in `CHECKING`, `IMPORTING` or `UNDOING` (409 `IMPORT_IN_PROGRESS`); the worker runs at most three importing at once in the deployment (decision 740), a fourth chunk waiting 30 seconds. No DELETE for `app_user`.
- **`ImportStagedEntity`**: the staged copy, one row per CSV row (`entityKind` `WORK_ITEM`), its cells encrypted (`payloadEncrypted`), its content hash, its plan and, once written, its outcome. Deleted by the purge.
- **`ImportedEntity`**: what each source thing became, unique by workspace, source kind, source workspace (the file's SHA-256 for CSV), kind and source id: the database's guarantee that a row is written once. It keeps the version the import last wrote (the "unchanged since" test of "Import again") and outlives an undo, so a later import restores rather than creates. No DELETE for `app_user`.
- **`ImportedChange`**: a source's recorded change of an item, shown in its Activity; written and read, never changed: `app_user` holds SELECT, INSERT and UPDATE of `changeEncrypted` alone, and the trigger `imported_change_write_once` refuses every update but the key rotations' re-wrap (one ciphertext for another, every other column unchanged) and every delete but a cascade. CSV has none to give; a Jira import records each issue's changelog entries (see "What a Jira issue becomes").
- **`ImportPersonMatch`**: each person the file names and what they become: `EMAIL` (an exact address match, a suggestion), `CHOSEN` or `NOBODY`; the name as written encrypted, the address only as its lookup hash.
- **`WorkItemTransition.importId`**: written by the trigger alone, from `app.import_id` (see "Arrivals").
- `NotificationType` `IMPORT_COMPLETED` and `IMPORT_FAILED`: bell only (`IN_APP_ONLY_TYPES` and the CHECK).

`ImportStagedEntity` and `ImportedEntity` are in the audit extension's `EXCLUDED_MODELS` (decision 742): they are bookkeeping written by the hundred thousand; every act and every Islestone row the import writes is still audited.

## The file

A CSV file is sent as the body of `POST /api/t/:slug/imports/csv?name=` (no form, no tus: the body is streamed to the staging volume, `FILE_UPLOAD_STAGING_PATH`, under a name the server picks, never stored in the file store, scanned or served; rule 22 as built). The reader is `src/lib/import/csv-file.ts`, copied from inflect-compliance's CRM import file reader and edited (`PROVENANCE.md`):

- **Encoding**: a byte-order mark (UTF-8, UTF-16 LE or BE), else strict UTF-8, else windows-1251 when most high bytes sit in runs (a Bulgarian file) and windows-1252 when they sit alone; a guess is shown on the import's page.
- **Delimiter**: comma, semicolon or tab, whichever splits the first lines most consistently.
- **Quotes**: RFC 4180; an unterminated quote refuses the file.
- **Limits** (decision 739): 100 MB, 100,000 rows, 1,000 columns, 100,000 characters a cell; a row wider than its header or a cell over the limit is refused on its own.
- The file is read in chunks (`EncodingSniffer`, `CsvRowReader`), never held twice; property tests hold both equal to the whole-file functions (`tests/unit/import/fuzz/csv-file.test.ts`).

The upload answers a new import in `MAPPING` with the header, the first rows and each column's distinct values (up to 50), and suggested columns from Jira's and Linear's export headers in English and Bulgarian (`suggestColumns`).

## Mapping

`PUT /imports/:id/mapping` (`If-Match`), parsed by the one schema `CsvMappingSchema` (`src/lib/import/csv-mapping.ts`, client-safe):

- **Where**: a new project (a team, a name and a key prefix; `KEY_PREFIX_TAKEN` when any project of the workspace has ever held it) or an existing, unarchived project the person may see.
- **Columns**: each to a field (source id, source key, title, description, type, status, priority, assignee, labels, parent, start date, due date, estimate, created, completed), a custom field of an existing project, a Comment column (repeatable; Jira's `date;author;text` form read), or nothing. A title is required.
- **Values**: each status value to a state of the target team (unmapped: the team's default state), each type value to a work item type (unmapped: the mapping's default type), each priority value to Islestone's five (unmapped: a known word, else None).
- **Defaults** for open items a type requires a field of (decision 738): a due date, a start date, an assignee, a priority, a description.

A saved mapping moves a checked import back to `MAPPING`: the dry run must be run again.

## People

The dry run lists every person the file names (assignees, comment authors, person fields): `GET /imports/:id/people`. An address matches an ACTIVE, non-guest member only exactly (`hashForLookup` against `User.emailHash`), never one holding a look-alike character (`hasAsciiLookalike`, decision 252), never by name; a match is a suggestion. The person decides each (`PUT /imports/:id/people`: a member or Nobody); the import does not start while any is undecided (409 `PEOPLE_UNDECIDED`), and a decision moves the import back to `MAPPING` so the next dry run plans with it. Nobody is invited or created (decision 728). A member chosen who has left by the time their row is written is written as nobody and counted (`peopleGone`; rule 12).

## The dry run

`POST /imports/:id/dry-run` queues `import-dry-run`: the file is read once into the staged copy (in batches of 500, encrypted) and deleted from the staging volume, and every row is planned against the mapping, the target team's states, the types, the field sets, the people and what this file already wrote (`ImportedEntity`):

- **Created**, **Updated**, **Restored**, **Unchanged** or **Kept edited** (see "Import again"), or **Refused** with a code (`CSV_ROW_REFUSALS`: `TITLE_MISSING`, `TITLE_TOO_LONG`, `DATE_INVALID`, `ESTIMATE_INVALID`, `START_AFTER_DUE`, `VALUE_INVALID`, `FIELD_SET_UNMET`, `DUPLICATE_ROW`, `IMPORT_CSV_ROW_TOO_WIDE`, `IMPORT_CSV_CELL_TOO_LONG`), each counted by kind (items and comments).
- **Parents**: a parent cell names another row by its id or key; a parent not found, refused, closing a loop or nesting past five levels is noted (`PARENT_NOT_FOUND`, `PARENT_REFUSED`, `PARENT_CYCLE`, `PARENT_TOO_DEEP`) and the row is written without it.
- **Keys**: in a new project whose prefix is the file's, the items whose source number can be kept and those that take a new one.
- **Blocking**: open items still missing a required field after the defaults (decision 738).
- More than 100,000 items fails the dry run `IMPORT_SCOPE_TOO_LARGE`, and the import refuses to start with 422 (decision 740); the upload already refuses a file of more rows.

It writes nothing of the workspace but the staged rows, the counts and the people (rule 2). "What the import will do" shows the counts, the refusals and notes by code, and the keys; the refused rows can be downloaded as CSV with formulas neutralised (`GET /imports/:id/refused.csv`, 3.4d's writer), and `GET /imports/:id/entities?outcome=` lists the staged rows a page at a time.

## The import

`POST /imports/:id/import` (`CHECKED`, no person undecided, nothing blocking) queues `import-write`. Each job is one chunk: the project first (a new project through `createImportedProjectInTx`), then at most 100 items or 30 seconds, in one transaction inside the project's write queue, the graph lock first (rule 6), `app.import_id` set, then the items in the dry run's order (parents first, then by source key number, then the file's order), each through `createWorkItemInTx` with its import option (decision 735):

- every rule of a create: the field set, the key, the sort key (planned: the items phase records the project's last live key, `sortBase` in the cursor, and the row at ordinal `o` of `n` staged rows takes `keyAt(sortBase, null, n, o)`, so keys stay short at 100,000 rows; used only while it sorts after the project's last live key, else the item is appended), the audit entry (`WORK_ITEM_CREATED` with `via: 'import'` and the import's id), the search vector;
- the source's number when it is kept (above the sequence: the sequence rises to it; at or below: the next number), its created time, and its started and completed times when it is created into a started or closed state;
- no automation event, assignment email or bell (decision 734);
- its comments through `addCommentInTx`, the comment path's in-transaction core split out of `addComment`, as the matched member or the workspace's system user, each led by "Imported from CSV · author · date" (decision 729), recording no mention (decision 129);
- text through `itemTextFromInput` with `NO_MENTIONS` (rule 14), cut to 30,000 characters and 2,000 lines;
- its `ImportedEntity` and its staged row's outcome in the same transaction (rule 5).

A row the dry run did not refuse but the create refuses (a field set changed since, a person gone with a required assignee) stops the import `FAILED` `WRITE_REFUSED` with its row, never a silent skip. The chunk then moves the cursor and queues the next chunk (`importJobId`, one job id per chunk, so a chunk never runs twice). The last one writes the outcome counts, which equal the dry run's (rule 3; `tests/integration/import-csv.test.ts`), moves the import to `COMPLETED` and rings `IMPORT_COMPLETED` to the person who started it and whoever resumed it last.

## Stop, resume, cancel, the watchdog

- **Stop** (`IMPORTING`): the next chunk does not start; `STOPPED`.
- **Resume** (`STOPPED` or `FAILED` once imported from): continues at the cursor as the person resuming, who becomes the import's actor (audited); a failed undo resumes as an undo. A chunk interrupted inside its transaction left nothing; the next one starts at the same row.
- **Cancel** (before importing): the staged copy and the file go at once; `CANCELLED`.
- **The watchdog** (`import-watchdog`, at minutes 9, 24, 39 and 54): an import in `CHECKING`, `IMPORTING` or `UNDOING` whose job is gone and that has not moved for 30 minutes gets its job again.

## Import again

"Import again" on a completed or undone import takes a new file (the same file, or a later export of it) as a new import that names the earlier one (`previousImportId`), keeping its source identity and, when the columns are the same, its mapping. Its dry run plans each row against `ImportedEntity` (decision 732):

- a row new to this source is **Created**;
- a row whose item is unchanged in Islestone since it was last written (its version) and whose fields changed in the file is **Updated** (title, description, priority, start and due dates; the fields the hash compares, `plannedItemHash`);
- a row whose item is unchanged and whose fields are the same is **Unchanged**;
- a row whose item someone edited since is **Kept edited**, listed and never overwritten;
- a row whose item an undo deleted is **Restored**.

## Undo import

"Undo import" (`POST /imports/:id/undo`, within 30 days of completion, the body naming the project's key prefix: a typed confirmation, CLAUDE.md's rule for a top-level removal) queues `import-undo`, which acts as the person who asked, re-resolved, still holding `admin.manage` and `work_items.delete` (decision 733): the items the import created and nobody has changed since are soft-deleted as one group (`softDeleteImportedItemsInTx`, under one `deletionId`), and the changed ones kept and counted; a project the import created and that holds nothing else afterwards is deleted with them (`setImportedProjectDeletedInTx`). A later import of the same file restores the group (`restoreImportedItemsInTx`). A kept prefix stays spent; labels the import created stay.

## Arrivals

The transition trigger copies the transaction's `app.import_id` onto an item's insert row as `WorkItemTransition.importId` (decision 730, rule 7); nothing else writes the column, and the import never writes the record. The analytics read such a row as the item's **arrival**: not a creation, not a completion, not an entry into Started. The partial indexes `WorkItemTransition_completions` and `_creations` add `"importId" IS NULL`; every reader in `WorkItemTransitionRepository` and the pure rules in `src/app-layer/domain/analytics/` treat it so. An imported item has no lead time (its creation is the source's) and its cycle time and age count only from a start made in Islestone (`docs/analytics.md`, "Arrivals").

## The staged copy's purge

`import-staged-purge` (03:37 UTC) deletes the staged rows of imports completed, undone or cancelled more than 30 days ago, stamps `stagedPurgedAt`, and cancels an import never started (`MAPPING`, `CHECKED` or `FAILED` before importing) that has been left 30 days, deleting its file.

## Jira Cloud (5.5b)

An Owner or Admin connects a Jira Cloud site once, then makes an import of one of its projects. Everything after the read is the framework above: the same mapping page (with Jira's own mapping), the same people, dry run, chunks, stop and resume, "Import again" and "Undo import". Decisions 720 to 723 (the source and its credential), 726 (D8, the mapping), 728 to 731, 735, 736, 737 (D19, the text) and 742 (D24, the sub-processor row).

### Connected sources

- **Connect** (`POST /api/t/:slug/import-sources`, `admin.manage`, a person; `ConnectJiraSourceSchema`: `kind: 'JIRA'`, the site, an Atlassian account's email, an API token and an optional label). The site is normalised and checked against `JIRA_SITE_PATTERN` (`src/lib/import/jira-site.ts`, `^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$`; 400 `SITE_INVALID`) before any request. Islestone reads the site's cloud id (`/_edge/tenant_info`), then checks the token with `GET /rest/api/3/myself` on the site; a scoped token, which the site refuses, is tried once more on Atlassian's gateway (`https://api.atlassian.com/ex/jira/<cloudId>`), and the route that answered is stored with the credential. A refused token is 400 `SOURCE_REFUSED`; nothing is stored. The credential (email, token, route) is stored encrypted under the workspace's key (`ImportSource.credentialEncrypted`, the manifest), with its last four characters as the hint. Connecting a site the workspace already holds replaces its token and clears its refusal. Audited `IMPORT_SOURCE_CONNECTED` with the kind and the site, never the email or the token.
- **List** (`GET /import-sources`, `admin.manage`): the live sources, newest first (at most 50), with the hint, who connected it, when it was last used and whether Jira last refused it.
- **Remove** (`DELETE /import-sources/:sourceId`, `admin.manage`; in the browser through the undo toast): the credential is destroyed at once and the row kept for the imports that name it; an import of a removed source stops `FAILED` `SOURCE_REMOVED` at its next read. Nothing is revoked at Atlassian: an API token is its person's to revoke there, and Settings says so. Audited `IMPORT_SOURCE_REMOVED`.
- **The connecting person's removal** from the workspace clears the credential of every source they connected, in `removeTenantMember`'s transaction (5.5a).
- **Expiry** (decision 722): `import-source-expiry` (03:40 UTC daily) removes, as the workspace's system user, every live source unused for 30 days (its last use, else its connection) once no import of it is checking, importing or undoing, each checked again under its own row lock; audited `IMPORT_SOURCE_REMOVED` with the reason. It does nothing while `IMPORTS` is closed.
- **A refusal is remembered.** Any read Jira refuses (401, 403, `X-Seraph-LoginReason: AUTHENTICATED_FAILED`) marks the source refused (`refusedAt`) and Settings asks for the token again; an import reading it stops `FAILED` `SOURCE_REFUSED`, never retried.

### Egress

`src/app-layer/integrations/providers/import/provider-http.ts` is the one module of the import that makes a request (calendar sync's provider module, 3.3b, is the pattern). Every request goes through `safeFetch` (no private, loopback or metadata address, the DNS answer pinned, no redirect followed) after an origin check, `importOriginOf`:

- a Jira site `https://<name>.atlassian.net` matching `JIRA_SITE_PATTERN`, the only host a person names;
- `https://api.atlassian.com`, under `/ex/jira/<cloudId>/` only (a scoped token);
- Atlassian's media origin, `https://api.media.atlassian.com`, reached only as the one redirect an attachment's content (`GET /rest/api/3/attachment/content/{id}`) answers with (`downloadFromSource`), and sent no credential. A JSON request never goes there, a second redirect is refused, and so is a redirect anywhere else (`SOURCE_EGRESS_REFUSED`).

A JSON answer is read through a capped stream (16 MB a page) and parsed with strict Zod schemas of the fields the import reads; an attachment is streamed to the staging volume and refused past the workspace's per-file limit. A request has 30 seconds. Failures are classified once: refused (`IntegrationAuthError`), limited (`IntegrationRateLimitedError` with its `Retry-After`), another status (`ImportSourceHttpError`: 404 `SOURCE_NOT_FOUND`, 5xx `SOURCE_UNREACHABLE`, the rest `SOURCE_UNREADABLE`), unreachable, or refused by the origin check. A log line carries the source kind, the status and a code, never a token, a URL's path, a title or a body. Links in descriptions are links: nothing else is ever fetched. `tests/guards/import-egress.test.ts` holds this module as the only importer module that fetches, with exactly one `safeFetch` call in a private `send`, the origin checked before each send and the second send only for the media hop; `tests/guards/ssrf-egress-coverage.test.ts` lists it as a sink.

### Making a Jira import

`GET /import-sources/:sourceId/catalogue` lists the site's projects the account can browse (at most 500). `POST /imports { sourceId, projectKey, jql?, previousImportId? }` (`CreateJiraImportSchema`, `admin.manage`, a person) reads the chosen project's catalogue once, bounded (`JIRA_LIMITS`: its statuses with their category, issue types, priorities, link types, the ids of the three fields the plan reads, the sprint and story points by their field type, else their name, and the start date by its name, and its versions), and makes an import in `MAPPING` whose encrypted scope holds the site, the cloud id, the catalogue and the JQL filter. A JQL filter (at most 2,000 characters on one line) is run as given, never rewritten: an issue it finds in another project is refused `OUTSIDE_PROJECT`. Without one the import reads `project = "<KEY>" ORDER BY key ASC`.

### The Jira mapping (D8)

`JiraMappingSchema` (`src/lib/import/jira-mapping.ts`, client-safe), saved through the same `PUT /imports/:id/mapping`: where (a new or an existing project, as for CSV), each Jira status (by id) to a state of the target team (unmapped: the team's default state), each issue type to a work item type (unmapped: the default type), each priority to Islestone's five (unmapped: a known word, else None), each link type to Blocks, Relates or nothing (unmapped: nothing), and the defaults of decision 738. "Fill in suggestions" applies the suggestions (a status of the same name, else the first state of its category, Jira's "new" Unstarted and "done" Done, never Cancelled; a type of the same name; Jira's default priority words; Blocks to Blocks and every other link type to Relates, Duplicate included); nothing is applied until the person saves.

### The dry run of a Jira import

The dry run (`import-dry-run`) first reads Jira into the staged copy, a page of at most 100 issues at a time (`GET /rest/api/3/search/jql` with `nextPageToken`), each page's changelogs in one bulk read (`changelog/bulkfetch`) and the comments the search did not carry (`GET /rest/api/3/issue/{id}/comment`, at most 1,000 an issue, the rest counted), each page committed with its progress in the scope. A stop, a restart or a limit resumes from the next page; a 429 ends the job and queues it again after `Retry-After` (5 seconds to an hour), the import's page saying it is waiting, and the worker never sleeps. More than 100,000 issues fails it `IMPORT_SCOPE_TOO_LARGE`. "Read Jira again" (`POST /imports/:id/dry-run { fresh: true }`) drops the staged issues and reads the source anew; a dry run run again after a mapping or people change otherwise plans from the staged copy without reading Jira.

It then plans each issue as the CSV dry run plans a row (`planJiraIssue`, `src/app-layer/usecases/import/jira-plan.ts`, pure), the parents first, and stages each issue's links (`RELATION`) and attachments (`ATTACHMENT`) after the items with their planned outcome, so every count of the import equals the dry run's (rule 3). The people are each issue's assignee and its comments' authors, matched by the account's address only when Jira shows it.

### What a Jira issue becomes

- **The item**: its summary (sanitised), its description through the ADF converter (below), its type, status and priority by the mapping, its assignee, its start and due dates, its created time, and its started and completed times as for CSV. Its identity is `id:<issue id>`, also named by its key, so a new project whose prefix is the Jira project's keeps the issue numbers it can. A parent is named by id (sub-tasks and, since Jira's hierarchy change, epics' children); one that cannot be honoured is dropped with its note (decision 764).
- **The estimate**: story points on a team that estimates in points, whole points from 0 to 100 only; the original estimate in minutes on an hours team, at most 60,000; anything else is left out.
- **Labels**: the issue's labels and components, its sprints that do not become cycles ("Sprint: <name>") and its versions after the first ("Version: <name>"), each made in the target team when missing (decision 768).
- **Cycles**: a sprint becomes a cycle of the target team when it has both dates, ends today or later, is at most `CYCLE_MAX_DAYS` long and overlaps no cycle of the team or sprint chosen before it, earliest start first (`chooseSprintCycles`); an item's latest such sprint is its cycle. The cycles are made in the project phase (`createImportedCycleInTx`) and counted (`CYCLE`).
- **Milestones**: an issue's first version (by release date, then name) is its milestone, made in the project (or the existing milestone of that name) with the version's release date (`createImportedMilestoneInTx`), counted `MILESTONE`.
- **Comments**: each through `addCommentInTx` with its text from ADF, led by "Imported from Jira · <author> · <date>" (decision 774), as the matched member or the system user.
- **Imported changes**: each changelog entry of an item the import created becomes an `ImportedChange` (its field, from and to, who and when, encrypted), shown in the item's Activity.
- **Relations** (decision 726): after the items, a chunk at a time under the graph lock (`addImportedRelationInTx`): a link mapped Blocks or Relates whose both ends the import wrote is made once, by its link id; a link to an issue outside the import is refused `LINK_OUTSIDE_IMPORT`, one whose end was refused `LINK_END_NOT_IMPORTED`, a Blocks link closing a loop `WOULD_CYCLE`; a link mapped to nothing is counted, not imported.
- **Attachments**: after the relations, at most 10 a chunk, each streamed from Jira before the chunk's transaction and bound to its item through 4.4's path (`tryReserveUploadInTx`, then `bindUploadInTx`), checked like any upload (`file-check` after the commit). The dry run refuses one with file attachments off (`ATTACHMENTS_OFF`), an empty file, one past the per-file limit (`FILE_TOO_LARGE`), past the item's 200 (`ATTACHMENTS_FULL`) or past the workspace's room (`FILE_LIMIT_REACHED`), and one whose item was not imported (`ITEM_NOT_IMPORTED`).
- **Counted, not imported**: worklogs, votes and comments past the bound, listed on the import's page with the links of types not imported. Watchers and the custom fields the plan does not read are not imported.

### Jira text (D19)

`adfToItemText` (`src/lib/import/adf.ts`, pure, client-safe, written fresh) turns Atlassian Document Format into item text node by node: paragraphs, headings (above level 3 as 3), quotes, bullet and ordered lists, code blocks, rules, hard breaks and the bold, italic, strike, code and link marks (a link only on an absolute `http`, `https` or `mailto` address `isAllowedPageUri` admits: a path in Jira's text is relative to the Jira site, so it stays text rather than a link into Islestone) are kept; panels, expands, layouts and decision and task lists become their content; a table becomes one paragraph a row; media "[image: <name>]" or "[file]"; a mention the person's name as text (rule 13: imported text records no mention); emoji, dates, statuses and cards their text. It never throws, stays under item text's caps by a budget (8,000 nodes, 80,000 characters of JSON, five list levels, 30,000 characters of text and 2,000 lines) and counts what it cut; its output still passes through `itemTextFromInput`, whose sanitiser is the last word (`tests/unit/import/fuzz/adf.test.ts`).

### Refusals and failures

An import that cannot read Jira stops `FAILED` with a code: `SOURCE_REFUSED` (the source marked), `SOURCE_REMOVED`, `SOURCE_UNREACHABLE`, `SOURCE_NOT_FOUND`, `SOURCE_UNREADABLE`, `SOURCE_EGRESS_REFUSED`, `IMPORT_SCOPE_TOO_LARGE`. A limited read waits, as above. An attachment refused when it is fetched, not foreseen by the dry run, stops the import as a write would (decision 767). Resume continues where it stopped.

## Settings → Import

`/t/<slug>/settings/import` (`ImportSettings`) lists the workspace's imports with their status and counts, and offers "CSV import" when the server says the caller may start one (`settingsPageAccess().imports.start`). An import's page (`/settings/import/<id>`, `ImportView`) shows the file, the mapping, the people, "What the import will do", the progress line (read every five seconds while it works), the outcome, "Download refused rows", "Import again" and "Undo import" (`TypedConfirmModal`). Every button follows the import's `viewer`, computed on the server from its status and the caller; every act sends the import's version as `If-Match`. Data in `src/components/settings/import/use-imports.ts`. Copy is `settings.import.*` and `workItems.imported.*`.

While `IMPORT_JIRA` is open (`settingsPageAccess().imports.jira`, asked on the server) the page also lists the connected Jira sites (`JiraSources.tsx`: "Connect Jira", "Import from Jira" with the project and an optional JQL filter, "Connect again" on a refused source, and removal through the undo toast; the page says that removing a token here does not revoke it in Atlassian). A Jira import's page names the site, the project and the filter, shows the mapping editor (`JiraMappingEditor.tsx`: statuses, types, priorities, link types and the defaults, with "Fill in suggestions"), the reading progress while the dry run reads Jira or waits on its limit, the cycles, milestones, relations and attachments it will make, what is counted but not imported, "Read Jira again" and "Import again" from the same source and project. The target picker is shared by both kinds (`TargetPicker.tsx`). `JiraSources` and `JiraMappingEditor` are brought in through `React.lazy` (a placeholder while they load, a sentence behind an error boundary if they cannot), so neither page's first load carries them where Jira is closed or the import is a CSV one.

The command palette finds an imported item by its source key (decision 840): pasting `ABC-12` from Jira finds the item it became when the workspace's own keys and aliases name nothing ("The command palette" in `docs/search.md`). An item's Activity lists its imported changes and the source key it came with (`GET /work-items/:id/imported-changes`, `work_items.view`, the item's visibility, 100 a page), in a section (`detail/imported-changes.tsx`) loaded on demand through `lazy-page-panels.tsx`, so no work-item route's first load carries it; an item no import made shows nothing.

## Audit

`WORK_IMPORT_CREATED`, `_MAPPING_SET`, `_PEOPLE_SET`, `_DRY_RUN_STARTED`, `_DRY_RUN_COMPLETED`, `_STARTED`, `_STOPPED`, `_RESUMED`, `_COMPLETED`, `_FAILED`, `_CANCELLED`, `_UNDO_STARTED`, `_UNDONE` and `IMPORT_EXPORTED` (the refused rows' download), with counts, codes and ids, never a cell; since 5.5b `IMPORT_SOURCE_CONNECTED` and `IMPORT_SOURCE_REMOVED` (the kind, the site and, for a removal, whether a person or the expiry removed it), never the email or the token. Every item, comment and project the import writes is audited as its usecase audits it.

## Tests

`tests/unit/import/` (the reader, the mapping and the planner, with fuzz properties in `fuzz/`, run nightly at 20,000 cases beside intake's), `tests/integration/import-csv.test.ts` (2,000 rows: the dry run's counts equal the outcome's and the workspace's rows; one import at a time; stop and resume; a chunk run twice; arrivals in the analytics; import again unchanged and changed; undo and restore; an existing project renumbering; people; the importer gone; the audit chain), `tests/integration/import-tables-isolation.test.ts`, the permission matrix's import rows, and `tests/rendered/import-settings.test.tsx`.

Jira (5.5b) is tested only against the fake Jira site, never a real host (the network of a test run cannot reach Atlassian): `tests/helpers/fake-import-provider.ts` (`FakeJiraSite`) stands in for `safeFetch` and answers the endpoints the reader calls, the media redirect included, with refusals, throttles and failures on demand, over the deterministic fixture `tests/fixtures/import/jira-site.ts` (`buildJiraSite`, `expectedJira`: epics, sub-tasks, statuses, people with and without addresses, comments past a page, changelogs, Blocks, Relates and Duplicate links with a loop and a link out of the project, sprints, versions and attachments; 2,000 issues, `JIRA_FIXTURE_ISSUES` from 200 to 50,000). `tests/integration/import-jira.test.ts` connects (refusals, a classic and a scoped token), reads the catalogue, runs the dry run through a throttle and imports with a stop and a resume, checks the counts against the fixture's and the workspace's rows, the media hop sent no credential and only allowed hosts were asked, the attachments checked clean, import again unchanged, the refusals (`SOURCE_REFUSED`, `SOURCE_UNREADABLE`, `OUTSIDE_PROJECT`, a redirect elsewhere, a removed source), the expiry and the audit chain. `tests/unit/import/provider-http.test.ts` drives the real `safeFetch` with a stubbed resolver (origins, a private or rebinding answer, the classification, redirects, the caps); `adf.test.ts`, `fuzz/adf.test.ts` and `jira-plan.test.ts` hold the converter and the plan; `tests/guards/import-egress.test.ts` holds the egress. The nightly `import-jira-50k` job in `perf.yml` runs the same test at 50,000 issues (`JIRA_FIXTURE_ISSUES=50000`, decision 840): `JIRA_FIXTURE_ISSUES=50000 npm run test:integration -- tests/integration/import-jira.test.ts`.

The import's performance (decision 776; `docs/performance.md`, "Imports (5.5a)"): the scale seed's imports, eight plan checks in `PLAN_CHECKED_QUERIES`, the statements of the import's reads (`tests/perf/statements.test.ts`) and of the dry run's start, its planning and one chunk (`tests/perf/imports.test.ts`), and `import-10k`, the sibling workspace importing a 10,000-row file, its rows and items a second reported; the suite runs only in the nightly, after the latency harness, behind `PERF_IMPORTS=1` (decision 806). Two indexes on text columns only fixed the two reads finding F4 named (decision 803), the measured statement counts are the budgets (decision 804), and an import's page and its records have no latency scenario (decision 805). Its floor is set once the nightly run has measured it.
