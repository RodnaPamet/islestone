# Checklists

Sub-phase 4.5 (`docs/porting/maps/4.5.md`; owner decisions 466 to 480, 526 to 529, 538 to 545, 550 and 551; ADR 0018). This page describes what is built: **4.5a, checklists and their versions**, **4.5b, records** (check results, evidence, failure items, sign-offs, the move onto a newer version, completion and cancel), and **4.5c, a completed checklist record's PDF and its sending** (decisions 474 and 475).

## The words

ADR 0006, "Checklist words of sub-phase 4.5" (decision 466, the run's word as decision 545 amended it): a **Checklist** is a definition, saved in **Versions**; it holds **Sections**, each holding **Checks**. A section may need a **Sign-off**. A run of a checklist is a **Checklist record** (shown as "Record" only where the checklist is already named, such as the Records tab; the word decision 466 first chose is banned); what a person records against a check is a **Check result** (Passed, Failed or Not applicable, with a remark), its files are **Evidence**, and the work item a Fail opens is its **failure item**. "Note" and "Pass" never name an identifier.

## The model (4.5a)

`prisma/schema/checklists.prisma`, migration `20270112120000_checklists`.

- **`Checklist`**: the workspace's (`projectId` NULL) or one project's; a name unique in its scope (two partial uniques, archived checklists included, `Checklist_workspace_name` and `Checklist_project_name`); `currentVersionNumber`; an optional recipient list (`recipientListId`, the checklist's and not a version's); archived and restored, never deleted (`app_user` holds no DELETE). A project's checklists cascade with the project; the recipient list's key is `NO ACTION`, so the project's or workspace's cascade passes while a plain delete of a named list is refused (lists are never deleted anyway, decision 141).
- **`ChecklistVersion`**, **`ChecklistSection`**, **`ChecklistCheck`** (decision 468): one version per save, numbered from 1 per checklist; its name and description (the description encrypted, `ChecklistVersion.description`); its sections in order (0 to 29), each with a title, whether it needs a sign-off and, on a project's checklist, a suggested signer; its checks in order across the whole version (0 to 299), each with a title, guidance (encrypted, `ChecklistCheck.guidance`), and three rules: evidence needed, a Fail opens a work item (with an optional type), Not applicable allowed.
- **Keys.** Every section and check carries a key (`sectionKey`, `checkKey`) unique in its version and kept from version to version, so "the same check" survives an edit or a move (4.5b carries a checklist record's results by it). The server mints a key for a section or check sent without one; a key a save names must be one the version it replaces held, of the same kind (400 `CHECKLIST_KEY_UNKNOWN`), and appear once (400 `CHECKLIST_KEY_REPEATED`); a key dropped is never used again.
- **Hashes.** A version's `contentHash` is SHA-256 of its canonical content (`src/lib/checklists/content.ts`: the name, the description, every section and check with every field, keys included); each section's `contentHash` covers its title, sign-off and checks, but not its suggested signer or its checks' failure item types, so 4.5b can carry a sign-off over a move when the section is the same.
- **Frozen.** The trigger `checklist_version_frozen` refuses every UPDATE of a version, a section or a check and every direct DELETE, for every writer; it admits only the key rotations' re-wrap of `description` and `guidance` (a `v<n>:` value replaced by another, every other column unchanged) and a cascade (`pg_trigger_depth() > 1`). The deferred constraint trigger `checklist_version_not_empty` refuses at commit a version with no section (`CHECKLIST_EMPTY`) or a section with no check (`SECTION_EMPTY`): zero is never complete.

## Writes (4.5a)

The usecases are `src/app-layer/usecases/checklist.ts`; the pure planner is `src/app-layer/domain/checklist-version.ts` (`planChecklistVersion`).

- **Create** writes the checklist and its version 1 in one transaction, audited `CHECKLIST_CREATED`.
- **Save** (`PUT`) sends the whole checklist and names the version it was based on in `If-Match` (428 without it, 409 `VERSION_CONFLICT` with the current number when it moved). The content is planned and hashed; when it equals the current version's, nothing is written and the answer says `versionSaved: false`; otherwise version N+1 is written and the checklist points at it, audited `CHECKLIST_VERSION_SAVED` (the number and hash, never text). A change of the recipient list alone writes no version, audited `CHECKLIST_UPDATED`.
- **Archive and restore** are audited `CHECKLIST_ARCHIVED` / `_RESTORED`; an archived checklist takes no version (409 `CHECKLIST_ARCHIVED`). An archived project's checklists are read-only (409 `PROJECT_ARCHIVED`).
- **Checks on the content.** Names, titles, descriptions and guidance are sanitised as plain text, names and titles to one line. At most 30 sections and 300 checks (400 `CHECKLIST_TOO_LARGE`), titles required. A suggested signer is a project checklist's (400 `SIGNER_PROJECT_ONLY`), only on a section that needs a sign-off (400 `SIGNER_WITHOUT_SIGN_OFF`), and an active member who reads checklists and sees the project (400 `SIGNER_NOT_ELIGIBLE`); it is suggested, not required, and 4.5b checks it again when a checklist record starts. A failure item's type must be one of the workspace's (400 `CHECKLIST_TYPE_NOT_FOUND`). The recipient list must be live and usable in the scope (400 `RECIPIENT_LIST_NOT_USABLE`): a workspace checklist names a workspace list, a project's either. It is checked only when it changes.
- Every write takes the scope's lock (`ChecklistRepository.lockScope`, an advisory key per workspace or project) and then the checklist's row, so two saves of one checklist are ordered and names stay unique.

## Keys and who sees what (decision 467)

The `checklists` permission domain: `view` (every built-in role but a guest), `record` (4.5b; Owners, Admins, Members) and `manage` (Owners, Admins, Members). A workspace checklist is also asked `admin.manage` by its usecases, so a Member manages a project's checklists and not the workspace's; a refusal past the route's key is audited `AUTHZ_DENIED` (reason `CHECKLIST_WORKSPACE_NEEDS_ADMIN` or `CHECKLIST_MANAGE_NOT_PERMITTED`). A GUEST holds no key (decision 204). A checklist is read where its project is visible (`visibleProjects`); a workspace checklist by every reader. Pages read `checklistAffordances` (`checklist.policies.ts`) on the server; no component checks a role or a key.

| Route | Method | Key |
|---|---|---|
| `/checklists` | GET (`?workspace=1`, `?projectId=`, `?includeArchived=1`), POST (a workspace checklist) | `checklists.view`, `checklists.manage` |
| `/checklists/:id` | GET (either scope), PUT (a workspace checklist's new version) | `checklists.view`, `checklists.manage` |
| `/checklists/:id/archive`, `/restore` | POST (a workspace checklist) | `checklists.manage` |
| `/checklists/:id/versions`, `/versions/:number` | GET | `checklists.view` |
| `/projects/:projectId/checklists` | GET, POST | `checklists.view`, `checklists.manage` |
| `/projects/:projectId/checklists/:id` | PUT | `checklists.manage` |
| `/projects/:projectId/checklists/:id/archive`, `/restore` | POST | `checklists.manage` |

A checklist named under the wrong scope is a 404. Every route has its rows in the permission matrix (`tests/integration/permission-matrix/table.ts`, root `checklists`).

## Project templates (rule 13)

A project template carries its project's live checklists (at most 20), each its current version by value: the name, description, sections and checks, a failure item type by name, and the recipient list by name only when it is a workspace list; no keys and no suggested signer. Applying the template makes each one again as version 1 in `createProject`'s transaction (`applyTemplateChecklistsInTx`), under `projects.create` alone; a name taken twice, a type or list the workspace no longer holds, and a checklist that no longer plans are skipped and named (`checklist:<name>`, `type:<name>`, `recipientList:<name>`). The member is optional inside the content's version 1.

## The UI (4.5a)

- **The Checklists page** (`/t/<slug>/checklists`, the sidebar's Checklists entry under `checklists.view`): the workspace's checklists and every visible project's, with their scope, current version and status; "Checklist" creates a workspace checklist for a viewer the server lets.
- **A project's Checklists** (`/projects/<key>/checklists`, linked from the project page for a reader of checklists): its own checklists, and "Checklist" for a viewer who may change them while the project is live.
- **The editor** (`/checklists/<id>` for either scope, one address by decision 529; `/checklists/new` and `/projects/<key>/checklists/new` for a new one): the name, description and recipient list; sections and checks in order, each check's title, guidance and switches, a section's sign-off and suggested signer; "Move up" and "Move down" on each section and check, announced in a live region (decision 527); since 4.5b each section and check also has a drag handle (pragmatic-drag-and-drop, `use-checklist-dnd.ts`: a section dropped on a section, a check on a check of any section, placed before or after by the pointer's half), and the buttons stay as the keyboard path; "Save as a new version" says which version it wrote ("Saved as version 4. Checklist records already started stay on version 3 until someone moves them.") or that nothing changed; the versions list, read-only. Archiving is a confirmation sent at once (it is not a delete); restoring is sent at once. A viewer the server does not let change the checklist sees it read-only.
- Data goes through `src/components/checklists/data/use-checklists.ts` (`useTenantSWR`, `apiSend`); the draft's moves and keys are the pure `checklist-draft.ts`. Copy is `checklists.*`.

## Checklist records (4.5b)

### The model

Migrations `20270114120000_attachment_parent_check_result`, `…120100_notification_type_checklist_sign_off_requested` and `…120200_email_type_checklist_sign_off_requested` (each enum value alone), `…120300_checklist_records` and `…120400_check_result_attachments`; `prisma/schema/checklists.prisma`.

- **`ChecklistRecord`**: one run of one checklist in one project, optionally against one work item of that project, on one version. `STARTED`, `COMPLETED` or `CANCELLED`; a name (plaintext, 200 characters), who started it and when, who completed or cancelled it, the cancel reason (encrypted, sanitised), `contentHash` once completed, `supersedesChecklistRecordId` for a correction of a completed one, a `version` for `If-Match`. Its project cascades; its checklist version and its recipient list are `NO ACTION`. `app_user` holds no DELETE: a started one is cancelled, never deleted.
- **`CheckResult`**: one per checklist record and check (unique), its value, its remark (encrypted, sanitised, 4,000 characters), the failure item (`workItemId`, set to NULL when the item is purged, with `workItemOpenedHere`), who recorded it and when, a `version`, and `removedInVersionNumber` when a move dropped its check. `app_user` holds no DELETE.
- **`ChecklistSignOff`**: one live row per checklist record and section that needs a sign-off: the named signer, who signed and when, the section's `resultsHash` at that moment, `carriedFromSignOffId` when a move carried it, `supersededAt` when a move replaced it. `app_user` holds no DELETE.
- **Evidence** is 4.4's `Attachment` with parent `CHECK_RESULT` (`Attachment.checkResultId`, `FileUpload.checkResultId`), at most 20 files a result.

**Nothing ended is rewritten.** Four triggers hold it for every writer:

- `checklist_record_frozen`: a completed or cancelled checklist record takes no change but the key rotations' re-wrap of its cancel reason; a checklist record keeps its project, checklist, item and start; its version changes only under the move's marker (`app.checklist_record_move`, set by `ChecklistRecordRepository.setMoveMarker` for one transaction); and it becomes `COMPLETED` only when every check of its version has a live result and every section that needs a sign-off has a live, signed one. Zero is never complete: the version itself is never empty (4.5a's deferred trigger).
- `check_result_frozen` and `check_result_on_record_version`: a result is recorded only on a started checklist record, on its checklist record's version, in a section that is open and not signed; it is repointed or marked removed only by the move, which changes nothing else of it; a removed result never changes; a result is deleted only by a cascade. The remark's re-wrap passes on any checklist record.
- `checklist_sign_off_one_way`: a sign-off is signed once, by its named signer, on a started checklist record; superseded only by the move; never deleted but by a cascade.
- `check_result_attachment_frozen` (on `Attachment`, for parent `CHECK_RESULT` only): evidence is added or removed only on a started checklist record, in an unsigned section, on a result no move removed.

`tests/integration/checklist-triggers.test.ts` writes past the usecases and names each.

### The life of one

1. **Start** (`POST /checklist-records`, `checklists.record`): a live checklist of the workspace or of this project, the project visible and unarchived, the item (when named) live and in this project. Every section that needs a sign-off takes a signer in the request (400 `SIGNER_REQUIRED`; owner decision 540), each an ACTIVE member who reads checklists and sees the project (400 `SIGNER_NOT_ELIGIBLE`); a project checklist's suggestion fills the form. The checklist record is on the checklist's current version. Audited `CHECKLIST_RECORD_STARTED`.
2. **Results** (`PUT /checklist-records/:id/results/:checkId`): a person only (`NOT_A_PERSON`). A check's first result carries no `If-Match`; a change must name the version it read (428 without, 409 `VERSION_CONFLICT` with the stored one otherwise), so two people on one check never overwrite each other silently. Refused: a checklist record not started (409 `RECORD_COMPLETED` / `RECORD_CANCELLED`), a section waiting for an earlier sign-off (409 `SECTION_NOT_OPEN`) or signed (409 `SECTION_SIGNED`), Not applicable where the check forbids it (400 `NOT_APPLICABLE_REFUSED`), a Fail on a check that needs a work item without one (400 `WORK_ITEM_REQUIRED`). Audited `CHECK_RESULT_RECORDED` with ids and the value, never the remark.
3. **The failure item** (decisions 469 and 472). A Fail may open a work item in the same transaction, through `createWorkItemInTx` as the person (`work_items.create`, the type's field set, its review defaults), in the checklist record's project, in the project's create queue; a refusal there refuses the whole write and no result is stored. Or it names an existing live, open item of the project. The request names the item's type; the dialog offers the check's type, else the workspace's first.
4. **Evidence**: 4.4's upload path with parent `CHECK_RESULT` (see `docs/files.md`, "Evidence on a check result"). A result comes first; its files are listed with their check state; removal goes through the undo toast. A held file is allowed or checked again through 4.4c's routes, with "Allow this file" and "Check again" in the evidence block where the server's answer offers them (`allowable`, `recheckable`), through the same on-demand chunk items and pages use (decision 551, built in 4.5c); the evidence and the checklist record are read again after either.
5. **Sections and sign-offs**. The pure `src/lib/checklists/section-gates.ts` decides which sections are open: a section after an unsigned sign-off is closed. When every check of a section has a result that satisfies its rules, the signer is rung. `POST …/sign-offs/:sectionId/sign` (`checklists.view`): a person, the named signer and nobody else, once; it stores the section's results hash (`canonical.ts`). `PUT …/sign-offs/:sectionId { signerUserId }` renames an unsigned sign-off's signer.
6. **Completion** (`POST …/complete`, `If-Match` required, a person). The pure `src/lib/checklists/completion.ts` lists what is missing, and the same list is in every read of the checklist record (`missing`), so the page says why "Mark complete" is refused before it is pressed: `CHECKS_WITHOUT_RESULT`, `RESULT_NEEDS_NEW_ANSWER`, `WORK_ITEM_REQUIRED`, `EVIDENCE_REQUIRED`, `EVIDENCE_CHECKING`, `EVIDENCE_HELD`, `SIGN_OFF_MISSING` (each a 409). Completion stores the checklist record's content hash and audits `CHECKLIST_RECORD_COMPLETED` with it. Nothing completes a checklist record but a person: no job, no automation, no agent.
7. **Cancel** (`POST …/cancel`, `If-Match` required, a person): the starter or a holder of `admin.manage`, with an optional reason. The checklist record stays, read-only; its failure items stay.

A correction of a completed checklist record is a new one naming it (`supersedesChecklistRecordId`); the completed one never changes.

### Moving onto a newer version (decision 468)

Saving a new version moves nothing. A started checklist record on an older version says so, and its starter or a holder of `admin.manage` may move it onto the checklist's **current** version, a person's act.

- **The plan** is the pure `src/lib/checklists/record-move.ts` (property-tested): every result is **carried** (its check's key is in the new version: repointed, nothing else changed) or **removed** (kept, read-only, marked with the version that dropped it, no longer counted); a carried result its new check refuses **needs a new answer**; a signed section's sign-off **carries** only when the new version's section has the same key, still needs a sign-off and has the same content hash, and is otherwise **withdrawn**.
- **The preview** (`GET …/move-preview?to=N`) answers the plan; nothing is written.
- **The move** (`POST …/move { toVersionNumber, withdrawSignOffs?, signers? }`, `If-Match` required): 400 `NOT_A_NEWER_VERSION`, 409 `CHECKLIST_VERSION_CHANGED` when a later version was saved since, 409 `SIGN_OFF_WOULD_BE_WITHDRAWN` naming the sections unless the body says `withdrawSignOffs: true`, 400 `SIGNER_REQUIRED` for a section that newly needs a sign-off and has no signer in the body or the checklist's suggestion. One transaction under the marker; audited `CHECKLIST_RECORD_MOVED` with ids, numbers and counts.

### Keys and who may do what

| Act | Route key | The usecase also asks |
|---|---|---|
| Read a checklist record, the list, a result's evidence | `checklists.view` | the project visible |
| An item's records and "Opened from" | `work_items.view` | `checklists.view`, else an empty answer |
| Start, record a result, remove evidence, rename, complete | `checklists.record` | a person for a result and completion |
| The move's preview (owner decision 542) | `checklists.record` | |
| Name a signer, move, cancel | `checklists.record` | the starter or `admin.manage` (an audited 403, `RECORD_MANAGE_NOT_PERMITTED`, otherwise); a person |
| Sign a section | `checklists.view` | a person, the named signer |

A read carries `viewer` (what this caller may do now: record, manage, complete, sign each section); the page renders a button only from it. A removed member's name leaves the sign-offs they had not signed (`clearRowsNamingMember`, audited `CHECKLIST_SIGNERS_CLEARED_ON_MEMBER_REMOVAL`), and whoever may name another is told; their results and signed sign-offs stay.

### Notifications and notices

`CHECKLIST_SIGN_OFF_REQUESTED` (bell and immediate email by default; `docs/notifications.md`, "Checklists (4.5b)"). A checklist record's change publishes a `checklistRecord` change notice (id, project, version) to holders of `checklists.view` who see the project; the open checklist record, the Checklist records lists and an item's section read again on it (`docs/live-updates.md`).

### The UI

- **The Records tab** on the Checklists page (`/checklists/records`) and on a project's Checklists (`/projects/<key>/checklists/records`): the records with their checklist and version, status, progress and who started them, a status filter and "Load more"; "Start a checklist record" on either tab for a viewer the server lets (the workspace's tab asks for the project first).
- **A checklist record's page** (`/checklists/records/<id>`), built for a phone first: one column, each section a group, each check a card with three large buttons (Passed, Failed, Not applicable; a radio group, 44-pixel targets), saved as chosen with "Saving…" and a retry while offline; a remark; "Add evidence" (the camera or a file) once the check has a result; what the result still owes; a conflict shown with both values, "Keep theirs" or "Use mine". A Fail on a check that needs a work item opens the failure item's dialog first. A section's sign-off block says who signs or signed; a closed section says what it waits for. The header says what completion still misses, offers the move when a newer version exists (the preview in a dialog, the withdrawals to be ticked), "Mark complete" and "Cancel checklist record". A finished checklist record is read-only. Keyboard, within the checklist record (`useKeyboardShortcut`): `j` and `k` move between checks, `p`, `f` and `n` record Passed, Failed and Not applicable on the focused one. The name is given at the start; the rename route has no control on the page yet.
- **On an item**: the "Checklist records" section of the detail (those carried out against it, and "Start a checklist record"), and "Opened from" naming the checklist record and check whose Fail opened it.

## The PDF and its sending (4.5c)

Decisions 474 and 475; ADR 0018 §7 and §8; ADR 0007 E12; the map's "Rules no decision names (4.5c, as built)".

### The model

Migrations `20270116120000_attachment_parent_checklist_record`, `…120100_attachment_placement_generated`, `…120200_notification_type_checklist_record_completed`, `…120300_email_type_checklist_record_completed` (each enum value alone) and `…120400_checklist_record_pdf`.

- **The PDF is an `Attachment`** with parent `CHECKLIST_RECORD` (`Attachment.checklistRecordId`, the composite key to `ChecklistRecord`, cascading; `FileUpload.checklistRecordId`, no key) and placement `GENERATED`. A record's file is always `GENERATED` and only a record's file is (`Attachment_placement_parent`, `FileUpload_placement_parent`); at most one live one a record (the partial unique `Attachment_one_live_generated_per_record`). It is never listed for removal, never removable by a person, and has no name in the file search.
- **`NotificationOutbox.attachmentId`**: `(attachmentId, tenantId)` → `Attachment`, `ON DELETE SET NULL ("attachmentId")`; the CHECK `NotificationOutbox_attachment_type` allows it on the `CHECKLIST_RECORD_COMPLETED` email only, and the trigger `notification_outbox_attachment_is_record_pdf` refuses naming anything but a record's `GENERATED` file. The usecase that enqueues is the only one that names an attachment (`tests/guards/outbox-attachment-seam.test.ts`).
- **The preference**: `CHECKLIST_RECORD_COMPLETED` is an immediate-email type (`NotificationPreference_immediate_types`) and never daily (`NotificationPreference_no_daily_types`; a digest carries no attachment).

### The render

- **When.** `completeChecklistRecord` queues `checklist-record-pdf` after its commit. The job renders as the workspace's system user (`renderChecklistRecordPdf`, `usecases/checklist-record-pdf.ts`): once per record, decided under the record's row lock (a second run answers `FILED_ALREADY`). A failed render queues its own retry after 1, 5 and 30 minutes, then hourly until a day has passed (`PDF_RETRY_DELAYS_MS`). `checklist-record-pdf-sweep` (every 15 minutes, at minutes 4, 19, 34 and 49) queues a record completed more than 10 minutes and less than a day and an hour ago with no live PDF, and the one re-render below; a run the sweep queued does not queue retries of its own. With no store configured nothing is rendered.
- **How.** The copied `src/lib/pdf/` helpers over PDFKit 0.21.0, A4, ADR 0007 E12's Noto Sans regular and bold (`assets/fonts/noto-sans/`, the document's only fonts: no standard font is ever loaded); every string drawn as text (`pdfText`: control characters and bidirectional overrides removed, capped), tagged (`Document`, headings, tables, figures with the file's name as their alternative text, a link), the document language English, no PDF/A. Written to a temporary file on the staging volume and renamed into the upload's place, never held whole in memory.
- **What it holds.** The workspace's name, the checklist and its version, the record's name, the project, the item it ran against, who started and completed it and when (in the workspace calendar's zone), the counts and the link to the record (`appLink`, the only link); per section its title, its sign-off and `resultsHash`; per check its title, result, remark, who recorded it and when, its failure item, and its evidence (name, byte count, SHA-256 and check state; an available image's stripped preview re-encoded to JPEG at most 1,200 pixels on a side, at most 60 in the PDF, the rest listed); "Removed in later versions"; on every page "Page n of m" and the record's content hash. Labels are `checklists.pdf.*`, read in the worker from `messages/en.json`.
- **Filed** in one transaction: the upload reserved (`reserveGenerated`: past the workspace's total and per-file limit, counted, never past the deployment's per-file ceiling), the file and the attachment bound through 4.4's one path, `CHECKLIST_RECORD_PDF_FILED` audited with ids and the byte count, the record's change notice. Then 4.4's `file-check` takes it like any upload: the bytes hashed, scanned and stored; no synthetic CLEAN.
- **The check's continuation** (`afterChecklistRecordPdfCheck`): CLEAN or QUARANTINED queues the send; UNCHECKED renders once more (the first PDF removed in the re-render's transaction), and a second that cannot be checked either is sent with a link. Nobody else hears of a PDF's check: no watcher notice, no held-file bell. An Owner may allow a held PDF for download (decision 463); it is never attached.

### The send

`checklist-record-send`, once a record (an advisory lock and the `CHECKLIST_RECORD_SENT` entry it writes), as the system user, recipients resolved now through `resolveListRecipients`: the record's recipient list, its starter, the person who completed it and its signers, each once, ACTIVE members with `checklists.view` who see the project, the workspace live. Each gets the `CHECKLIST_RECORD_COMPLETED` bell (deduplicated per record and person) and, at once unless they turned it off, the email, deduplicated per recipient, record and day, naming the live PDF. `processOutbox` decides the attachment when it sends (`resolveOutboxAttachment`): streamed from the store and attached only while its check is CLEAN, its bytes are in the store as recorded and it is at most 10 MB (`CHECKLIST_PDF_EMAIL_MAX_BYTES`); otherwise the email says the PDF was too large to attach or is not available as one, and links to the record. The workspace's BCC mailbox is never copied on this email. Neither the bell nor the email repeats a remark, a check's title, a person's name or a file name.

**Without the PDF** (owner decision 554). A record no PDF was made for is still sent, once, by the same job: at once when the deployment has no file store (the PDF job answers `NO_STORE` and queues the send, and the sweep queues it ten minutes after completion as a backstop), and once the sweep's window (a day and an hour) has passed without a live PDF (the sweep queues the send, `ChecklistRecordRepository.sendWithoutPdfPage`, for a week after that cut, never for a record already sent). The bell and the email go to the same people; the email has no attachment and says "The PDF is not available as an attachment. Open the checklist record to see it." The send's lock and its `CHECKLIST_RECORD_SENT` entry keep it to one send: a PDF filed after it is checked and shown on the page, and the send its check asks for answers `SENT_ALREADY`.

### The page

A completed record's page shows its PDF under "PDF": "Preparing the PDF…" while it may still come (the page reads the record again every 10 seconds), the PDF as a file row made by Islestone (checking, then Preview and Download, or held with "Check again" and, for an Owner, "Allow this file", as the server offers), or "No PDF was made for this checklist record." once none will be (the record is then sent without it, decision 554). It is read under the checklists' rule: `checklists.view` and the project visible, through the same `/files/:id` routes as every file.

## Performance

4.5a plan-checked no checklist read (decision 528): the lists are bounded at 500 on the tenant-leading `[tenantId, projectId, name]` index, a version's sections and checks are read by `versionId`, and none reads a guarded table.

4.5b seeds checklists and records in the scale seed (`scripts/seed-scale/checklists.ts`: a 30-check and a 300-check checklist in each workspace's first project, one checklist record per 50 items, half Completed, a tenth of the results with one file of evidence, and the heavy member's Started checklist record of the 300 checks; the evidence was 3 % until decision 550 made the attachment purge read only the files nothing names) and makes `CheckResult` a guarded table. Four plan checks (`tests/perf/plan-checked-queries.ts`): the records list with its counts, a checklist record's results and evidence, the records against an item with "Opened from", and one result's files. Five statement budgets (`tests/perf/statements.test.ts`): the list 6, the view of 300 checks 9, the move preview 10, the item's records 10, a result's write 15; none grows with the checklist record's size. Three latency scenarios (`scripts/perf/budgets.json`), reported and not yet enforced: `checklist-records-list`, `checklist-record-open` and the write `check-result-save`. The figures are in `docs/performance.md`, "Checklists (4.5b)".

4.5c adds one plan check, the PDF job's read of a record's evidence files (`ChecklistRecordRepository.evidenceFilesOf`), and two partial indexes for the sweep (`ChecklistRecord_pdf_sweep`, `Attachment_generated_pdfs`); the record view of a completed record reads its PDF in one more statement (`docs/performance.md`, "Checklists (4.5c)").
