# Files

Sub-phase 4.4a (`docs/porting/maps/4.4.md`, "Split", part 1; ADR 0017; ADR 0006, "File words of sub-phase 4.4"; owner decisions 448 to 465). What is built: the file tables and their migrations, two storage providers, the clamd client and the ClamAV service, the file check and its sweep, the removal queue and its drain, the attachment purge, and Settings → Files with its two routes. What is not built yet: every way to put a file in (the upload routes, `startUpload` and its parent checks, tus), downloads and previews, attachments on items, comments, pages and intake, "Allow this file", the `FILE_QUARANTINED` and `FILE_UNCHECKED` bells, change notices for attachments and the search over file names (4.4b to 4.4d). Until 4.4b a file reaches the tables only through `reserveUploadInTx`, which the tests call.

The words are ADR 0006's: a **File** (`StoredFile`), an **Attachment** (a file placed on a parent), an **Upload** (`FileUpload`, a file in flight with its reserved bytes), the **File check** (Checking, Available, Quarantined, Could not be checked; never "Pending", "Infected" or "Skipped" in copy), **File limits** and **Usage** ("Storage used").

## The model

`prisma/schema/files.prisma`; migrations `20270109120000_file_enums` (the five enums, each value in the migration that creates its type) and `20270109120100_files` (the tables, the CHECKs, the two triggers, the grants and row-level security). Every table is a tenant table: tenant-leading indexes, the three policies with FORCE, its own `GRANT`, and a two-tenant test (`tests/integration/files-isolation.test.ts`).

| Table | What it holds |
|---|---|
| `StoredFile` | One file's bytes and record: the name (encrypted, sanitised, NFC, at most 255 characters), the detected `contentType`, `byteCount`, `sha256`, the `provider` that wrote it, its `storageKey`, the `check` (`FileCheck`) with `checkedAt`, `checkEngine`, `checkAttempts` and `nextCheckAt` (the check's lease and its retry time), and the columns 4.4b fills (`allowedAt`, `allowedByUserId`, `allowReason` encrypted, `thumbnailKey`, `previewKey`, image dimensions). |
| `Attachment` | A file placed on one parent: a work item, a comment (of an item or a page), a page or an intake request (`AttachmentParent`, exactly one by CHECK), `LISTED` or `EMBEDDED` (pages only), soft-deleted in groups (`deletedAt` with `deletionId`). Its file is a composite key `NO ACTION`, so a workspace's cascade passes and a plain delete of a file still named is refused. |
| `FileUpload` | An upload in flight: who, the parent, the name, the byte count reserved, when it expires, when its last byte arrived (`completedAt`), when the check claimed it, the file it became and why it ended without one (`FileUploadFailure`). A QUARANTINED or UNCHECKED upload keeps its file (`FileUpload_failure_or_file`). |
| `TenantFileUsage` | One row per workspace: `byteCount` (every stored file, held ones included) and `reservedByteCount` (uploads in flight). `app_user` may not delete it. |
| `TenantFileSettings` | The workspace's File limits (`maxFileBytes`, `maxWorkspaceBytes`, NULL for the deployment's ceiling), the switch (`attachmentsOn`), whether intake email keeps its attachments (`intakeEmailAttachments`, decision 455, read by 4.4d) and a `version`. No row is the defaults. |
| `StoredFileRemoval` | The removal queue: one row per object key a deleted file left in the store. Written only by the trigger; `app_user` reads and deletes it. |

**What a file is never changes** (`stored_file_write_once`): its id, workspace, time, byte count, provider and uploader; its hash and detected type once written; its check once it left `PENDING`; an allowance once given; its key, except the one move an allowance makes from `held/` to `files/`. The encrypted name and the allowance's reason are not watched, so the key rotations' re-wrap passes (`tests/integration/files.test.ts`, "the key rotation").

**The removal trigger** (`stored_file_removal_record`, SECURITY DEFINER, `AFTER DELETE`): every path that deletes a stored file, a cascade included, records its objects, one row per key: its `storageKey`, or both keys its row derives while it is `PENDING` (the check may have written the object before a crash), and its thumbnail and preview keys. Nothing deletes an object inside a transaction.

**Encrypted fields.** `StoredFile.fileName`, `StoredFile.allowReason` and `FileUpload.fileName` are in the encryption manifest, and CHECKs hold the stored names to a ciphertext shape. A file's bytes are not encrypted by Islestone (Google Cloud Storage encrypts at rest); its name, type and hash stay in the database.

## Storage (decision 449)

One interface (`src/lib/storage/types.ts`, copied from inflect-compliance and adapted), two providers chosen by `STORAGE_PROVIDER`:

- **`s3`** (`S3FileStorage`): any S3-compatible store through the AWS SDK v3 (3.1173.0). Production's is Google Cloud Storage through its XML API with an HMAC key (`docs/deployment.md`, "The file bucket"). The client sends checksums only when an operation requires one (`WHEN_REQUIRED`), because the SDK's default CRC32 checksums are refused by Google's XML API.
- **`local`** (`LocalFileStorage`): files under `FILE_STORAGE_PATH`, for development and tests. Production refuses it unless `FILE_STORAGE_LOCAL_IN_PRODUCTION=1` says so on purpose.
- **Unset**: no store. Settings → Files says nothing can be attached; the check stops at `NO_STORAGE`.

`configuredStorageName()` is the provider new files are written with; reading, copying or deleting an object asks the provider that wrote it (`getStorageByName(row.provider)`), so changing the configured provider still reaches old objects.

**Keys** (`src/lib/storage/keys.ts`): `tenants/<tenantId>/files/<yyyy>/<mm>/<storedFileId>` for an available file, `…/held/…` for a quarantined or unchecked one, `…/derived/…/<id>.thumbnail|preview` for 4.4b's images. A key holds no name (a name in a key is plaintext in the bucket's listing and its access logs) and is derived from its row, so a retried check writes the same object; the CHECK `StoredFile_storage_key_derived` and the removal trigger derive the same keys in SQL. `assertTenantKey` refuses any key outside the workspace's own prefix before a read, a write or a delete. A held key is never signed or streamed (decision 462).

**Downloads** (4.4b) are five-minute signed links (`SIGNED_DOWNLOAD_URL_TTL_SECONDS`, 300) with `Content-Disposition: attachment` built by `src/lib/http/content-disposition.ts` (copied from inflect-compliance: an ASCII `filename` and an RFC 5987 `filename*` for the rest).

**Startup.** Production refuses to start the app (`src/instrumentation-node.ts`) or the worker (`scripts/worker.ts`) with `s3` and any of its five values missing, with `local` not said on purpose, with a store and no `CLAMAV_HOST`, or with the test scanner on (`src/lib/security/startup-file-storage-check.ts`, which `src/env.ts`'s schema repeats).

## The file check (decisions 450, 454, 462 and 463)

The worker's `file-check` job (`processFileCheck`, at most `FILE_CHECK_CONCURRENCY` (2) at once in a process) runs `checkUpload` (`src/app-layer/usecases/file-check.ts`) as the workspace's system user. Nothing that reads or writes bytes runs inside a transaction.

1. **Claim.** The upload is locked; a parent gone since it started ends it `PARENT_GONE` and returns its reservation. Otherwise a `StoredFile` is made `PENDING` with its `Attachment`, and the upload names it. A file already claimed is taken again only through its lease (`nextCheckAt`), so two runs never check one file at once.
2. **Detection** (`src/lib/files/detect.ts`): `file-type` reads the first 4,100 bytes; nothing detected and valid UTF-8 without control bytes is `text/plain` (an HTML page or an SVG is text to Islestone, never shown inline), anything else `application/octet-stream`. The browser's declared type is never read. Executables, installers and scripts, by their bytes or their extension, end the upload `TYPE_REFUSED`: the attachment and the file are deleted (audited `ATTACHMENT_REMOVED`) and the reservation returned.
3. **The scan** (`src/lib/files/clamd.ts`, copied from inflect-compliance's `av-scan.ts` and adapted): the staged bytes streamed once to clamd (`INSTREAM`, 2 MB chunks, a timeout that grows with the byte count), hashed on the way. `FOUND` is checked before `OK` (a signature name can contain "OK"). `FOUND` is `QUARANTINED`; `Heuristics.Encrypted` and `Heuristics.Limits` (a password-protected ZIP, an archive past clamd's limits) are `UNCHECKED` at once; no answer is retried after 1, 5 and 30 minutes, 2 and 6 hours (`CHECK_RETRY_MINUTES`), then `UNCHECKED` with the reason in `checkEngine`. No scanner is no answer: a file is never marked clean without one. There is one mode, strict; inflect's permissive and disabled modes are not taken.
4. **Store.** The bytes streamed again into the store, under `files/` when CLEAN and `held/` otherwise. The store's hash must equal the scan's, or the run fails and is retried.
5. **Promote** (one transaction, the usage row locked first): the check's answer written once while the file is still `PENDING`, the reservation moved to the stored bytes, a held file's upload marked, and one audit entry: `ATTACHMENT_ADDED`, `FILE_QUARANTINED` or `FILE_UNCHECKED` (ids, byte counts and the check; never the name, type or hash). A file deleted while it was checked is noticed here: the object just written is deleted and nothing else changes (`GONE`).
6. The staged file is deleted. Staged bytes that vanished before the check (`LOST`) end the upload and delete its file.

**The fake scanner** (`FILE_CHECK_FAKE_SCANNER=1`, only beside `NEXT_TEST_MODE=1`, refused in production) finds the EICAR test string and nothing else, for development and E2E without clamd.

**The sweep** (`file-check-sweep`, every 15 minutes at :07, :22, :37 and :52) enqueues a check for every finished upload no check claimed within 10 minutes and every `PENDING` file whose retry is due, across workspaces (`checksDue`, read under the `cross-tenant-sweep` bypass). A check's own retry enqueues itself with a delay; the sweep is the backstop.

## Removal and the purge

- **`file-removal`** (every 15 minutes at :11, :26, :41 and :56) drains `StoredFileRemoval` into the store in pages of 200: a live workspace's rows as its system user; a deleted workspace's rows, whose policies no context can reach, under the `file-removal-orphans` bypass. Each key is checked to lie under its workspace's prefix before the delete; a delete of a missing object counts as done.
- **`attachment-purge`** (03:25 UTC) per live workspace: a held file nobody allowed is removed 30 days after its check (`HELD_FILE_DAYS`, decisions 462 and 463); attachments soft-deleted more than `ATTACHMENT_PURGE_DAYS` (30) ago are deleted, in id order; a stored file no attachment names is deleted and its bytes leave the usage. One counts-only `FILES_REMOVED` entry per run that removed anything.

The item, page, goal and intake purges need no change: their cascades delete the attachments, and the next `attachment-purge` removes the files nothing names. A workspace's deletion cascades straight to `StoredFile`, and the trigger records every object.

## File limits and usage (decision 453)

The deployment sets two ceilings: `FILE_MAX_BYTES` (100 MB a file) and `FILE_WORKSPACE_MAX_BYTES` (10 GB a workspace). A workspace's admin may lower either in Settings → Files, never raise one; a ceiling lowered later wins at read time, so the limit in force is always the smaller (`effectiveLimits` in the pure, property-tested `src/lib/files/limits.ts`). An upload reserves its bytes under the usage row's lock (`reserveUploadInTx`): past the per-file limit is 413 `FILE_TOO_LARGE`, past the total 413 `FILE_LIMIT_REACHED`. The check moves the reservation to the stored bytes; a refusal or a lost upload returns it. A lower limit refuses new uploads only: nothing stored is removed.

## Settings → Files

`/t/<slug>/settings/files` (`FileSettings`), offered behind `mayOpenSettings` like every Settings page: "Storage used" against the total in force, the two File limits in megabytes (empty for the deployment's ceiling), "Allow new attachments" (off stops new uploads; everything stored stays readable) and "Keep attachments of intake email".

| Route | Key | What |
|---|---|---|
| `GET /api/t/:slug/file-settings` | `admin.view` | The limits, the switches, the ceilings and the limits in force |
| `PUT /api/t/:slug/file-settings` | `admin.manage` | All four fields; `If-Match` the version read (none while no row is saved); 400 `FILE_LIMIT_ABOVE_CEILING`, `WORKSPACE_LIMIT_ABOVE_CEILING`, `FILE_LIMIT_ABOVE_WORKSPACE_LIMIT`; 409 `VERSION_CONFLICT`; audited `FILE_SETTINGS_CHANGED` with the fields before and after |
| `GET /api/t/:slug/file-usage` | `admin.view` | Stored and reserved bytes, the total in force, whether a store and a scanner are configured |

The write is offered only when `fileSettingsAffordances(ctx).manage` (asked on the server through `settingsPageAccess`). Copy is `settings.files.*`.

## Tests

- `tests/integration/files.test.ts`: the catalogue (the encrypted name, the derived key, the upload's CHECK, the removal trigger), the check end to end with the local store and scripted scanners (clean, quarantined, held at once, the retries with the lease, no scanner, an executable named `.pdf`, a parent gone, a file purged during its check), the sweep, the purge, the removal drain (a deleted workspace's rows, and a key naming another workspace kept) and the settings with their keys.
- `tests/integration/file-check-spoofing.test.ts` (H4): an HTML page and an SVG named `.png`, a Windows executable named `.pdf`, a PNG with a ZIP appended, a ZIP named `.png`; the stored type is always the detected one.
- `tests/integration/file-check-clamav.test.ts` (H4): against a real clamd, the EICAR string plain and inside a ZIP ends `QUARANTINED` under `held/` and never under `files/`; a password-protected ZIP ends `UNCHECKED`; a plain file `CLEAN`. It skips without `CLAMAV_HOST` and fails under `CI`.
- `tests/integration/files-isolation.test.ts`: the two-tenant test of all six tables.
- Unit: `tests/unit/files/` (detection, the clamd client against a scripted server with inflect's parse cases, the limits' property, the startup checks), `tests/unit/storage/` (keys, the local provider, the S3 client's options and signed links), `tests/unit/content-disposition.test.ts`; rendered: `tests/rendered/file-settings.test.tsx`.

## Deploy

`docs/deployment.md`, "Files", "The file bucket" and "ClamAV": the `islestone-uploads` staging volume on the app and the worker, `islestone-clamav` (1.5 GB, concurrent reload off; the stack's ceiling 6 GB), and the operator's one-time bucket setup.
