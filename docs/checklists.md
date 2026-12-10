# Checklists

Sub-phase 4.5 (`docs/porting/maps/4.5.md`; owner decisions 466 to 480; ADR 0018). This page describes what is built: **4.5a, checklists and their versions**. Walkthroughs, check results, sign-offs and evidence (4.5b) and the walkthrough's PDF and its email (4.5c) are not built; nothing below assumes them.

## The words

ADR 0006, "Checklist words of sub-phase 4.5" (decision 466): a **Checklist** is a definition, saved in **Versions**; it holds **Sections**, each holding **Checks**. A section may need a **Sign-off** (4.5b records it). A run of a checklist is a **Walkthrough** (4.5b). "Note" and "Pass" never name an identifier.

## The model (4.5a)

`prisma/schema/checklists.prisma`, migration `20270112120000_checklists`.

- **`Checklist`**: the workspace's (`projectId` NULL) or one project's; a name unique in its scope (two partial uniques, archived checklists included, `Checklist_workspace_name` and `Checklist_project_name`); `currentVersionNumber`; an optional recipient list (`recipientListId`, the checklist's and not a version's); archived and restored, never deleted (`app_user` holds no DELETE). A project's checklists cascade with the project; the recipient list's key is `NO ACTION`, so the project's or workspace's cascade passes while a plain delete of a named list is refused (lists are never deleted anyway, decision 141).
- **`ChecklistVersion`**, **`ChecklistSection`**, **`ChecklistCheck`** (decision 468): one version per save, numbered from 1 per checklist; its name and description (the description encrypted, `ChecklistVersion.description`); its sections in order (0 to 29), each with a title, whether it needs a sign-off and, on a project's checklist, a suggested signer; its checks in order across the whole version (0 to 299), each with a title, guidance (encrypted, `ChecklistCheck.guidance`), and three rules: evidence needed, a Fail opens a work item (with an optional type), Not applicable allowed.
- **Keys.** Every section and check carries a key (`sectionKey`, `checkKey`) unique in its version and kept from version to version, so "the same check" survives an edit or a move (4.5b carries a walkthrough's results by it). The server mints a key for a section or check sent without one; a key a save names must be one the version it replaces held, of the same kind (400 `CHECKLIST_KEY_UNKNOWN`), and appear once (400 `CHECKLIST_KEY_REPEATED`); a key dropped is never used again.
- **Hashes.** A version's `contentHash` is SHA-256 of its canonical content (`src/lib/checklists/content.ts`: the name, the description, every section and check with every field, keys included); each section's `contentHash` covers its title, sign-off and checks, but not its suggested signer or its checks' failure item types, so 4.5b can carry a sign-off over a move when the section is the same.
- **Frozen.** The trigger `checklist_version_frozen` refuses every UPDATE of a version, a section or a check and every direct DELETE, for every writer; it admits only the key rotations' re-wrap of `description` and `guidance` (a `v<n>:` value replaced by another, every other column unchanged) and a cascade (`pg_trigger_depth() > 1`). The deferred constraint trigger `checklist_version_not_empty` refuses at commit a version with no section (`CHECKLIST_EMPTY`) or a section with no check (`SECTION_EMPTY`): zero is never complete.

## Writes (4.5a)

The usecases are `src/app-layer/usecases/checklist.ts`; the pure planner is `src/app-layer/domain/checklist-version.ts` (`planChecklistVersion`).

- **Create** writes the checklist and its version 1 in one transaction, audited `CHECKLIST_CREATED`.
- **Save** (`PUT`) sends the whole checklist and names the version it was based on in `If-Match` (428 without it, 409 `VERSION_CONFLICT` with the current number when it moved). The content is planned and hashed; when it equals the current version's, nothing is written and the answer says `versionSaved: false`; otherwise version N+1 is written and the checklist points at it, audited `CHECKLIST_VERSION_SAVED` (the number and hash, never text). A change of the recipient list alone writes no version, audited `CHECKLIST_UPDATED`.
- **Archive and restore** are audited `CHECKLIST_ARCHIVED` / `_RESTORED`; an archived checklist takes no version (409 `CHECKLIST_ARCHIVED`). An archived project's checklists are read-only (409 `PROJECT_ARCHIVED`).
- **Checks on the content.** Names, titles, descriptions and guidance are sanitised as plain text, names and titles to one line. At most 30 sections and 300 checks (400 `CHECKLIST_TOO_LARGE`), titles required. A suggested signer is a project checklist's (400 `SIGNER_PROJECT_ONLY`), only on a section that needs a sign-off (400 `SIGNER_WITHOUT_SIGN_OFF`), and an active member who reads checklists and sees the project (400 `SIGNER_NOT_ELIGIBLE`); it is suggested, not required, and 4.5b checks it again when a walkthrough starts. A failure item's type must be one of the workspace's (400 `CHECKLIST_TYPE_NOT_FOUND`). The recipient list must be live and usable in the scope (400 `RECIPIENT_LIST_NOT_USABLE`): a workspace checklist names a workspace list, a project's either. It is checked only when it changes.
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

- **The Checklists page** (`/t/<slug>/checklists`, the sidebar's Checklists entry under `checklists.view`): the workspace's checklists and every visible project's, with their scope, current version and status; "Checklist" creates a workspace checklist for a viewer the server lets. The Walkthroughs tab arrives with 4.5b.
- **A project's Checklists** (`/projects/<key>/checklists`, linked from the project page for a reader of checklists): its own checklists, and "Checklist" for a viewer who may change them while the project is live.
- **The editor** (`/checklists/<id>` for either scope, one address by decision 529; `/checklists/new` and `/projects/<key>/checklists/new` for a new one): the name, description and recipient list; sections and checks in order, each check's title, guidance and switches, a section's sign-off and suggested signer; "Move up" and "Move down" on each section and check, announced in a live region (decision 527: 4.5b adds drag beside them, and the buttons stay); "Save as a new version" says which version it wrote ("Saved as version 4. Walkthroughs already started stay on version 3 until someone moves them.") or that nothing changed; the versions list, read-only. Archiving is a confirmation sent at once (it is not a delete); restoring is sent at once. A viewer the server does not let change the checklist sees it read-only.
- Data goes through `src/components/checklists/data/use-checklists.ts` (`useTenantSWR`, `apiSend`); the draft's moves and keys are the pure `checklist-draft.ts`. Copy is `checklists.*`.

## Performance (4.5a)

No checklist read is plan-checked in 4.5a (decision 528): the lists are bounded at 500 on the tenant-leading `[tenantId, projectId, name]` index, a version's sections and checks are read by `versionId`, and none reads a guarded table. 4.5b seeds checklists in the scale seed and adds the plan checks with the walkthrough reads.
