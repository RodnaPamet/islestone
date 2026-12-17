# Imports

Sub-phase 5.5a, the importer framework and CSV (`docs/porting/maps/5.5.md`, its 5.5a part and "Rules no decision names (5.5a, as built)"; ADR 0021; owner decisions 719 to 743). An Owner or Admin uploads a CSV file, maps its columns, people and values, runs a **dry run** that says exactly what the import will do, then starts the **import**, a chain of background jobs that can be stopped and resumed and writes each row once however often it runs. The same file imported again adds what is new and brings changes to what nobody has edited since; an import can be undone for 30 days. Jira Cloud (5.5b) and Linear (5.5c) are not built: `ImportSourceKind` names them and the framework's tables hold them, but no source of either kind can be made.

## The words

ADR 0006's rows (decision 741): **Import** (`WorkImport`), **Import source** (`ImportSource`, unused until 5.5b), **Dry run** ("Check the file", "What the import will do"), **Staged copy** (`ImportStagedEntity`, never shown as a noun), **Imported entity** (`ImportedEntity`), **Mapping**, **Imported change** (`ImportedChange`), **Undo import**, "Import again". Never Run, Job, Migration, Sync, Batch, Report, Preview, Snapshot, Rollback or Revert for these.

## The switch

`IMPORTS` (`src/env.ts`, `src/lib/import/switch.ts`, `isImportOpen`): `1` opens imports, `0` closes them; unset, closed in production and open elsewhere. Closed, every import route answers one 404 before its permission check, Settings → Import is a 404 and the Settings landing page does not list it, and no import job writes: a running chain stops at its next chunk, the watchdog does nothing, and once imports open again the watchdog starts the chain where it stopped. The purge still runs. `IMPORT_JIRA` and `IMPORT_LINEAR` come with 5.5b and 5.5c.

## Who

Every act is `admin.manage` (decision 724) and a person's (`mayImport` in `src/app-layer/policies/import.policies.ts`: no API key, agent, automation or job; `NOT_A_PERSON`). A Member, Viewer or Guest sees nothing of it. The import's jobs act as the person who started it, or whoever last resumed it, re-resolved for every job through `resolveMemberContext` (ADR 0003): a person removed or deactivated stops the import `FAILED` `IMPORTER_GONE`, one who no longer holds a key the writes need (`importWriteKeysHeld`: `projects.create` for a new project, `work_items.create`, `work_items.assign`, `work_items.comment`, `work_items.edit`, `admin.manage` for labels) stops it `FAILED` `IMPORTER_REFUSED`. Nothing falls back to the system user.

## The model

`prisma/schema/import.prisma`; migrations `20270122120000_notification_type_import_completed`, `20270122120100_notification_type_import_failed` (each enum value alone) and `20270122120200_imports`. Every table is a tenant table with its four policies, FORCE, its own grants and a two-tenant test (`tests/integration/import-tables-isolation.test.ts`).

- **`ImportSource`**: a connected Jira site or Linear workspace with its encrypted credential. Built for 5.5b; no route writes it in 5.5a. A member's removal clears the credential of every source they connected, in `removeTenantMember`'s transaction (`ImportSourceRepository.removeConnectedBy`; rule 10). No DELETE for `app_user`.
- **`WorkImport`**: one import. `status` is `WorkImportStatus` (`MAPPING`, `CHECKING`, `CHECKED`, `IMPORTING`, `STOPPED`, `FAILED`, `COMPLETED`, `UNDOING`, `UNDONE`, `CANCELLED`); `scopeEncrypted` (the file's name, hash, shape, first rows and each column's values) and `mappingEncrypted` are in the encryption manifest; `dryRunCountsJson` and `outcomeCountsJson` hold counts only; `cursorJson` the next ordinal; `version` every act's `If-Match`. A partial unique index allows one import of a workspace in `CHECKING`, `IMPORTING` or `UNDOING` (409 `IMPORT_IN_PROGRESS`); the worker runs at most three importing at once in the deployment (decision 740), a fourth chunk waiting 30 seconds. No DELETE for `app_user`.
- **`ImportStagedEntity`**: the staged copy, one row per CSV row (`entityKind` `WORK_ITEM`), its cells encrypted (`payloadEncrypted`), its content hash, its plan and, once written, its outcome. Deleted by the purge.
- **`ImportedEntity`**: what each source thing became, unique by workspace, source kind, source workspace (the file's SHA-256 for CSV), kind and source id: the database's guarantee that a row is written once. It keeps the version the import last wrote (the "unchanged since" test of "Import again") and outlives an undo, so a later import restores rather than creates. No DELETE for `app_user`.
- **`ImportedChange`**: a source's recorded change of an item, shown in its Activity; written and read, never changed: `app_user` holds SELECT, INSERT and UPDATE of `changeEncrypted` alone, and the trigger `imported_change_write_once` refuses every update but the key rotations' re-wrap (one ciphertext for another, every other column unchanged) and every delete but a cascade. CSV has none to give; the table and the Activity's section are built for Jira and Linear.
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

## Settings → Import

`/t/<slug>/settings/import` (`ImportSettings`) lists the workspace's imports with their status and counts, and offers "CSV import" when the server says the caller may start one (`settingsPageAccess().imports.start`). An import's page (`/settings/import/<id>`, `ImportView`) shows the file, the mapping, the people, "What the import will do", the progress line (read every five seconds while it works), the outcome, "Download refused rows", "Import again" and "Undo import" (`TypedConfirmModal`). Every button follows the import's `viewer`, computed on the server from its status and the caller; every act sends the import's version as `If-Match`. Data in `src/components/settings/import/use-imports.ts`. Copy is `settings.import.*` and `workItems.imported.*`.

An item's Activity lists its imported changes and the source key it came with (`GET /work-items/:id/imported-changes`, `work_items.view`, the item's visibility, 100 a page), in a section (`detail/imported-changes.tsx`) loaded on demand through `lazy-page-panels.tsx`, so no work-item route's first load carries it; an item no import made shows nothing.

## Audit

`WORK_IMPORT_CREATED`, `_MAPPING_SET`, `_PEOPLE_SET`, `_DRY_RUN_STARTED`, `_DRY_RUN_COMPLETED`, `_STARTED`, `_STOPPED`, `_RESUMED`, `_COMPLETED`, `_FAILED`, `_CANCELLED`, `_UNDO_STARTED`, `_UNDONE` and `IMPORT_EXPORTED` (the refused rows' download), with counts, codes and ids, never a cell. Every item, comment and project the import writes is audited as its usecase audits it.

## Tests

`tests/unit/import/` (the reader, the mapping and the planner, with fuzz properties in `fuzz/`, run nightly at 20,000 cases beside intake's), `tests/integration/import-csv.test.ts` (2,000 rows: the dry run's counts equal the outcome's and the workspace's rows; one import at a time; stop and resume; a chunk run twice; arrivals in the analytics; import again unchanged and changed; undo and restore; an existing project renumbering; people; the importer gone; the audit chain), `tests/integration/import-tables-isolation.test.ts`, the permission matrix's import rows, and `tests/rendered/import-settings.test.tsx`.
