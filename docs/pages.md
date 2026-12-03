# Pages

Sub-phase 4.1 (`docs/porting/maps/4.1.md`; ADR 0015; ADR 0006 "Page words of sub-phase 4.1"; owner decisions 338 to 374). This page describes what is built. **4.1a, 4.1b and 4.1c are built**: pages and the tree, their routes, the purge and the rebalance, the `pages` permission domain, title search, Workspace pages, a project's Pages and a page's own view (4.1a); the collaborative editor over the collaboration server, with the shared schema, its projections and the Pages sidebar entry (4.1b; the server is [`docs/collaboration.md`](collaboration.md)); and mentions, embeds and links: person mentions attributed by client id, `PAGE_MENTIONED` and its email, page watchers, work-item chips and embeds with their read, "Mentioned in pages", an item's page link, "Create work item" from a line or a selection and page links (4.1c; "Mentions, embeds and links" below). Comments (4.1d), versions and export (4.1e), search over bodies and comments (4.1f) and rich text in work items (4.1g) are not built.

"Page" is the word (ADR 0006): never Doc, Document, Wiki, Note or Article. A workspace's own pages are "Workspace pages"; a project's are its "Pages". There is no "space".

## Two kinds of tree, one table (decision 341)

A page is in a project's tree (`Page.projectId` set) or the workspace's (`projectId` NULL), under a parent in the **same** tree (`parentId`; NULL at the top level), ordered among its siblings by hand. Pages nest at most ten levels: a top-level page is level 1.

`prisma/schema/pages.prisma`; migration `20261230120000_pages`:

| Column | What it holds |
|---|---|
| `title` | Plaintext, sanitised (`sanitizePlainText`), 1..200 characters (CHECK `Page_title_length`, decision 343): the tree, the breadcrumb, notifications and search read it without opening the content. |
| `sortKey` | A fractional index among its siblings (ADR 0002 §5), `COLLATE "C"`, computed by the server from "after X, before Y" under the page-tree lock. A sort key change does not bump the version. |
| `version` | The row's title and placement, never the body: a rename names it (`If-Match`). |
| `parentId` | `(parentId, tenantId)` → `Page(id, tenantId)`, NO ACTION **DEFERRABLE INITIALLY DEFERRED**, like the work-item parent link, so a subtree move or a purge is one transaction. Never its own parent (CHECK). |
| `projectId` | `(projectId, tenantId)` → `Project`, cascading with the project's purge. |
| `deletedAt`, `deletedByUserId`, `deletionId` | Soft delete in groups (both or neither, CHECK `Page_deletion_group`). |
| `contentUpdatedAt` | Set by the collaboration server's store path on every store; NULL while the page was never edited. |
| `createdByUserId` | An actor stamp, no key (a page outlives its creator's membership). |

**Same tree, always.** A composite key cannot carry a nullable scope column, so the deferred constraint trigger `page_same_scope` checks every inserted or re-parented row at commit: its parent's `projectId` equals its own, and so does every child's. The usecases check the same first; the trigger is the backstop for any writer.

**The live tree reads** spell their predicates as two partial indexes do (Prisma cannot declare either; the drift check ignores them): `Page_live_project_tree` on `(tenantId, projectId, parentId, sortKey) WHERE deletedAt IS NULL AND projectId IS NOT NULL`, and `Page_live_workspace_tree` on `(tenantId, parentId, sortKey) WHERE deletedAt IS NULL AND projectId IS NULL`.

`PageContent` is a page's content row: the encoded Yjs state as base64 text (`state`, decision 346), its ProseMirror JSON projection (`contentJson`) and its text projection (`plainText`), each in the encryption manifest, with `schemaRevision` (the `PAGE_SCHEMA_REVISION` the projections were built with; 0: nothing projected yet) and `stateBytes`. A create writes it empty in the same transaction; only the collaboration server's store path writes it (`PageContentRepository.store`, `docs/collaboration.md`, "The store path"). It has its own `id` because the key-rotation sweeps page every manifest table by `id`. `app_user` holds no DELETE on it: a content row goes with its page's cascade.

Both tables are tenant tables with the standard policies; `app_user` holds DELETE on `Page` for the purge alone.

## The tree lock and the write queue

Every write that changes a tree (a create, a move, a reorder, a delete, a restore, a purge pass, a rebalance) first waits its workspace's turn in the process (`inPageTreeQueue`, the one queue implementation of decision 254, one at a time per workspace), then takes `lockPageTree(tenantId)` (`pg_advisory_xact_lock(hashtext('page-tree:' || tenantId))`) as its transaction's first statement, then locks the page rows it changes in id order (`PageRepository.lockForWrite`, decision 173). `lockPageTree` throws outside the queue. One lock serves both kinds of tree: a move between trees changes both. A rename takes no tree lock: it is a versioned write of one row.

The rules (`src/app-layer/domain/page-tree.ts`, pure): a move under the page itself or a page below it is 409 `PAGE_WOULD_CYCLE`; past ten levels 409 `PAGE_TOO_DEEP`. Deleted pages count, so a restore can never break either rule. The walks (`PageRepository.chainUp`, `subtree`) are depth-capped, path-guarded recursive statements.

## Visibility (decision 342)

A page is never narrower than its tree. A project page is readable exactly when its project is visible (`visibleProjects`: every role but Guest) and live; a workspace page by every holder of `pages.view`. A page in an invisible or deleted project, and a deleted page, is a 404 (`PAGE_NOT_FOUND`), never a 403. An archived project's pages are readable and take no write: 409 `PROJECT_ARCHIVED` for a create, rename, move into or out of it, delete or restore. Per-page restriction waits for 8.4's grants.

## Create, rename, move

- **Create** (`POST /pages`, `pages.create`): a tree (`projectId`, or `null` for the workspace's), an optional live parent in that tree (else 404 `PARENT_NOT_FOUND`) that a subpage still fits under, a place (`afterId` or `beforeId` a live sibling, else 400 `PLACEMENT_NOT_SIBLING`; last by default) and a title ("Untitled" when empty). Audited `PAGE_CREATED`.
- **Rename** (`PATCH /pages/:id { title }`, `pages.edit`): `If-Match` required (428 without it); a stale version is 409 `VERSION_CONFLICT` with the current row. Audited `PAGE_RENAMED` with the old and new title (titles are plaintext, named as work-item titles are).
- **Move** (`POST /pages/:id/move { projectId, parentId, afterId?, beforeId? }`, `pages.edit`, `If-Match` optional): to a new parent and a place, in the page's own tree or another (a project to the workspace, the workspace to a project, one project to another). The page's whole subtree, **deleted rows included**, takes the new tree in one transaction, so every row stays in its parent's tree and a later restore lands in the right one. Moving up or down among siblings is the same call naming the neighbour. Audited `PAGE_MOVED` with both parents and trees; open editors on the moved pages re-check their access.

## Delete, restore and the purge (decision 344)

- **Delete** (`DELETE /pages/:id`, `pages.delete`, through the undo toast in the browser): the page and its live subtree, under one new `deletionId`; audited `PAGE_DELETED`. After the commit, `page` notices close every open editor on them (`docs/collaboration.md`). There is no page archive: an archived project makes its pages read-only.
- **Restore** (`POST /pages/:id/restore`, `pages.delete`): only through the group's root (409 `DELETED_WITH_PARENT`, naming the root), only under a live parent (409 `PARENT_DELETED`) in a live, unarchived project. A root whose kept sort key a live sibling now holds comes back right after that sibling. Audited `PAGE_RESTORED`.
- **The Deleted list** (`GET /pages/deleted?scope=workspace|projectId=`, `pages.delete`): each deleted group's root in one tree, newest first, with the group's size.
- **The purge** is the nightly `page-purge` (02:50 UTC): groups deleted more than `PAGE_PURGE_DAYS` (30) ago, under the tree lock, whole groups only, rows locked in id order, content cascading; one counts-only `PAGES_PURGED` per workspace, never a title. A page's descendants that are not in its group were all deleted before it (a delete takes the live subtree), so an older group always goes first.
- **The rebalance** is the nightly `page-sortkey-rebalance` (03:55 UTC): a sibling group with a sort key past 64 characters is rewritten in order, deleted rows keeping their place, in one statement, under the tree lock.

## Title search (decision 347's titles)

`GET /pages/search?q=` (`pages.view`; optionally one tree) answers live pages whose title holds the query or all its words, best first: the SECURITY DEFINER function `search_page_titles` (decision 245's pattern: owned by `app_search_definer`, the workspace from `app.tenant_id`, the page's `deletedAt` and its tree in its own `WHERE` — a workspace page, or a page of a live, unarchived, visible project — bounded to 100, ids and ranks only) on the GIN indexes `Page_search_title_trgm` and `Page_search_title_fts`, then the rows by id under row-level security. An archived project's pages are left out, as the item search leaves its items out. The move dialog's parent search reads it. The command palette's Pages group, with page bodies and comments, is 4.1f's (`PageSearchVector`, an ADR 0008 amendment).

## Keys (decision 339)

The `pages` domain replaced the unused `docs` domain ("Doc" is banned for a page, and a key is customer-facing): `pages.view`, `pages.create`, `pages.edit` (rename, move, reorder, the body since 4.1b; versions from 4.1e), `pages.comment` (4.1d), `pages.delete` (delete, restore, the Deleted list). Owners, Admins and Members hold all; Viewers `view`; a Guest nothing until 8.4 (decision 204). Stored custom roles' `docs` grants were rewritten to `pages` by migration `20261230120100_pages_permission_domain` (`view`, `create` and `edit` kept; `comment` and `delete` taken from `edit`); it queues one counts-only `CUSTOM_ROLES_DOMAIN_RENAMED` per workspace on the audit outbox, which the `audit-outbox-flush` drain appends to the hash chain within five minutes (a migration cannot compute the chain's hash).

Pages read what they offer from the server (`pageAffordances` in `src/app-layer/policies/page.policies.ts`: view, create, edit, delete, nothing but view in an archived project's tree); a component never checks a role or a key.

## Routes

| Route | Key | What |
|---|---|---|
| `GET /pages?scope=workspace\|projectId=&parentId=&after=` | `pages.view` | One parent's live children in order, 200 at a time (`nextAfter`), each with its live subpages counted |
| `POST /pages` | `pages.create` | Create a page |
| `GET /pages/search?q=` | `pages.view` | Pages by title |
| `GET /pages/deleted?scope=workspace\|projectId=` | `pages.delete` | A tree's Deleted list |
| `GET /pages/:id` | `pages.view` | The page, its tree, its ancestors (one statement), its level, its first subpages, `affordances` |
| `PATCH /pages/:id` | `pages.edit` | Rename (`If-Match` required) |
| `DELETE /pages/:id` | `pages.delete` | Delete with its subtree |
| `POST /pages/:id/move` | `pages.edit` | Move with its subtree |
| `POST /pages/:id/restore` | `pages.delete` | Restore a group through its root |
| `POST /pages/:id/collaboration-token` | `pages.view` | A 60-second collaboration token: `write` with `pages.edit` in a writable tree, else `read` (4.1b) |
| `GET /pages/refs?ids=` | `pages.view` | Page links' chips: each id's current title, or `access: 'none'` (at most 100; 4.1c) |
| `GET /pages/:id/mentions` | `pages.view` | The people the page's body has recorded as mentioned: the person chips' authority (4.1c) |
| `GET`/`PUT`/`DELETE /pages/:id/watch` | `pages.view` | Whether the caller watches the page and how many do; watch; stop watching (4.1c) |
| `GET /work-items/refs?ids=` | `work_items.view` | Work-item chips and embeds: key, title, state, assignee, due date and review mark, or `access: 'none'` (at most 100; 4.1c) |
| `GET /work-items/:id/pages` | `work_items.view` | "Mentioned in pages": the pages the caller may read that name the item (at most 50; 4.1c) |

Every route is a literal `requirePermission` with a rule in `route-permissions.ts` and a row in the permission matrix (`tests/integration/permission-matrix/`, root `pages`). The usecases are `src/app-layer/usecases/page.ts`, the repository `PageRepository`.

## The pages (4.1a)

- **Workspace pages** (`/t/<slug>/pages`, a main page) and **a project's Pages** (`/t/<slug>/projects/<KEY>/pages`, reached from the project page's "Pages" link for a reader of pages): the tree's top level; each row links to its page, expands to its subpages (read when opened, a page at a time with "Load more"), and offers "New subpage", "Rename", "Move…", "Up", "Down" and "Delete" where the server offered them; "New page"; and, for a holder of `pages.delete`, the Deleted list with "Restore".
- **A page** (`/t/<slug>/pages/<id>`, whichever its tree, so a move keeps its address): the breadcrumb from its tree through its ancestors, the header's actions, the body (the editor, below) and its subpages.
- **The Pages sidebar entry** (`PAGES_IN_SIDEBAR` in `nav-config.ts`), for a holder of `pages.view`; built in 4.1a, turned on by 4.1b.

Components are `src/components/pages/` (the data hook `use-pages.ts`, whose delete goes through the undo toast and is in `SITE_CONTRACTS`); the server reads `src/lib/server/page-pages.server.ts`; client-safe shapes `src/lib/pages/types.ts`. Copy is `pages.*`.

## The schema and its projections (4.1b; decisions 345 and 351)

`src/lib/pages/schema.ts` (client-safe) is the one list of Tiptap extensions that defines what a page may hold; the editor and the collaboration server both build from it, so a node the browser can write is a node the server can project, and nothing else is. Tiptap's API comes through `@tiptap/react`, never `@tiptap/core` (ADR 0001 D3's note; `tests/guards/tiptap-through-react.test.ts`).

- **Page blocks** (decision 351): paragraphs; headings 1 to 3; bullet and numbered lists; quote; a plain code block (no language); divider; table; hard break; the marks bold, italic, strike, inline code and link; **toggles** (Tiptap's `details`, `detailsSummary` and `detailsContent`, `persist: false`: whether one is open is the reader's own view, never stored); **callouts** (Islestone's `callout` node, block content under a `tone` of `info`, `success`, `warning` or `danger`; an unknown tone reads as `info`); and a **table of contents** (Islestone's `tableOfContents` node, with no content: its list is computed from the headings each time it is drawn, never stored). Headings carry the `id` and `data-toc-id` the table-of-contents extension gives them (its extension renamed `headingAnchors`, so it does not collide with the node's name). No images (4.4), external embeds, checkbox lists (decision 352) or underline.
- **References** (4.1c; decisions 353 and 354; ADR 0005 §6.3): `personMention`, `workItemMention` (inline), `workItemEmbed` (a block) and `pageLink` (inline), each an atom storing `id` and nothing else, so a chip always shows the current name, key, title or state under the reader's visibility. Their plain text is empty: no person's name or item title reaches `plainText` (ADR 0008).
- **Item text**: the subset descriptions and comments take from 4.1d and 4.1g: no table, toggle, callout, table of contents, work-item chip, embed or page link; person mentions, yes.
- **Links** keep only `http`, `https`, `mailto` and `tel` URLs and same-origin paths (`isAllowedPageUri`, the sanitiser's schemes): the link extension asks it when it renders, parses, pastes and autolinks.
- **`PAGE_SCHEMA_REVISION`** (2 since 4.1c, which added the reference nodes; 1 was 4.1b's) changes with any change to the node set; the projections record the revision they were built with. Adding nodes needed no transform of stored states.

`src/lib/pages/projection.ts` builds `contentJson` and `plainText` from a state on the server: the fragment read without a schema, then walked against the page schema, dropping and counting unknown nodes (with their text), marks and attributes, refused links and nesting past 48 levels, then built and checked over the schema; a structure the schema refuses produces no projection.

## The editor (4.1b; decisions 351, 352 and 363)

A page's body is `src/components/pages/editor/`: `PageBody` (the connection and its status line, the editor loaded with `next/dynamic`, `ssr: false`, behind an error boundary), `use-page-collaboration.ts` (mints the token, opens Hocuspocus's provider on the collaboration server, sends a fresh token every 45 seconds, follows the access the server grants and its downgrades), and `PageEditor` with `EditorToolbar`, copied and adapted from inflect-compliance's `RichTextEditor.tsx` (decision 366, `PROVENANCE.md`): bound to the page's Yjs document, never given content; the shared schema plus Collaboration, named carets and the placeholder.

- **The slash menu** (`slash-menu.ts`, in-house on `@tiptap/suggestion`): `/` at a line's start or after a space lists the blocks above and 4.1c's "Work item", "Mention work item", "Link to page", "Mention person" and "Create work item", filtered by label and keyword, chosen with the arrows and Enter or the pointer, closed with Escape, by the editor's own key handling. The work-item and person entries are offered to a reader of work items, "Create work item" only where the server says the reader may create them.
- **The toolbar** (for a writer only): bold, italic, strike, inline code, headings 1 to 3, the lists, quote, code block, divider, table, toggle, callout (and its tone while inside one) and link.
- **What it says**: connecting, offline (changes kept and sent on reconnect), read only, no longer allowed (the page was deleted or the person lost access), or past its 4 MB.
- Copy is `pages.editor.*`.

## Mentions, embeds and links (4.1c; decisions 352 to 354 and 364)

What a page names is stored as ids; what a reader sees is read under their visibility each time (`src/components/pages/editor/references.tsx`, fed by `ReferenceProvider`, which reads every id the document names on each change).

- **Work-item chips and embeds** (decision 353). Typing a known key (`ISL-123`, decision 131's grammar through `keyBeforeCaret` in `src/app-layer/domain/mention.ts`) and a space turns it into a chip once `GET /work-items/by-key/:key` resolves it for the reader (`WorkItemKeyChips`); a key the reader cannot see stays text. "Work item" (an embed) and "Mention work item" pick an item with the shared `WorkItemPicker`. A chip shows the key and title, an embed also the state, assignee, due date and review mark, read by `GET /work-items/refs` (`useWorkItemRefs`, registered with `work-item-cache.ts`, so a write of a named item in this tab re-reads it; other tabs on focus until 4.3); a missing, deleted or invisible item reads "No access" alike. A reader of pages who reads no work items reads nothing of them: every work-item reference reads "No access" and the item and person entries are not offered.
- **"Mentioned in pages"** (decision 353). On each store the collaboration server replaces the page's `PageItemMention` rows (`PageItemMentionRepository.replaceForPage`, the ids the validated projection names, `firstSeenAt` kept) in the store's transaction; the page and the item cascade. The item detail's Links tab lists the live pages the caller may read that name it, newest first, at most 50 (`GET /work-items/:id/pages`; empty for a caller without `pages.view`). Nothing is notified when an item is named.
- **"Create work item"** (decision 352) opens the normal create dialog (`NewWorkItemModal`, under the page's view configuration) with the line's text as the title and puts the new item's chip in the line's place; it is offered where the server says the reader may create work items (`pagePageContext`'s `work.createItems`, `mayCreateWorkItems`). **From a selection** (decision 446): the toolbar's "Create work item from selection" takes the selected text of one block as the title (`workItemFromSelection` in `slash-menu.ts`), makes the slash command's own request, so it opens the same dialog and leaves the same `workItemMention` chip in the selection's place. It is offered only in an editable editor and only where `work.createItems` holds; a selection across blocks (two paragraphs, table cells, the whole document) or holding no text is refused with a sentence (a toast) and opens nothing.
- **Page links**: "Link to page" picks a page by title (`GET /pages/search`); the chip shows the page's current title (`GET /pages/refs`), or "No access". From an item, "Link a page" on the Links panel writes a `WorkItemLink` of type `PAGE` whose location is the page's id (`addPageLink` in `work-item-collab.ts`: the caller must read the page, else 404; no title stored; a page linked twice is one link), shown with the page's current title or "No access".
- **Person mentions** (decision 354). `@` opens the people a mention may name (the pickers' roster, `GET /users/assignable`; `PersonSuggestion`), and choosing one inserts a `personMention`. The collaboration server records each new mention node as the write of the person whose Yjs client inserted it ([`docs/collaboration.md`](collaboration.md), "Client ids and attribution"), through `recordPageMentionsInTx` (`src/app-layer/usecases/page-mention.ts`) in the store's transaction: the author must be an ACTIVE member who edits pages and reads this one; each person named is recorded only when they are an ACTIVE member with `pages.view` who may read the page (2.7d's rules for a page). A `Mention` row carries `pageId` (`commentId` NULL for the body), one per page and person. The newly mentioned (never the author) watch the page; `PAGE_MENTIONED` is audited as the author, with ids; rows of people the page no longer names are removed, audited `PAGE_MENTIONS_REMOVED` as the system user. After the commit each new person gets the `PAGE_MENTIONED` bell and, by preference, an immediate email naming who and which page ([`docs/notifications.md`](notifications.md), "Page mentions (4.1c)"). **The rows are the authority**, as 2.7d's are: a person chip is drawn only for someone the page has recorded (`GET /pages/:id/mentions`, read again a few seconds after a new mention is typed, since a store follows an edit by two to ten seconds); anyone else reads as plain text, and an id the roster does not hold as "@Unknown person".
- **Watching a page** (decision 364). `PageWatcher` (the membership cascading). The creator watches the pages they create (and every live page's creator who was an ACTIVE member when 4.1c's migration ran); a mentioned person is made a watcher; anyone who may read the page watches or stops from the page's header ("Watch" / "Stop watching", a plain toggle), audited `PAGE_WATCHER_ADDED` / `PAGE_WATCHER_REMOVED`. Watching rings nothing yet: 4.1d's comments ring the watchers.

- **Loaded on demand** (decision 481). The page's editor and what its references read (`editor/PageEditorWithReferences.tsx`: the view configuration's `WorkConfigProvider`, the roster, the key resolver, and `usePageRefs` / `usePageMentions` in `editor/use-page-references.ts`) come in through `PageBody`'s `next/dynamic` import, behind its skeleton and error boundary; the item detail's "Link a page" and "Mentioned in pages" (`work-items/detail/page-panels.tsx`) come in through `React.lazy` (`detail/lazy-page-panels.tsx`), each with a placeholder while it loads and an error boundary that says "The page links could not load". So a page's first load carries no work-item cache and no work-item route's first load carries the page reads. `React.lazy`, not `next/dynamic`, on the item side: the panels render safely on the server, and `next/dynamic`'s runtime would add about 1 KB of gzip to routes that do not already carry it.

Copy is `pages.editor.refs.*`, `pages.editor.slash.*`, `pages.editor.createFromSelection` and `createFromSelectionRefused.*`, `pages.editor.people.*`, `pages.watch.*` and `workItems.detail.linkPage`, `searchPages`, `pageNoAccess`, `mentionedInPages` and `pagePanelFailed`.

## Performance

Page joined the plan checks' guarded tables (no sequential scan) once the scale seed held pages: about 1,100 at 10k and 10,200 at 100k, nested up to five deep, with a few deleted leaves and every page's empty content row (`scripts/seed-scale/pages.ts`). Plan checks: a tree's top level (a project's and the workspace's), a page's subpages, the breadcrumb, a subtree, the Deleted list and the title search; statements per request: a page (budget 7) and a tree's top level (5). Every page budget was set by estimate, not measured, when 4.1a landed (`docs/performance.md`). 4.1c's reads by id (`WorkItemRepository.refsByIds`, `PageRepository.refsByIds`, the digest's `PageRepository.liveForDigest`) are exempt from the plan checks with their reasons; "Mentioned in pages" (`PageItemMentionRepository.pagesNaming`) is not plan-checked because the scale seed holds no `PageItemMention` rows yet. Decision 447 keeps both so until issue #137 seeds page references at scale and adds the plan check, before 4.1 closes.

**First load** (decision 481). 4.1c first grew a page's first load by 8,823 gzip bytes and every route with the work-item detail by 1,613 to 3,031, more than the 1 KB `scripts/first-load-js.mjs` allows; the owner decided to shrink first, then re-record. With the editor's references and the item's page panels loaded on demand ("Mentions, embeds and links", "Loaded on demand"), a page's first load is 190 gzip bytes under the earlier record, and what remains is the Links panel's page-link rows, `addPageLink` and the lazy panels' loaders in the shared work-item code: 1,307 gzip bytes on an item's page and 553 to 742 on My Work, Work items, a project, a cycle, a milestone and Workload. That was recorded in `scripts/first-load-js.json` (its `$comment` says why); the 1 KB rule holds from that record on.
