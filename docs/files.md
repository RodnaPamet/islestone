# Files

Sub-phases 4.4a, 4.4b and 4.4c (`docs/porting/maps/4.4.md`, "Split", parts 1 to 3; ADR 0017; ADR 0006, "File words of sub-phase 4.4"; owner decisions 448 to 465, 516 to 520 and 530 to 537). What is built: the file tables and their migrations, two storage providers, the clamd client and the ClamAV service, the file check and its sweep, the removal queue and its drain, the attachment purge, and Settings → Files with its two routes (4.4a); uploads through tus, attachments on work items and their comments, downloads, previews and thumbnails, the `FILE_QUARANTINED` and `FILE_UNCHECKED` bells, the watchers' "attached" notice, the attachments' change notices, the upload expiry and the search over file names (4.4b); attachments on pages and page comments, images in a page and on a canvas, the search over a page's file names, "Allow this file" and "Check again" for a held file on an item, a comment or a page, and the `upload-start` and `file-preview` latency scenarios (4.4c). What is not built yet: attachments on intake requests (4.4d).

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

**Downloads** (4.4b) are five-minute links (`SIGNED_DOWNLOAD_URL_TTL_SECONDS`, 300) with `Content-Disposition: attachment` built by `src/lib/http/content-disposition.ts` (copied from inflect-compliance: an ASCII `filename` and an RFC 5987 `filename*` for the rest); see "Downloads, previews and thumbnails (4.4b)".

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

## Uploads (4.4b; decision 453)

The browser sends a file with Uppy (`@uppy/core` and `@uppy/tus` only, loaded when a person chooses a file; `src/components/work-items/data/use-uploads.ts`, the one importer) to the app's tus server (`@tus/server` with `@tus/file-store` on the staging volume; `src/lib/files/tus.ts`). Chunks of 5 MB, retried after 1, 3 and 5 seconds on a network failure, a 409 offset conflict, a 423, a 429 or a 5xx, never on a refusal.

1. **The start** (`POST /api/t/:slug/uploads`, tus's creation; `startUpload` in `src/app-layer/usecases/attachment.ts`). The route reads `Upload-Length` and `Upload-Metadata` (`filename`, `parent`, `workItemId`) itself, strictly (`parseTusCreation`: no deferred length, base64 values, each key once). The parent decides who may upload: `WORK_ITEM` takes `work_items.edit` on a visible item of a live, unarchived project; `COMMENT` (a comment's draft, before the comment exists) takes `work_items.comment`. Then: a store configured and the workspace's "Allow new attachments" on (409 `ATTACHMENTS_OFF`, 503 `FILE_STORAGE_OFF`), the scanner answering (503 `FILE_CHECKS_UNAVAILABLE` when clamd's last `PING`, cached 30 seconds, failed; `src/lib/files/scanner-health.ts`), at most 200 attachments on an item, uploads in flight counted (409 `TOO_MANY_ATTACHMENTS`), and the bytes reserved (`reserveUploadInTx`; 413 `FILE_TOO_LARGE`, `FILE_LIMIT_REACHED`; 400 `FILE_EMPTY`). Only then is the request handed to tus, under the `FileUpload` row's id. A cross-site request is refused before anything is read (`CROSS_SITE_REFUSED`); 60 starts an hour per member (`UPLOAD_START_LIMIT`).
2. **The chunks** (`PATCH`, and `HEAD` to resume, on `/uploads/:id`): the caller's own live upload only, anyone else's the same 404; 600 a minute per member (`UPLOAD_CHUNK_LIMIT`), never the mutation tier. tus refuses bytes past `Upload-Length`.
3. **The finish** (tus's `onUploadFinish`, `finishUpload`): in one transaction the upload is marked finished, its `PENDING` file made and, for an item, bound as an `Attachment` with its name's search vector (`attachment-bind.ts`, the one path from an upload to an attachment); `file-check` is enqueued after the commit. The browser lists the file as "Checking for malware…" from here.
4. **A comment's files.** An upload with parent `COMMENT` is a draft: its file is made at the finish and checked like any other, and it becomes an attachment of the comment when the comment is posted with its id (`POST …/comments { body, uploadIds }`, at most 20, each the author's own finished upload on that item; 400 `UPLOADS_NOT_READY` otherwise), in the comment's transaction.
5. **A stop** (`DELETE /uploads/:id`, tus's termination) ends an unfinished upload and returns its reservation; a finished upload is never terminated.
6. **The expiry** (`file-upload-expiry`, hourly at :17): an upload older than 24 hours that nothing will finish (never finished, a draft never posted, or lost) is ended, its reservation returned, its staged bytes and tus's record deleted, a draft's file removed; one counts-only `FILE_UPLOADS_EXPIRED` per workspace.

## Attachments on items and comments (4.4b; decisions 456 and 460)

- **The item's section** (`AttachmentsPanel` on the detail, page and sheet): each file with its state as the server says it (Checking, held with why, available), its size, who attached it and when, a thumbnail for an image, "Preview" for an image or a PDF, "Download", and "Remove" where the server offers it. "Attach files" (a file input, or drop files on the section) is shown only when `viewer.attach` is true. The read is `GET /work-items/:id/attachments` (`work_items.view` and the item's visibility), polled every few seconds while a file is being checked.
- **A comment's files** are listed under it (`CommentRow.attachments`); the composer offers "Attach files" when `viewer.attachToComment` is true, and the comment is sent only once its uploads are finished.
- **Removal** goes through the undo toast (`useAttachmentRemoval`, in `SITE_CONTRACTS`): `DELETE /work-items/:id/attachments/:attachmentId` (`work_items.edit`) for an item's own, `DELETE …/comments/:commentId/attachments/:attachmentId` (`work_items.comment`, the comment's author only, refused on the marked answer, 409 `ANSWER_LOCKED`). A removal is soft (`deletedAt` with a `deletionId`), its name's vector deleted in the same transaction, audited `ATTACHMENT_REMOVED`, and purged by `attachment-purge` after `ATTACHMENT_PURGE_DAYS`.
- **Who sees a file** is who reads its parent (decision 456): the item's visibility, and for a comment's file the comment's item. The rules are `src/app-layer/policies/attachment.policies.ts`; no component restates them.
- **The list's paperclip** (owner decision 517): a row whose item holds live, listed files of its own shows a paperclip and their number beside its title ("3 files attached"), with no column or filter. The list, a board column, My Work and the two live reads (`GET /work-items/rows`, the list's `ids`) count the page's items' files in one grouped statement after the page (`FileRepository.countListedByItems` through `withAttachmentCounts`, on `Attachment_tenantId_workItemId_createdAt_idx`), never a `_count` in the list's own select, which aggregated every listed attachment of the workspace and took the list off its index. A comment's files and removed ones are not counted. A write's answer carries no count, so the cache keeps the loaded one (`mergeListOnlyParts`); an `attachments` change notice reads the row again. The sub-item list and the Deleted view show none.

## Downloads, previews and thumbnails (4.4b; decisions 458 to 461)

One read route, `GET /api/t/:slug/files/:attachmentId?as=download|preview|thumbnail` (`work_items.view`; the usecase asks the attachment's parent). Only an available file is ever served (`assertServable`, `src/lib/files/servable.ts`): a file being checked is 409 `FILE_CHECKING`, a held one 403 `FILE_HELD`, and nothing under `held/` is signed or streamed, whatever its row says.

- **Download**: a 302 to a URL that lives five minutes, audited `FILE_DOWNLOADED`. With the `s3` store, the store's signed GET; with `local`, the app's token route `GET /files/:id/content?token=` (`src/lib/files/download-token.ts`: an HMAC bound to the workspace, the attachment and the person, refused after 300 seconds, for anyone else, or rewritten), always `application/octet-stream` and `attachment`.
- **Preview**: streamed by the app. An image's preview is its stripped copy, never the original (decision 459); a PDF's is the original, drawn in the browser by PDF.js (`PdfPages`, the one importer of `pdfjs-dist`, loaded on demand: the first five pages to `<canvas>`, no annotation layer, no frame; its worker served at `/pdfjs/<version>/pdf.worker.min.js`, copied from the package at build time by `scripts/pdfjs-assets.mjs`; no standard font, character map or WebAssembly file is served, decision 518, so a PDF that needs one draws with a substitute or not at all). Any failure falls back to "Download".
- **Thumbnail**: an image's WebP thumbnail, streamed by the app.
- Every byte the app serves carries the detected type, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox`, `Cross-Origin-Resource-Policy: same-origin` and `Cache-Control: private, max-age=300` (`fileResponse`, `src/lib/files/http.ts`). The page's own policy gains `blob:` in `img-src` for the browser's own copies.
- **`file-thumbnail`** (on demand, after a CLEAN image's check; `src/app-layer/usecases/file-thumbnail.ts`): with `sharp` in the worker, the thumbnail (the first frame, at most 480 px on its long side, WebP) and the preview copy (at most 2,560 px, the original's format), rotated by their orientation, every metadata field dropped, under `derived/`, and the image's size written once. An image above 100 million pixels or one `sharp` cannot read gets no copies and is still downloaded.

## Evidence on a check result (4.5b)

A checklist record's evidence ([docs/checklists.md](checklists.md)) is an attachment with parent `CHECK_RESULT` (migration `20270114120000_attachment_parent_check_result` adds the enum value alone; `20270114120400_check_result_attachments` adds `Attachment.checkResultId` and `FileUpload.checkResultId`, replaces the two parent CHECKs so exactly one parent column is set, and adds the trigger `check_result_attachment_frozen`).

- **Uploading** is the same tus path: `POST /uploads` with `checkResultId` in the metadata. The route's key stays `work_items.view` and `startUpload` asks the parent's own write, here `checklists.record` (owner decision 539), the checklist record started, its project visible and unarchived, the result's section open and unsigned, the result not removed by a move, and at most 20 files a result (`ATTACHMENTS_PER_CHECK_RESULT`). The finish binds the attachment and writes no search vector: evidence names are not searched (the rebuild walks item attachments only).
- **Reading**: `GET /files/:id` for evidence asks `checklists.view` and the checklist record's project, in place of the item's read. `GET /checklist-records/:id/results/:checkId/attachments` lists a result's files with their check state.
- **Removing**: `DELETE /checklist-records/:id/results/:checkId/attachments/:attachmentId` (`checklists.record`: any recorder, not the uploader alone, as a result is any recorder's to change), through the undo toast, refused once the section is signed or the checklist record has ended; the trigger refuses it for every writer.
- **What counts.** "Evidence required" is met only by an available file: CLEAN, or held and allowed by an Owner. 4.4c's "Allow this file" and re-check reach an evidence file through the files' own routes (`POST /files/:attachmentId/allow`, `…/recheck`), which read it under the evidence rule above; the evidence block offers no button for either yet: 4.5c adds them through the same on-demand chunk items and pages use (`attachments/HeldFileActions.tsx`; owner decision 551). A file still being checked or held (Quarantined, Could not be checked) is in the way of the section's sign-off and of completion, and the page says which.
- The held-file bells and the purge are 4.4's, unchanged. A checklist record's change notice follows every evidence write; there is no watchers' notice (a checklist record has no watchers).

## Notifications and change notices (4.4b; decisions 458, 462 and 463)

- After a CLEAN check, the item's watchers hear "attached" (the watcher fan-out's `attached` kind; one per uploader, item and hour, never the uploader).
- A held file rings its uploader, in the bell only: `FILE_QUARANTINED` or `FILE_UNCHECKED` (two new notification types, in-app only), or the workspace's Owners when the uploader is no longer an active member. Never the file's name.
- Every write that changes an item's attachments records an `attachments` part notice for the item (4.3a's collector), so a mounted detail re-reads its attachments, comments and activity, and the list its row's count.

## Search over file names (4.4b; decision 452)

`docs/search.md`, "Attachment names (4.4b)": a live, listed attachment's name of an item or an item comment is searched by its stemmed words through `AttachmentSearchVector` and the SECURITY DEFINER `search_attachment_names`; the palette shows the hits with the name as the snippet, and the list's `q` matches them.

## Pages and canvases (4.4c; decisions 456, 457 and 460)

A page holds files in three places, each an `Attachment` with `pageId` set (migration `20270113120000_page_attachments` widens the parent CHECKs; no new table):

- **The page's own files** (`parent` `PAGE`, `placement` `LISTED`): the "Attachments" section under a page or a canvas (`PageAttachmentsPanel`, over the item section's `AttachmentList`), at most 200 a page, uploads in flight counted.
- **A page comment's files** (`parent` `COMMENT`, the comment a page's): drafts bound when the comment is posted (`uploadIds`, at most 20), as an item comment's are; removed by the comment's author only.
- **Images in the page or on the canvas** (`parent` `PAGE`, `placement` `EMBEDDED`, at most 200 a page, `EMBEDDED_PER_PAGE`): never listed in the section, never found by the name search, never removed by hand (409 `ATTACHMENT_EMBEDDED`): an image leaves when its node or shape does, and the attachment stays until the page goes (decision 535: no sweep).

| Route | Key | What |
|---|---|---|
| `POST /api/t/:slug/pages/:pageId/uploads` | `pages.view` | tus's creation; metadata `filename` and `target` (`LISTED`, `EMBEDDED`, `COMMENT`). The usecase (`startPageUpload`) asks `pages.edit` for the page's files and its images and `pages.comment` for a comment's draft, an audited 403 otherwise; the page live, its project live and unarchived; the limits, the scanner and the reservation as an item's start |
| `PATCH`, `HEAD`, `DELETE /pages/:pageId/uploads/:uploadId` | `pages.view` | The caller's own live upload on that page; anyone else's, or one on another page, the same 404 |
| `GET /pages/:pageId/attachments` | `pages.view` | `{ attachments, embedded, viewer: { attach, attachToComment } }`: the listed files, the embedded images (id, state and size), and what the server offers |
| `DELETE /pages/:pageId/attachments/:attachmentId` | `pages.edit` | A listed file, soft, through the undo toast; 409 `ATTACHMENT_EMBEDDED` for an image |
| `DELETE /pages/:pageId/comments/:commentId/attachments/:attachmentId` | `pages.comment` | The comment's author only (an audited 403 otherwise) |
| `GET /pages/:pageId/files/:attachmentId?as=download\|preview\|thumbnail` | `pages.view` | The item read route's twin: the attachment must be that page's or one of its comments'; only an available file is served; a download audited `FILE_DOWNLOADED` |
| `GET /pages/:pageId/files/:attachmentId/content?token=` | `pages.view` | The local store's token download |

The finish answers the new attachment's id in the response header `X-Attachment-Id` (an image is placed by that id); a comment's draft has none until its comment is posted. The usecases are `src/app-layer/usecases/page-attachment.ts`, over 4.4b's `attachment.ts` (one `startUploadOn`, one `finishUpload`, one bind path, `attachment-bind.ts`); who sees a page's file is who reads the page (`attachment.policies.ts`). Every write records the page's change notice with the new op `attachments`, so an open page re-reads its section, its comments and its images.

**Images in a page.** The page schema's `image` node (`PAGE_SCHEMA_REVISION` 3) holds an `attachmentId` and nothing else: no URL, no alt text (decision 536: none for now), no size. "Image" in the slash menu and the toolbar, a dropped or pasted image (`@tiptap/extension-file-handler`), each upload the file with target `EMBEDDED` and insert the node when the finish answers its id; a dropped or pasted file that is not an image becomes a listed attachment. The node draws the stripped preview copy from the page's read route once the file is available, and says "Checking for malware…" or that the file is held until then. An upload to `EMBEDDED` whose detected type is not PNG, JPEG, GIF or WebP ends the check `TYPE_REFUSED`. The store path (`storePageContent`) passes the page's own live `EMBEDDED` attachment ids to the projection, which drops an image node naming any other id (another page's, another workspace's, a removed one), so a document can never make the server serve a file its page does not hold. An image has no text: it is left out of the plain-text projection, the search vector, the Markdown export, the print view and the version diff.

**Images on a canvas.** `docs/canvas.md`, "Images (4.4c)": tldraw's `image` shape and `asset` record, the asset's source `islestone-file:<attachmentId>` resolved to the same read route.

**Search.** `docs/search.md`, "Page attachment names (4.4c)": a page's and a page comment's listed files are found by name through `search_page_attachment_names`; the palette shows the page.

## Allow this file and the re-check (4.4c; decisions 462 and 520)

A held file (`QUARANTINED` or `UNCHECKED`) is never served. Two acts change that, each offered on the held file's row wherever it is listed (an item's section, a comment, a page's section, a page comment) only when the server says so (`AttachmentData.allowable`, `recheckable`).

| Route | Key | What |
|---|---|---|
| `POST /api/t/:slug/files/:attachmentId/allow` | `admin.tenant_lifecycle` | An item's or an item comment's held file; body `{ reason }` |
| `POST /pages/:pageId/files/:attachmentId/allow` | `admin.tenant_lifecycle` | A page's or a page comment's |
| `POST /files/:attachmentId/recheck` | `work_items.view` | Queue a second check of an item's held file |
| `POST /pages/:pageId/files/:attachmentId/recheck` | `pages.view` | A page's |

- **"Allow this file"** (`allowHeldFile`, `src/app-layer/usecases/file-allow.ts`): a workspace Owner, a person (an API key, an agent, a job or the system user is refused), who reads the parent, with a reason of 10 to 500 characters (sanitised, stored encrypted in `StoredFile.allowReason`). The audit entry `FILE_ALLOWED` is written first (the file, the attachment, the check's verdict and engine, the reason's length, never the reason or the name); then the object is copied from `held/` to `files/`, the row claimed with one conditional write (`allowedAt`, `allowedByUserId`, the new key; the write-once trigger admits exactly this change of a held row), and the held object deleted. The check's verdict is kept: the row still says what the scanner found. An allowed file is **download-only**: no preview, no thumbnail, no copy made of it, and it is never an image in a page or on a canvas. Nobody is notified (decision 533).
- **"Check again"** (`requestFileRecheck`): a person who reads the file's parent, while the scanner answers (503 `FILE_CHECKS_UNAVAILABLE` otherwise). It queues the on-demand job `file-recheck`, one per file and hour. When it runs (`recheckHeldFile`) the person who asked is resolved again (gone, or no longer reading the parent: nothing is done); the held object is read once, hashed while it is scanned, and its bytes must be the bytes first checked (`MISMATCH` otherwise, nothing changed). `CLEAN` promotes the file as the first check would, a quarantined one included (decision 532) (the copy to `files/`, the conditional write, the thumbnail job and the watchers' notice); a file that could not be checked and is now found to hold malware becomes `QUARANTINED`; anything else leaves the row as it was (`UNCHANGED`). Only a `CLEAN` result writes `checkedAt`, so a re-check never restarts the 30 days before `attachment-purge` removes a held file. Audited `FILE_RECHECK_REQUESTED` and `FILE_RECHECKED` with both states.
- A held file nobody allows and no re-check clears is removed after 30 days, as before.

## Removal and the purge

- **`file-removal`** (every 15 minutes at :11, :26, :41 and :56) drains `StoredFileRemoval` into the store in pages of 200: a live workspace's rows as its system user; a deleted workspace's rows, whose policies no context can reach, under the `file-removal-orphans` bypass. Each key is checked to lie under its workspace's prefix before the delete; a delete of a missing object counts as done.
- **`attachment-purge`** (03:25 UTC) per live workspace: a held file nobody allowed is removed 30 days after its check (`HELD_FILE_DAYS`, decisions 462 and 463); attachments soft-deleted more than `ATTACHMENT_PURGE_DAYS` (30) ago are deleted, in id order; a stored file that no attachment and no open comment draft's upload names (the draft's expiry removes its file) is deleted and its bytes leave the usage. Each page of those files is found on two indexes alone, a merge anti join of the file ids (`StoredFile_id_tenantId_key`) against the ids the workspace's attachments name (`Attachment_tenantId_storedFileId_idx`), and only the page's own rows are then read and locked, so a workspace whose files are all attached costs a few hundred index pages, not a read of every file (owner decision 550; 4.4a's walk locked as it went and read every attached file's row). One counts-only `FILES_REMOVED` entry per run that removed anything.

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
- `tests/integration/attachments-api.test.ts` (4.4b; H4's limits and signing): the start's refusals and limits (a viewer's audited 403, an empty file, an archived project, past the per-file and the workspace limit, a stop returning the reservation, another member's upload a 404, attachments off), checking to available, the download's redirect and token route with `FILE_DOWNLOADED` and the token's refusals, the preview stream, a PDF's thumbnail refused, a held file's 403, a removal with its vector, a comment's drafts (not ready, the author only, the marked answer locked), and the audit chain. `tests/integration/permission-matrix/` drives every new route as each role.
- 4.4b's browser: `tests/rendered/work-item-attachments.test.tsx` (the section, the comments' files, the undo toast, the poll while checking, axe), `tests/e2e/attachments.spec.ts` (a browser upload through tus, the undo toast, a comment posted with a file; the E2E server has no worker, so a file stays "checking"), and `tests/guards/attachments-client-seams.test.ts` (Uppy and PDF.js each behind one file, loaded on demand).
- Unit: `tests/unit/files/attachment-web.test.ts` (4.4b: the download token, the served-file rule and headers, tus's creation headers, the preview rule, a file name's searchable text, the upload client's refusals and retries), `tests/unit/files/pdfjs-assets.test.ts`, `tests/unit/files/` (detection, the clamd client against a scripted server with inflect's parse cases, the limits' property, the startup checks), `tests/unit/storage/` (keys, the local provider, the S3 client's options and signed links), `tests/unit/content-disposition.test.ts`; rendered: `tests/rendered/file-settings.test.tsx`.

- 4.4c: `tests/integration/page-attachments-api.test.ts` (a page's uploads as each role, the limits, the section's read, images through `storePageContent` with a foreign id dropped, a page comment's files, the read routes, the page file-name search, "Allow this file" with its refusals and the trigger's, the re-check's outcomes, the audit chain), `tests/integration/search-definer.test.ts` (the page function's catalogue and two workspaces), the permission matrix's rows, `tests/unit/canvas/` and `tests/unit/pages/projection.test.ts` (the asset, the image shape and node, a foreign id dropped), `tests/rendered/page-attachments.test.tsx` and `tests/e2e/page-attachments.spec.ts`.

## Deploy

`docs/deployment.md`, "Files", "The file bucket" and "ClamAV": the `islestone-uploads` staging volume on the app and the worker, `islestone-clamav` (1.5 GB, concurrent reload off; the stack's ceiling 6 GB), and the operator's one-time bucket setup.
