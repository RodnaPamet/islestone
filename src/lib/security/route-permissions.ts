/**
 * Route → permission map for the API surface.
 *
 * Copied from inflect-compliance `src/lib/security/route-permissions.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e: the mechanism (`HttpMethod`,
 * `RoutePermissionRule`, the `T` prefix, `resolveRoutePermission`,
 * `isRouteCovered`) unchanged, and the rules cut to the routes Islestone has
 * (docs/porting/maps/1.4.md, section D).
 *
 * The map is the single declarative source of truth for "which
 * `PermissionKey` does this URL require?" — it lets us:
 *
 *   1. Roll the `requirePermission(...)` middleware across handlers
 *      without duplicating the policy in twelve different files.
 *   2. Guard against a new sensitive route shipping unprotected: the
 *      coverage test in `tests/guards/api-permission-coverage.test.ts`
 *      walks `src/app/api/**\/route.ts` and verifies every in-scope
 *      route has a matching rule AND uses `requirePermission(...)` in
 *      its handler.
 *   3. Surface the policy in code review: a PR that touches an admin
 *      route is forced to update this map, which a reviewer can read
 *      in isolation without context-switching across handler files.
 *
 * Adding or moving an admin/privileged route:
 *   - Add a rule below covering the path + methods.
 *   - Wire `requirePermission(<key>, …)` into the route handler.
 *   - Run `npx jest tests/guards/api-permission-coverage.test.ts`
 *     to verify the rollout is complete.
 *
 * This file is intentionally narrow in scope. It only enumerates
 * privileged routes (admin, member management, security settings).
 * Ordinary tenant routes authorise through the usecase-layer policy
 * helpers (`assertCanRead/Write/Admin`). Later sub-phases add their own
 * rules: API keys (5.2), integrations (5.x), billing (8.1), key rotation
 * (1.5), automations (5.1), notification settings (1.6), SSO and SCIM
 * (8.3). First match wins, so a specific rule sits above its catch-all.
 */

import type { PermissionKey, PermissionMode } from './permission-middleware';

// ─── Rule shape ─────────────────────────────────────────────────────

/**
 * Closed set of HTTP methods a rule may gate. Template-literal union
 * enforces at compile time that every rule uses the canonical
 * uppercase form — the hot path at line ~210 does a direct
 * `includes` with no per-call normalisation.
 */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RoutePermissionRule {
    /**
     * Regex matched against `req.nextUrl.pathname`. Use `\/[^/]+\/` for
     * a single dynamic segment (so trailing slashes / query strings
     * don't accidentally match).
     */
    path: RegExp;
    /**
     * HTTP methods this rule covers. Omit to apply to every method.
     * MUST be uppercase — the compile-time `HttpMethod` union enforces.
     */
    methods?: readonly HttpMethod[];
    /**
     * Permission key(s) required to call the route.
     */
    permission: PermissionKey | readonly PermissionKey[];
    /**
     * All-of vs any-of when multiple keys. Defaults to `'all'`.
     */
    mode?: PermissionMode;
    /**
     * Short human-readable rationale. Required so a reviewer can sanity-
     * check the policy at a glance — `'admin.scim'` on the SCIM route is
     * obvious; rules that combine keys or carve exceptions are not.
     */
    note: string;
}

// ─── Tenant route prefix ────────────────────────────────────────────

/**
 * Shared prefix for every tenant-scoped API path. Centralised so a
 * future rename (`/api/t/` → `/api/tenants/`) updates one place.
 */
const T = String.raw`\/api\/t\/[^/]+`;

// ─── The map ────────────────────────────────────────────────────────

export const ROUTE_PERMISSIONS: readonly RoutePermissionRule[] = [
    // ── Member management ────────────────────────────────────────────
    {
        path: new RegExp(`^${T}\\/admin\\/members(\\/.*)?$`),
        permission: 'admin.members',
        note:
            'Listing members, editing role, deactivating, removing — ' +
            'changes who can access the tenant and at what level.',
    },

    // ── Session management ───────────────────────────────────────────
    {
        path: new RegExp(`^${T}\\/admin\\/sessions(\\/.*)?$`),
        permission: 'admin.members',
        note:
            'Listing + revoking active user sessions for the tenant. ' +
            'Treated as a member-management action since it controls ' +
            'who currently has live access.',
    },

    // ── Custom roles ─────────────────────────────────────────────────
    {
        path: new RegExp(`^${T}\\/admin\\/roles(\\/.*)?$`),
        permission: 'admin.manage',
        note:
            'Creating / editing / deleting custom roles. Falls under ' +
            "admin.manage — there's no separate `admin.roles` key.",
    },

    // ── Tenant-wide settings ─────────────────────────────────────────
    {
        path: new RegExp(`^${T}\\/admin\\/settings(\\/.*)?$`),
        permission: 'admin.manage',
        note: 'Tenant settings (name, slug, defaults).',
    },

    // ── Security settings ────────────────────────────────────────────
    {
        path: new RegExp(`^${T}\\/admin\\/security-settings$`),
        permission: 'admin.manage',
        note:
            'Reading and writing the tenant security configuration — the ' +
            'sign-in session age limit and concurrent-session cap, and the ' +
            'MFA fail-closed switch.',
    },

    // ── Security session-management bulk routes ──────────────────────
    {
        path: new RegExp(`^${T}\\/security\\/sessions\\/(revoke-all|revoke-user)$`),
        permission: 'admin.members',
        note:
            'Admin-driven session revocation for the whole tenant or a ' +
            'specific colleague — same surface as /admin/sessions; ' +
            'gated under admin.members for consistency.',
    },

    // ── Tenant MFA policy (PUT only; GET is open) ────────────────────
    // Only the PUT method is mapped here. The GET handler in the same
    // file is intentionally unprotected by `requirePermission` — any
    // tenant member can read the current MFA posture from the security
    // settings page. The methods array enforces the asymmetry.
    {
        path: new RegExp(`^${T}\\/security\\/mfa\\/policy$`),
        methods: ['PUT'],
        permission: 'admin.manage',
        note:
            'Mutating the tenant MFA policy is admin-only; the GET ' +
            'sibling stays open so the settings UI can render for ' +
            'every tenant member.',
    },

    // ── Tenant invite management ─────────────────────────────────────
    {
        path: new RegExp(`^${T}\\/admin\\/invites(\\/.*)?$`),
        permission: 'admin.members',
        note:
            'Creating, listing, and revoking pending tenant invites. ' +
            'Changes who can join the tenant — gated under admin.members.',
    },

    // ── Notification settings (sub-phase 1.6) ────────────────────────
    // Outside `/api/t/:slug/admin/`, so the edge admin gate never applies:
    // these rules are the route-level gate, with `assertCanAdmin` behind
    // them in the usecase.
    {
        path: new RegExp(`^${T}\\/notification-settings$`),
        methods: ['GET', 'PUT'],
        permission: 'admin.manage',
        note:
            "The workspace's email sender, BCC mailbox and email switch, and " +
            'its in-app mute list — read and written only by the OWNER + ADMIN ' +
            "set the usecase's assertCanAdmin admits.",
    },
    {
        path: new RegExp(`^${T}\\/notification-settings\\/run-job$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: 'Drains this workspace\'s email outbox now (OWNER + ADMIN).',
    },

    // ── Master-KEK rotation (sub-phase 1.5b) ─────────────────────────
    {
        path: new RegExp(`^${T}\\/admin\\/key-rotation(\\/.*)?$`),
        permission: 'admin.tenant_lifecycle',
        note:
            'Re-wraps the workspace DEK + re-encrypts v1 ciphertexts ' +
            'after the operator stages a new DATA_ENCRYPTION_KEY. ' +
            'OWNER-only, the same key as the DEK rotation (owner decision, ' +
            '2026-11-19; inflect-compliance gated it at admin.manage).',
    },

    // ── Per-workspace DEK rotation (sub-phase 1.5b) ──────────────────
    {
        path: new RegExp(`^${T}\\/admin\\/tenant-dek-rotation(\\/.*)?$`),
        permission: 'admin.tenant_lifecycle',
        note:
            'Generates a fresh per-workspace DEK + sweeps every v2 ' +
            'ciphertext under the new key. Response to a per-workspace ' +
            'compromise — destructive on the timeline that matters ' +
            'and OWNER-only per the role model (src/lib/permissions.ts).',
    },

    // ── Search index rebuild (sub-phase 2.7f) ────────────────────────
    {
        path: new RegExp(`^${T}\\/admin\\/search-index\\/rebuild$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note:
            'Forces a rebuild of this workspace\'s search vectors (ADR 0008), ' +
            'audited and run by the worker as the caller (OWNER + ADMIN).',
    },

    // ── Rich-text conversion (sub-phase 4.1g) ───────────────────────
    {
        path: new RegExp(`^${T}\\/admin\\/rich-text-conversion$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note:
            'Converts this workspace\'s stored descriptions and comments to rich ' +
            'text now (decisions 370 and 373), audited and run by the worker as ' +
            'the caller (OWNER + ADMIN).',
    },

    // ── Work items and their configuration (sub-phases 2.1–2.2) ─────
    // Every route under work-items, teams, projects, work-item-types and
    // labels; a specific path sits above its one-segment catch-all.
    {
        path: new RegExp(`^${T}\\/work-items$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: 'The work-item list; project visibility narrows it in the repository.',
    },
    {
        path: new RegExp(`^${T}\\/work-items$`),
        methods: ['POST'],
        permission: 'work_items.create',
        note: 'Create a work item (also a sub-item, with parentId).',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/deleted$`),
        methods: ['GET'],
        permission: 'work_items.delete',
        note: 'The Deleted view is the restore surface: the key restore takes.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/metrics$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: 'Counts over visible projects only.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/timeline$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note:
            'The timeline (3.1b): the list\'s filters, at most 5,000 items, their blocks relations, ' +
            'calendars and the engine\'s answer; project visibility narrows every read.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/calendar$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note:
            'The calendar view (3.3a): the list\'s filters, the items due in a window of at most 62 days (at most 2,000), ' +
            'cycles (cycles.view) and milestones (projects.view) named as omitted when not held; project visibility narrows every read.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/by-key\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: 'Key lookup (current prefix, retired prefix, alias).',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/refs$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "A page's work-item chips (4.1c, decision 353): at most 100 ids in one statement, an invisible, deleted or missing item alike 'No access'.",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/rows$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "The rows read (4.3a, decision 430): the list rows of at most 100 changed items in one statement, an invisible, deleted or missing item alike 'none'.",
    },
    {
        path: new RegExp(`^${T}\\/search$`),
        methods: ['GET'],
        permission: 'projects.view',
        note:
            'Workspace search (2.7b): work-item titles and keys, project names. ' +
            'Project visibility narrows both reads; work items are skipped without work_items.view.',
    },
    {
        path: new RegExp(`^${T}\\/search\\/files$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "The palette's file hits (4.4b, decision 452): work items by an attachment's name, for a caller who reads work items.",
    },
    {
        path: new RegExp(`^${T}\\/search\\/pages$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "The palette's Pages group (4.1f, decision 347): titles, bodies and page comments in the trees the caller reads.",
    },
    {
        path: new RegExp(`^${T}\\/search\\/page-files$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "The palette's page hits by a file's name (4.4c, decision 452): pages by a listed attachment's name, their own or a page comment's.",
    },
    {
        path: new RegExp(`^${T}\\/users\\/assignable$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: 'The active-member roster the work-item pickers read (assignee, watchers).',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/bulk\\/assign$`),
        methods: ['POST'],
        permission: 'work_items.assign',
        note: 'Bulk assign: the assign key, as the single assign.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/bulk\\/(state|due)$`),
        methods: ['POST'],
        permission: 'work_items.edit',
        note: 'Bulk state and due-date changes.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/bulk\\/dates$`),
        methods: ['POST'],
        permission: 'work_items.edit',
        note: 'A change of dates from the timeline with the items it pushes later (3.1c, decision 194).',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/bulk\\/delete$`),
        methods: ['POST'],
        permission: 'work_items.delete',
        note: 'Bulk soft delete: the delete key equals the usecase assert, so a refusal is audited.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: 'Read one work item in a visible project.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+$`),
        methods: ['PATCH'],
        permission: 'work_items.edit',
        note: 'Edit a work item (If-Match for title and description).',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'work_items.delete',
        note: 'Soft-delete a work item and its sub-items.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/(state|move)$`),
        methods: ['POST'],
        permission: 'work_items.edit',
        note: 'Change the state; reorder, re-parent or move to another project.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/assign$`),
        methods: ['POST'],
        permission: 'work_items.assign',
        note: 'Assign a work item to a member, or clear its assignee.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/restore$`),
        methods: ['POST'],
        permission: 'work_items.delete',
        note: 'Restore: the key equals the DELETE it undoes.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/(activity|sub-items)$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: 'Activity and sub-items of a visible item.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/comments$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: 'List the comments of a visible work item.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/comments$`),
        methods: ['POST'],
        permission: 'work_items.comment',
        note: 'Add a comment to a work item (the comment key, not edit).',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/comments\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'work_items.comment',
        note: 'Edit (author only) or delete (author, or an admin moderating) a comment; the usecase decides and audits the refusal.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/comments\\/[^\\/]+\\/attachments\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'work_items.comment',
        note: "Remove one of a comment's files: its author only, never the marked answer's (4.4b, decisions 53 and 113).",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/attachments$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "A visible item's own attachments and whether the caller may attach (4.4b).",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/attachments\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'work_items.edit',
        note: "Remove one of an item's own attachments: soft, purged later (4.4b).",
    },
    {
        path: new RegExp(`^${T}\\/uploads$`),
        methods: ['POST'],
        permission: 'work_items.view',
        note: "Start an upload (tus creation, 4.4b): the usecase asks the parent's own write key, work_items.edit or work_items.comment.",
    },
    {
        path: new RegExp(`^${T}\\/uploads\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'work_items.view',
        note: "An upload's chunks and stop (tus, 4.4b): the caller's own upload only, anyone else's a 404.",
    },
    {
        path: new RegExp(`^${T}\\/files\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "Download, preview or thumbnail of an available attachment whose parent the caller reads (4.4b, decisions 455 to 459).",
    },
    {
        path: new RegExp(`^${T}\\/files\\/[^\\/]+\\/content$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "The local store's download behind a five-minute token bound to the person and the attachment (4.4b).",
    },
    {
        path: new RegExp(`^${T}\\/files\\/[^\\/]+\\/allow$`),
        methods: ['POST'],
        permission: 'admin.tenant_lifecycle',
        note: '"Allow this file" (4.4c, decisions 462 and 520): an Owner lifts a hold with a reason; audited before the write.',
    },
    {
        path: new RegExp(`^${T}\\/files\\/[^\\/]+\\/recheck$`),
        methods: ['POST'],
        permission: 'work_items.view',
        note: "Ask for a re-check of a held file whose parent the caller reads (4.4c, decision 462): a person's act.",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/uploads$`),
        methods: ['POST'],
        permission: 'pages.view',
        note: "Start an upload on a page (tus creation, 4.4c): the usecase asks pages.edit, or pages.comment for a comment's draft.",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/uploads\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'pages.view',
        note: "A page upload's chunks and stop (tus, 4.4c): the caller's own upload of that page only, anything else a 404.",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/attachments$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "A readable page's listed attachments and embedded images, and whether the caller may attach (4.4c).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/attachments\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'pages.edit',
        note: "Remove one of a page's own listed attachments: soft, purged later; never an embedded image (4.4c).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/comments\\/[^\\/]+\\/attachments\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'pages.comment',
        note: "Remove one of a page comment's files: its author only (4.4c, decision 53).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/files\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "Download, preview or thumbnail of an available file of a readable page: listed, embedded or a comment's (4.4c).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/files\\/[^\\/]+\\/content$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "The local store's download of a page's file behind a five-minute token (4.4c).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/files\\/[^\\/]+\\/allow$`),
        methods: ['POST'],
        permission: 'admin.tenant_lifecycle',
        note: "\"Allow this file\" for a page's held file (4.4c, decisions 462 and 520): an Owner, with a reason.",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/files\\/[^\\/]+\\/recheck$`),
        methods: ['POST'],
        permission: 'pages.view',
        note: "Ask for a re-check of a held file of a readable page (4.4c, decision 462): a person's act.",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/watchers$`),
        methods: ['GET', 'POST', 'DELETE'],
        permission: 'work_items.view',
        note: 'List watchers; the caller watches or stops watching.',
    },
    {
        // Above the per-member rule, which its path would also match.
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/watchers\\/recipient-list$`),
        methods: ['POST'],
        permission: 'work_items.edit',
        note: "Copy a recipient list's people onto the item's watchers (2.7e, decision 139): adding others is the edit key.",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/watchers\\/[^\\/]+$`),
        methods: ['POST', 'DELETE'],
        permission: 'work_items.edit',
        note: 'Add or remove ANOTHER member as a watcher: the split makes the refusal an audited denial.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/(links|relations)$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: 'List links or relations.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/(links|relations|labels)$`),
        methods: ['POST'],
        permission: 'work_items.edit',
        note: 'Add a link, relation or labels.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/(links|relations|labels)\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'work_items.edit',
        note: 'Remove a link, relation or label.',
    },
    {
        path: new RegExp(`^${T}\\/(teams|work-item-types|labels)$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: 'Read the work configuration.',
    },
    {
        path: new RegExp(`^${T}\\/(teams|work-item-types|labels)$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: 'Teams, types and labels are workspace settings under admin.manage (owner decision, 2026-11-19).',
    },
    {
        path: new RegExp(`^${T}\\/teams\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: 'Read a team and its workflow.',
    },
    {
        path: new RegExp(`^${T}\\/(teams|work-item-types|labels)\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'admin.manage',
        note: 'Change or delete a team, type or label.',
    },
    {
        path: new RegExp(`^${T}\\/teams\\/[^\\/]+\\/workflow-states$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: 'Read the workflow states of a team.',
    },
    {
        path: new RegExp(`^${T}\\/teams\\/[^\\/]+\\/workflow-states$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: 'Add a workflow state.',
    },
    {
        path: new RegExp(`^${T}\\/teams\\/[^\\/]+\\/workflow-states\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'admin.manage',
        note: 'Change or delete a workflow state.',
    },
    {
        path: new RegExp(`^${T}\\/projects$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: 'List the projects visible to the caller.',
    },
    {
        path: new RegExp(`^${T}\\/projects$`),
        methods: ['POST'],
        permission: 'projects.create',
        note: 'Create a project, with its key prefix (never reused).',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: 'Read a visible project.',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+$`),
        methods: ['PATCH'],
        permission: 'projects.edit',
        note: 'Rename or re-prefix a project.',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'projects.archive',
        note: 'Delete a project (soft): the archive key, the only destructive project key.',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/(archive|restore)$`),
        methods: ['POST'],
        permission: 'projects.archive',
        note: 'Archive, unarchive or restore a project.',
    },

    // ── Custom fields and saved views (sub-phase 2.4) ───────────────
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/custom-fields$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "A visible project's custom fields.",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/custom-fields$`),
        methods: ['POST'],
        permission: 'projects.edit',
        note: 'Define a custom field: a field is part of its project (map 2.4, open question 1).',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/custom-fields\\/[^\\/]+$`),
        methods: ['PATCH'],
        permission: 'projects.edit',
        note: 'Rename, reorder, archive or unarchive a custom field.',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/custom-fields\\/[^\\/]+\\/options$`),
        methods: ['POST'],
        permission: 'projects.edit',
        note: "Add an option to a select field.",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/custom-fields\\/[^\\/]+\\/options\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'projects.edit',
        note: 'Change, archive or delete an unused option.',
    },
    // ── Field sets (sub-phase 2.4b-b; owner decisions 108 and 112) ─────
    {
        path: new RegExp(`^${T}\\/work-item-types\\/[^\\/]+\\/fields$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "A type's built-in field rules.",
    },
    {
        path: new RegExp(`^${T}\\/work-item-types\\/[^\\/]+\\/fields$`),
        methods: ['PUT'],
        permission: 'admin.manage',
        note: "Set a built-in field's rule for a type: types are workspace settings (decision 112).",
    },
    // ── Working calendars (roadmap 3.1a; owner decisions 189 to 193) ──
    {
        path: new RegExp(`^${T}\\/working-calendar$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "The workspace's working calendar and which teams have their own.",
    },
    {
        path: new RegExp(`^${T}\\/working-calendar$`),
        methods: ['PUT'],
        permission: 'admin.manage',
        note: 'Working calendars are workspace settings under admin.manage (decision 193).',
    },
    {
        path: new RegExp(`^${T}\\/working-calendar\\/holidays$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: "Add holidays to the workspace's working calendar (decision 190).",
    },
    {
        path: new RegExp(`^${T}\\/working-calendar\\/holidays\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'admin.manage',
        note: "Remove a holiday from the workspace's working calendar.",
    },
    {
        path: new RegExp(`^${T}\\/teams\\/[^\\/]+\\/working-calendar$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "A team's own working calendar, or none while it uses the workspace's.",
    },
    {
        path: new RegExp(`^${T}\\/teams\\/[^\\/]+\\/working-calendar$`),
        methods: ['PUT', 'DELETE'],
        permission: 'admin.manage',
        note: "Give a team its own working calendar, change it, or remove it (decision 193).",
    },
    {
        path: new RegExp(`^${T}\\/teams\\/[^\\/]+\\/working-calendar\\/holidays$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: "Add holidays to a team's own working calendar.",
    },
    {
        path: new RegExp(`^${T}\\/teams\\/[^\\/]+\\/working-calendar\\/holidays\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'admin.manage',
        note: "Remove a holiday from a team's own working calendar.",
    },
    // ── Calendar sync (roadmap 3.3b; ADR 0011; owner decisions 234 and 235) ──
    {
        path: new RegExp(`^${T}\\/calendar-sync\\/settings$`),
        methods: ['GET', 'PUT'],
        permission: 'integrations.manage',
        note: "The workspace's calendar sync switch: Owners and Admins (decision 234).",
    },
    {
        path: new RegExp(`^${T}\\/calendar-sync\\/microsoft-consent$`),
        methods: ['POST', 'DELETE'],
        permission: 'integrations.manage',
        note: "Microsoft 365's admin consent for the customer directory, and its withdrawal (decision 237).",
    },
    {
        path: new RegExp(`^${T}\\/calendar-sync\\/connect$`),
        methods: ['POST'],
        permission: 'work_items.view',
        note: 'Connect the caller\'s own calendar: anyone who sees work items, Viewers as a read-only feed (decision 235).',
    },
    {
        path: new RegExp(`^${T}\\/calendar-sync\\/connections$`),
        methods: ['GET', 'POST', 'DELETE'],
        permission: 'work_items.view',
        note: "The caller's own calendar connections, their resync or recreate (3.3c, decision 232) and their disconnect (decision 235).",
    },
    // ── Default review steps per type (sub-phase 2.8c; owner decisions 149, 159, 160) ──
    {
        path: new RegExp(`^${T}\\/work-item-types\\/[^\\/]+\\/review-steps$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "A type's default review steps and whether its review must finish before Done.",
    },
    {
        path: new RegExp(`^${T}\\/work-item-types\\/[^\\/]+\\/review-steps$`),
        methods: ['PUT'],
        permission: 'admin.manage',
        note: "Replace a type's default review steps and its Done check: types are workspace settings (decision 159).",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/type-fields$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "A visible project's custom-field rules per type.",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/type-fields$`),
        methods: ['PUT'],
        permission: 'projects.edit',
        note: "Set a custom field's rule for a type in its project, as the field's definition (decision 112).",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/custom-fields\\/[^\\/]+$`),
        methods: ['PUT'],
        permission: 'work_items.edit',
        note: "Set or clear a custom field's value on an item (the version increases).",
    },
    {
        path: new RegExp(`^${T}\\/views$`),
        methods: ['GET'],
        permission: 'views.view',
        note: 'The saved views the caller can see: their own, and shared ones in visible scopes.',
    },
    {
        path: new RegExp(`^${T}\\/views$`),
        methods: ['POST'],
        permission: 'views.create',
        note: 'Save a view; a shared one also needs views.share (asked in the usecase).',
    },
    {
        path: new RegExp(`^${T}\\/views\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'views.view',
        note: 'Read one saved view the caller can see.',
    },
    {
        path: new RegExp(`^${T}\\/views\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'views.edit',
        note: 'Change or delete a saved view: its creator; an admin may delete a shared one (moderation).',
    },

    // ── Cycles (sub-phase 2.5a; owner decision 72: no new key) ─────
    {
        path: new RegExp(`^${T}\\/cycles$`),
        methods: ['GET'],
        permission: 'cycles.view',
        note: "Every team's cycles with their counts over visible items.",
    },
    {
        path: new RegExp(`^${T}\\/cycles$`),
        methods: ['POST'],
        permission: 'cycles.manage',
        note: 'Create a one-off cycle (no overlap with the team\'s cycles).',
    },
    {
        path: new RegExp(`^${T}\\/cycles\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'cycles.view',
        note: 'Read one cycle with its counts.',
    },
    {
        path: new RegExp(`^${T}\\/cycles\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'cycles.manage',
        note: 'Rename a cycle or move its dates; delete an upcoming one.',
    },
    {
        path: new RegExp(`^${T}\\/cycles\\/[^\\/]+\\/burn-up$`),
        methods: ['GET'],
        permission: 'cycles.view',
        note: "A cycle's burn-up, from the transition record, over visible items.",
    },
    {
        path: new RegExp(`^${T}\\/teams\\/[^\\/]+\\/cycle-schedule$`),
        methods: ['GET'],
        permission: 'cycles.view',
        note: "Read a team's cycle schedule.",
    },
    {
        path: new RegExp(`^${T}\\/teams\\/[^\\/]+\\/cycle-schedule$`),
        methods: ['PUT'],
        permission: 'cycles.manage',
        note: "Save a team's cycle schedule: Members run their team's cycles (the team itself stays under admin.manage).",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/cycle$`),
        methods: ['PUT'],
        permission: 'work_items.edit',
        note: 'Put an item in a cycle of its team, or take it out (the version increases).',
    },

    // ── Recipient lists (sub-phase 2.7e; owner decision 140) ─────────
    // Split by scope, so each route carries the key its scope takes.
    {
        path: new RegExp(`^${T}\\/recipient-lists$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "The workspace's recipient lists, or the live lists usable on one or every visible project's items.",
    },
    {
        path: new RegExp(`^${T}\\/recipient-lists$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: 'Create a workspace recipient list: workspace lists are workspace settings (decision 140).',
    },
    {
        path: new RegExp(`^${T}\\/recipient-lists\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: 'One workspace recipient list with its people.',
    },
    {
        path: new RegExp(`^${T}\\/recipient-lists\\/[^\\/]+(\\/(members|archive|restore))?$`),
        methods: ['PATCH', 'PUT', 'POST'],
        permission: 'admin.manage',
        note: 'Rename, change the people of, archive or restore a workspace recipient list (never deleted, decision 141).',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/recipient-lists(\\/[^\\/]+)?$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "A visible project's recipient lists, or one of them.",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/recipient-lists$`),
        methods: ['POST'],
        permission: 'projects.edit',
        note: "Create a project's recipient list: a project's lists are part of it (decision 140).",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/recipient-lists\\/[^\\/]+(\\/(members|archive|restore))?$`),
        methods: ['PATCH', 'PUT', 'POST'],
        permission: 'projects.edit',
        note: "Rename, change the people of, archive or restore a project's recipient list.",
    },

    // ── Automations (sub-phase 5.1a; owner decision 616) ──
    // Reads take `automations.view` (Owners, Admins, Members); every write
    // takes `automations.manage` (Owners, Admins). The usecase also asks that
    // a rule's saver holds the keys its action will act with (decision 617)
    // and is a person (the map's rule 10).
    {
        path: new RegExp(`^${T}\\/automation-rules(\\/[^\\/]+(\\/executions)?)?$`),
        methods: ['GET'],
        permission: 'automations.view',
        note: 'The automation rules, one rule, and one rule\'s execution log.',
    },
    {
        path: new RegExp(`^${T}\\/automation-rules$`),
        methods: ['POST'],
        permission: 'automations.manage',
        note: 'Create an automation rule.',
    },
    {
        path: new RegExp(`^${T}\\/automation-rules\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'automations.manage',
        note: 'Change, turn on or off, or archive an automation rule.',
    },
    {
        path: new RegExp(`^${T}\\/automation-rules\\/[^\\/]+\\/re-trigger$`),
        methods: ['POST'],
        permission: 'automations.manage',
        note: 'Run a rule again on an earlier execution\'s event (decision 623), or run it now on a work item (5.1b).',
    },
    {
        path: new RegExp(`^${T}\\/automation-rules\\/[^\\/]+\\/dry-run$`),
        methods: ['POST'],
        permission: 'automations.view',
        note: '"Test" a rule over an item or an earlier execution, writing nothing (5.1b).',
    },
    {
        path: new RegExp(`^${T}\\/automation-analytics$`),
        methods: ['GET'],
        permission: 'automations.view',
        note: 'The Automations page\'s Analytics tab (5.1b).',
    },
    {
        path: new RegExp(`^${T}\\/automation-executions(\\/[^\\/]+)?$`),
        methods: ['GET'],
        permission: 'automations.view',
        note: 'The workspace\'s execution log and one execution.',
    },
    {
        path: new RegExp(`^${T}\\/automation-executions\\/[^\\/]+$`),
        methods: ['PATCH'],
        permission: 'automations.manage',
        note: 'Cancel an execution not yet finished.',
    },
    {
        path: new RegExp(`^${T}\\/automation-settings$`),
        methods: ['GET'],
        permission: 'automations.view',
        note: 'The workspace\'s automation execution limits.',
    },
    {
        path: new RegExp(`^${T}\\/automation-settings$`),
        methods: ['PUT'],
        permission: 'automations.manage',
        note: 'Lower the workspace\'s automation execution limits (decision 622).',
    },

    // ── Checklist records (sub-phase 4.5b; owner decision 467) ──
    // Reads take `checklists.view`; starting, recording, evidence, naming a
    // signer, the move, completion and cancel take `checklists.record` (the
    // usecase narrows the move, cancel and naming to the starter or an
    // admin); signing takes `checklists.view`, for the named signer alone.
    {
        path: new RegExp(`^${T}\\/checklist-records$`),
        methods: ['GET'],
        permission: 'checklists.view',
        note: 'The checklist records of the projects the caller sees, newest first.',
    },
    {
        path: new RegExp(`^${T}\\/checklist-records$`),
        methods: ['POST'],
        permission: 'checklists.record',
        note: "Start a checklist record on a checklist's current version.",
    },
    {
        path: new RegExp(`^${T}\\/checklist-records\\/[^\\/]+(\\/results\\/[^\\/]+\\/attachments)?$`),
        methods: ['GET'],
        permission: 'checklists.view',
        note: "One checklist record with its results and sign-offs, or a result's evidence files.",
    },
    {
        path: new RegExp(`^${T}\\/checklist-records\\/[^\\/]+\\/move-preview$`),
        methods: ['GET'],
        permission: 'checklists.record',
        note: 'What a move onto a newer version would do; nothing is written (decision 468).',
    },
    {
        path: new RegExp(`^${T}\\/checklist-records\\/[^\\/]+$`),
        methods: ['PUT'],
        permission: 'checklists.record',
        note: "Change a checklist record's name or recipient list, If-Match its version.",
    },
    {
        path: new RegExp(`^${T}\\/checklist-records\\/[^\\/]+\\/results\\/[^\\/]+$`),
        methods: ['PUT'],
        permission: 'checklists.record',
        note: "Record or change a check's result; a failure item also asks work_items.create in the usecase.",
    },
    {
        path: new RegExp(`^${T}\\/checklist-records\\/[^\\/]+\\/results\\/[^\\/]+\\/attachments\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'checklists.record',
        note: 'Remove one evidence file of a check result: soft, purged later.',
    },
    {
        path: new RegExp(`^${T}\\/checklist-records\\/[^\\/]+\\/sign-offs\\/[^\\/]+$`),
        methods: ['PUT'],
        permission: 'checklists.record',
        note: "Name a section's signer (the starter or an admin, asked in the usecase).",
    },
    {
        path: new RegExp(`^${T}\\/checklist-records\\/[^\\/]+\\/sign-offs\\/[^\\/]+\\/sign$`),
        methods: ['POST'],
        permission: 'checklists.view',
        note: 'Sign off a section: the named signer alone, a person (decision 473).',
    },
    {
        path: new RegExp(`^${T}\\/checklist-records\\/[^\\/]+\\/(move|complete|cancel)$`),
        methods: ['POST'],
        permission: 'checklists.record',
        note: 'Move a Started checklist record onto a newer version, complete it or cancel it, If-Match its version.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/checklist-records$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: 'The checklist records run against an item and where it was opened from (rows only for readers of checklists).',
    },

    // ── Checklists (sub-phase 4.5a; owner decision 467) ──────────────
    // Split by scope, so each route carries its key literally; a workspace
    // checklist's writes also ask `admin.manage` in the usecase.
    {
        path: new RegExp(`^${T}\\/checklists$`),
        methods: ['GET'],
        permission: 'checklists.view',
        note: "The workspace's checklists and every visible project's, or one scope's.",
    },
    {
        path: new RegExp(`^${T}\\/checklists$`),
        methods: ['POST'],
        permission: 'checklists.manage',
        note: 'Create a workspace checklist and its version 1 (the usecase also asks admin.manage).',
    },
    {
        path: new RegExp(`^${T}\\/checklists\\/[^\\/]+(\\/versions(\\/[^\\/]+)?)?$`),
        methods: ['GET'],
        permission: 'checklists.view',
        note: 'One checklist (either scope) with its current version, its versions, or one version.',
    },
    {
        path: new RegExp(`^${T}\\/checklists\\/[^\\/]+$`),
        methods: ['PUT'],
        permission: 'checklists.manage',
        note: 'Save a workspace checklist as a new version, If-Match its current number (decision 468).',
    },
    {
        path: new RegExp(`^${T}\\/checklists\\/[^\\/]+\\/(archive|restore)$`),
        methods: ['POST'],
        permission: 'checklists.manage',
        note: 'Archive or restore a workspace checklist (never deleted, rule 10).',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/checklists$`),
        methods: ['GET'],
        permission: 'checklists.view',
        note: "A visible project's own checklists.",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/checklists$`),
        methods: ['POST'],
        permission: 'checklists.manage',
        note: "Create a project's checklist and its version 1.",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/checklists\\/[^\\/]+$`),
        methods: ['PUT'],
        permission: 'checklists.manage',
        note: "Save a project's checklist as a new version, If-Match its current number (decision 468).",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/checklists\\/[^\\/]+\\/(archive|restore)$`),
        methods: ['POST'],
        permission: 'checklists.manage',
        note: "Archive or restore a project's checklist (never deleted, rule 10).",
    },

    // ── Milestones (sub-phase 2.5b; owner decision 72: the project keys) ──
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/milestones$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "A visible project's milestones with their progress over visible items.",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/milestones$`),
        methods: ['POST'],
        permission: 'projects.edit',
        note: 'Create a milestone: a milestone is part of its project (decision 72).',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/milestones\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'projects.edit',
        note: 'Rename, re-date or reorder a milestone; delete one (its items leave it first).',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/milestone$`),
        methods: ['PUT'],
        permission: 'work_items.edit',
        note: "Aim an item at a milestone of its project, or clear it (the version increases).",
    },

    // ── Goals and initiatives (sub-phase 3.2a; owner decisions 211, 213) ──
    {
        path: new RegExp(`^${T}\\/(goals|initiatives)(\\/[^\\/]+)?$`),
        methods: ['GET'],
        permission: 'goals.view',
        note: 'Goals and initiatives, or one with its ancestors, children, initiatives or projects.',
    },
    {
        path: new RegExp(`^${T}\\/(goals|initiatives)$`),
        methods: ['POST'],
        permission: 'goals.manage',
        note: 'Create a goal or an initiative (decision 213: Owners, Admins and Members).',
    },
    {
        path: new RegExp(`^${T}\\/(goals|initiatives)\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'goals.manage',
        note: 'Change a goal or an initiative, or delete it softly with its group (decision 218).',
    },
    {
        path: new RegExp(`^${T}\\/(goals|initiatives)\\/[^\\/]+\\/(archive|restore)$`),
        methods: ['POST'],
        permission: 'goals.manage',
        note: 'Archive or unarchive a finished goal or initiative; restore a deleted group.',
    },
    {
        path: new RegExp(`^${T}\\/(goals|initiatives)\\/[^\\/]+\\/health$`),
        methods: ['PUT'],
        permission: 'goals.manage',
        note: "Set or clear a goal's or an initiative's health: a person only (3.2b, decisions 205 and 214).",
    },
    // ── Pages (sub-phase 4.1a; owner decisions 339 and 341 to 344) ──
    {
        path: new RegExp(`^${T}\\/pages(\\/search)?$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "A tree's children, or pages by title (decision 342: a page is readable exactly when its tree is).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/refs$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "Page links' chips (4.1c): at most 100 ids, a page the caller may not read 'No access'.",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/watch$`),
        methods: ['GET', 'PUT', 'DELETE'],
        permission: 'pages.view',
        note: 'Watch a page or stop watching it: anyone who may read it (4.1c, decision 364).',
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/comments$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "A page's comments with their recorded mentions: anyone who may read it (4.1d, decision 355).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/comments$`),
        methods: ['POST'],
        permission: 'pages.comment',
        note: 'Comment on a page or reply to a comment; a reader who may comment need not edit (4.1d, decisions 355 and 356).',
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/comments\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'pages.comment',
        note: "Change a page comment (its author) or delete it (its author or an admin, decision 53); the usecase refuses anyone else with an audited 403.",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/comments\\/[^\\/]+\\/resolution$`),
        methods: ['PUT'],
        permission: 'pages.comment',
        note: 'Resolve or reopen a page conversation: anyone who may comment on the page (4.1d, decision 355).',
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/mentions$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "The people a page's body has recorded as mentioned: the person chips' authority (4.1c, decision 354).",
    },
    {
        path: new RegExp(`^${T}\\/pages$`),
        methods: ['POST'],
        permission: 'pages.create',
        note: 'Create a page in a project\'s tree or the workspace\'s (decision 339: Owners, Admins and Members).',
    },
    {
        path: new RegExp(`^${T}\\/pages\\/deleted$`),
        methods: ['GET'],
        permission: 'pages.delete',
        note: "A tree's Deleted list: the key that restores (decision 344).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: 'A page with its tree, ancestors and subpages; never its body.',
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+$`),
        methods: ['PATCH'],
        permission: 'pages.edit',
        note: 'Rename a page: a versioned write, If-Match required (decision 343).',
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/move$`),
        methods: ['POST'],
        permission: 'pages.edit',
        note: 'Move a page with its subtree, within its tree or to another (decision 341).',
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/canvas\\/work-items$`),
        methods: ['POST'],
        permission: 'work_items.create',
        note: "Create work items from a canvas's shapes (4.2c, decision 393); the usecase also asks pages.edit and projects.view.",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/electrical-pdf$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "An electrical design canvas's documentation pack PDF (4.6g, decision 408): the live PDF, whether the drawing changed since, and whether the caller may ask for one.",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/electrical-pdf$`),
        methods: ['POST'],
        permission: 'pages.edit',
        note: "Ask for an electrical design canvas's pack PDF (4.6g, decisions 408 and 417): a person's act, rendered in the worker as them and filed on the page.",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'pages.delete',
        note: 'Delete a page softly with its subtree, as one group (decision 344).',
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/restore$`),
        methods: ['POST'],
        permission: 'pages.delete',
        note: "Restore a deleted page's group, through its root (decision 344).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/collaboration-token$`),
        methods: ['POST'],
        permission: 'pages.view',
        note: "Mint a page's 60-second collaboration token: write access only with pages.edit in a writable tree (4.1b, ADR 0005 §6.2).",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/presence-token$`),
        methods: ['POST'],
        permission: 'work_items.view',
        note: "Mint an item's 60-second presence token, always read, for its presence room on the collaboration server (4.3c, decision 434).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/versions$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "A page's versions, newest first, without their content (4.1e, decision 348).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/versions$`),
        methods: ['POST'],
        permission: 'pages.edit',
        note: 'Save a version with an optional name, through the collaboration server (4.1e, decision 349).',
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/versions\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "A version's content (or the current content) as Markdown and sanitised HTML, for the view and the compare (4.1e, decision 350).",
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/versions\\/[^\\/]+\\/restore$`),
        methods: ['POST'],
        permission: 'pages.edit',
        note: 'Restore a version as a forward change through the collaboration server, a before-restore version first (4.1e, decisions 348 and 361).',
    },
    {
        path: new RegExp(`^${T}\\/pages\\/[^\\/]+\\/export$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: 'The page as a Markdown file, audited PAGE_EXPORTED (4.1e, decision 365).',
    },
    {
        path: new RegExp(`^${T}\\/roadmap$`),
        methods: ['GET'],
        permission: 'goals.view',
        note: 'The roadmap: initiatives and their projects with derived bars (3.2c, decisions 215 to 217); the usecase asks projects.view too.',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/initiative$`),
        methods: ['PUT'],
        permission: 'projects.edit',
        note: "Name a project's initiative, or clear it: a project field (naming one also asks goals.view).",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/goal$`),
        methods: ['PUT'],
        permission: 'work_items.edit',
        note: "Name an item's goal directly, or clear it (decision 211; naming one also asks goals.view).",
    },
    // ── Time entries and timers (sub-phase 3.4b; owner decisions 260 to 267) ──
    // The timer's paths sit above the entry's, which would match `timer` as an id.
    {
        path: new RegExp(`^${T}\\/time-entries\\/timer$`),
        methods: ['GET', 'POST'],
        permission: 'time.track',
        note: "Read one's running timer, or start one (stopping and recording the timer that was on; decision 262).",
    },
    {
        path: new RegExp(`^${T}\\/time-entries\\/timer\\/stop$`),
        methods: ['POST'],
        permission: 'time.track',
        note: "Stop one's timer: at most 12 hours, or fewer minutes stated (decision 263).",
    },
    {
        path: new RegExp(`^${T}\\/time-entries$`),
        methods: ['GET', 'POST'],
        permission: 'time.track',
        note: "One's week (another member's also asks time.approve, decision 266), or add time to an item, a person only (decision 278).",
    },
    {
        path: new RegExp(`^${T}\\/time-entries\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'time.track',
        note: "Change or delete one's own entry (decisions 267 and 277); another person's is a 404.",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/time$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "An item's time: everyone's with time.view, one's own with time.track (decision 266), asked in the usecase.",
    },
    // ── Timesheets and their approval (sub-phase 3.4c; owner decisions 256, 268 to 270) ──
    {
        path: new RegExp(`^${T}\\/time-settings$`),
        methods: ['GET'],
        permission: 'time.view',
        note: 'The time tracking settings: "Timesheets need approval" and who is told of submitted weeks.',
    },
    {
        path: new RegExp(`^${T}\\/time-settings$`),
        methods: ['PUT'],
        permission: 'admin.manage',
        note: 'An Owner or Admin turns approval on or off and names the recipient list (decisions 268 and 269).',
    },
    // The week's path sits above a timesheet's, which would match `week` as an id.
    {
        path: new RegExp(`^${T}\\/timesheets\\/week$`),
        methods: ['GET'],
        permission: 'time.track',
        note: "One's week's status (another member's also asks time.approve, decision 266).",
    },
    {
        path: new RegExp(`^${T}\\/timesheets$`),
        methods: ['GET'],
        permission: 'time.approve',
        note: 'The weeks waiting for a decision, or decided in the last 12 weeks.',
    },
    {
        path: new RegExp(`^${T}\\/timesheets$`),
        methods: ['POST'],
        permission: 'time.track',
        note: "Submit one's own week, a person only (decisions 256 and 278).",
    },
    {
        path: new RegExp(`^${T}\\/timesheets\\/[^\\/]+\\/withdraw$`),
        methods: ['POST'],
        permission: 'time.track',
        note: "Take one's own submitted week back before it is decided (decision 270).",
    },
    {
        path: new RegExp(`^${T}\\/timesheets\\/[^\\/]+\\/(approve|return|reopen)$`),
        methods: ['POST'],
        permission: 'time.approve',
        note: "Approve or return a member's submitted week, or reopen an approved one, never one's own (decisions 269 and 270).",
    },
    {
        path: new RegExp(`^${T}\\/timesheets\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'time.approve',
        note: "A member's submitted or decided week with its entries, read-only (decision 266).",
    },
    // ── Capacity and time off (sub-phase 3.5a; owner decisions 284 to 300) ──
    // None under /admin/, which the edge refuses to non-admins. The members
    // table's path sits above the view's, which matches only `/workload`.
    {
        path: new RegExp(`^${T}\\/workload\\/members$`),
        methods: ['GET'],
        permission: 'workload.manage',
        note: "Settings → Workload's members table: capacity in force and the next change (decision 284).",
    },
    {
        path: new RegExp(`^${T}\\/workload$`),
        methods: ['GET'],
        permission: 'workload.view',
        note: 'The Workload page: capacity, allocation and over capacity per person per week (3.5a, 3.5b); never a time-off type (decision 287).',
    },
    {
        path: new RegExp(`^${T}\\/workload\\/cell$`),
        methods: ['GET'],
        permission: 'workload.view',
        note: "The items that fill one person's week, listed only for a reader of work items (3.5b); never a time-off type.",
    },
    {
        path: new RegExp(`^${T}\\/workload-settings$`),
        methods: ['GET'],
        permission: 'workload.view',
        note: "The workspace's default weekly capacity (decision 284).",
    },
    {
        path: new RegExp(`^${T}\\/workload-settings$`),
        methods: ['PUT'],
        permission: 'workload.manage',
        note: 'Change the default weekly capacity, a person only.',
    },
    {
        path: new RegExp(`^${T}\\/file-settings$`),
        methods: ['GET'],
        permission: 'admin.view',
        note: "Settings → Files: the workspace's file limits and switch (4.4a, decision 453).",
    },
    {
        path: new RegExp(`^${T}\\/file-settings$`),
        methods: ['PUT'],
        permission: 'admin.manage',
        note: "Change the workspace's file limits and switch, each under the deployment's ceiling (decision 453).",
    },
    {
        path: new RegExp(`^${T}\\/electrical-design-settings$`),
        methods: ['GET'],
        permission: 'admin.view',
        note: 'Settings → Electrical design: whether the workspace offers electrical design canvases (4.6a, decision 411).',
    },
    {
        path: new RegExp(`^${T}\\/electrical-design-settings$`),
        methods: ['PUT'],
        permission: 'admin.manage',
        note: 'Turn electrical design on or off for the workspace (4.6a, decision 411).',
    },
    {
        path: new RegExp(`^${T}\\/electrical-equipment$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "The workspace's equipment library, without values: the inspector's picker and Settings (4.6b, decision 413).",
    },
    {
        path: new RegExp(`^${T}\\/electrical-equipment$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: 'Add an entry to the equipment library (4.6b, decision 413).',
    },
    {
        path: new RegExp(`^${T}\\/electrical-equipment\\/import$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: "Import one kind's entries from a CSV the person typed (4.6b, decision 413).",
    },
    {
        path: new RegExp(`^${T}\\/electrical-equipment\\/[^/]+$`),
        methods: ['GET'],
        permission: 'pages.view',
        note: "One equipment library entry with its values: picking it, \"Update from library\" (4.6b, decision 413).",
    },
    {
        path: new RegExp(`^${T}\\/electrical-equipment\\/[^/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'admin.manage',
        note: 'Change or delete an equipment library entry; no drawing changes (4.6b, decision 413).',
    },
    {
        path: new RegExp(`^${T}\\/file-usage$`),
        methods: ['GET'],
        permission: 'admin.view',
        note: "The workspace's stored and reserved file bytes (4.4a, decision 453).",
    },
    {
        path: new RegExp(`^${T}\\/members\\/[^\\/]+\\/capacity$`),
        methods: ['GET'],
        permission: 'workload.view',
        note: "A member's capacity rows, newest first.",
    },
    {
        path: new RegExp(`^${T}\\/members\\/[^\\/]+\\/capacity$`),
        methods: ['PUT'],
        permission: 'workload.manage',
        note: "Set a member's capacity from a Monday (decisions 284 and 285), a person only.",
    },
    {
        path: new RegExp(`^${T}\\/members\\/[^\\/]+\\/capacity\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'workload.manage',
        note: 'Remove a future capacity change (409 CAPACITY_IN_EFFECT for one in effect).',
    },
    {
        path: new RegExp(`^${T}\\/time-off$`),
        methods: ['GET'],
        permission: 'workload.view',
        note: "A person's time-off dates and hours; the type only for the person and workload.manage (decision 287).",
    },
    {
        path: new RegExp(`^${T}\\/time-off\\/days$`),
        methods: ['PUT'],
        permission: 'workload.time_off',
        note: "Record dates of one's own time off; another member's also asks workload.manage in the usecase (decision 288).",
    },
    {
        path: new RegExp(`^${T}\\/time-off\\/days\\/remove$`),
        methods: ['POST'],
        permission: 'workload.time_off',
        note: "Remove dates of one's own time off; another member's also asks workload.manage (decision 288).",
    },
    // ── Rates, totals and the export (sub-phase 3.4d; owner decisions 271 to 275) ──
    {
        path: new RegExp(`^${T}\\/billable-rates$`),
        methods: ['GET'],
        permission: 'time.rates',
        note: 'Every billable rate of the workspace and its currency: money is the rate holders\' (decision 274).',
    },
    // The workspace's path sits above a rate's, which would match `workspace` as an id.
    {
        path: new RegExp(`^${T}\\/billable-rates\\/workspace$`),
        methods: ['PUT'],
        permission: 'time.rates',
        note: "The workspace's rate from a date, a date's row replaced (decisions 272 and 273).",
    },
    {
        path: new RegExp(`^${T}\\/billable-rates\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'time.rates',
        note: 'Remove a rate whose date has not come (decision 273).',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/billable-rates$`),
        methods: ['PUT'],
        permission: 'time.rates',
        note: "A project's rate from a date (decision 272).",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/billable-default$`),
        methods: ['PUT'],
        permission: 'time.rates',
        note: "Whether a project's new time entries are billable by default (decision 271).",
    },
    {
        path: new RegExp(`^${T}\\/members\\/[^\\/]+\\/billable-rates$`),
        methods: ['PUT'],
        permission: 'time.rates',
        note: "A member's rate from a date (decision 272).",
    },
    {
        path: new RegExp(`^${T}\\/time-totals$`),
        methods: ['GET'],
        permission: 'time.view',
        note: 'Time totals over a window, grouped; amounts only for time.rates (decisions 266 and 274).',
    },
    {
        path: new RegExp(`^${T}\\/time-totals\\/export$`),
        methods: ['GET'],
        permission: 'time.view',
        note: 'The entries behind Time totals as CSV or Excel, at most 50,000, audited (decision 275).',
    },
    // ── Analytics (sub-phase 3.6a; owner decisions 329 to 331) ───────
    // Reads over the transition record under the caller's visibility; none under /admin/.
    {
        path: new RegExp(`^${T}\\/analytics\\/(counts|throughput|durations|flow|waiting)$`),
        methods: ['GET'],
        permission: 'analytics.view',
        note: 'Counts, throughput, cycle time and lead time with age, cumulative flow and the burn-up over the list\'s filters; time waiting, whose rows for other people the usecase gives only to analytics.people (decision 329).',
    },
    // The forecast (sub-phase 3.6c; owner decisions 318 to 325): a read, under the caller's visibility.
    {
        path: new RegExp(`^${T}\\/analytics\\/forecast$`),
        methods: ['GET'],
        permission: 'analytics.view',
        note: 'The 50, 85 and 95 percent likely dates of a scope\'s open items, the chance by its due date and its own record (decisions 318 to 325).',
    },
    // ── API keys (sub-phase 5.2a; owner decisions 645 to 651) ─────────
    // api_keys.create on every route: one's own keys. The usecase asks
    // api_keys.manage for every key (`?all=true`) and for revoking another
    // person's key, audited AUTHZ_DENIED when refused. manage never stands
    // without create (custom-roles.ts refuses the save).
    {
        path: new RegExp(`^${T}\\/api-keys$`),
        methods: ['GET', 'POST'],
        permission: 'api_keys.create',
        note: "One's own API keys (every key with ?all=true, api_keys.manage asked in the usecase), and make one (a person only; the secret answered once).",
    },
    {
        path: new RegExp(`^${T}\\/api-keys\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'api_keys.create',
        note: "Revoke a key: one's own, or another person's with api_keys.manage (asked and audited in the usecase).",
    },
    {
        path: new RegExp(`^${T}\\/api-keys\\/[^\\/]+\\/replace$`),
        methods: ['POST'],
        permission: 'api_keys.create',
        note: '"Replace key": one\'s own live key; the old one expires 24 hours later (decision 649).',
    },
    // ── Webhooks (sub-phase 5.2c; docs/webhooks.md) ──────────────────
    // integrations.manage on every route; every write is a person's act (the
    // usecase refuses an API key, an agent, a job and the system user).
    {
        path: new RegExp(`^${T}\\/webhooks$`),
        methods: ['GET', 'POST'],
        permission: 'integrations.manage',
        note: "The workspace's webhooks, and add one (its signing secret answered once).",
    },
    {
        path: new RegExp(`^${T}\\/webhooks\\/[^\\/]+$`),
        methods: ['GET', 'PATCH', 'DELETE'],
        permission: 'integrations.manage',
        note: 'One webhook: read with its URL, change on its version (If-Match), delete.',
    },
    {
        path: new RegExp(`^${T}\\/webhooks\\/[^\\/]+\\/(secret|test|send-again)$`),
        methods: ['POST'],
        permission: 'integrations.manage',
        note: '"Replace secret", "Send test", and "Send again" for the failed deliveries in a window.',
    },
    {
        path: new RegExp(`^${T}\\/webhooks\\/[^\\/]+\\/deliveries$`),
        methods: ['GET'],
        permission: 'integrations.manage',
        note: "A webhook's delivery log (30 days, never a response body).",
    },
    {
        path: new RegExp(`^${T}\\/webhook-deliveries\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'integrations.manage',
        note: 'One delivery with its attempts and payload.',
    },
    {
        path: new RegExp(`^${T}\\/webhook-deliveries\\/[^\\/]+\\/send-again$`),
        methods: ['POST'],
        permission: 'integrations.manage',
        note: '"Send again" for one delivery: the same id and payload, a fresh signature.',
    },
    // ── Imports (sub-phase 5.5a; owner decisions 724 to 740) ─────────
    // admin.manage on every route (decision 724); the usecase also asks a
    // person (an API key, an agent or an automation refused, audited) and the
    // keys each chunk's writes ask, re-read when it runs. Closed (404 before
    // the key) while IMPORTS is not open.
    {
        path: new RegExp(`^${T}\\/imports$`),
        methods: ['GET', 'POST'],
        permission: 'admin.manage',
        note: "The workspace's imports, newest first; a new Jira import of one project of a connected source (5.5b).",
    },
    {
        path: new RegExp(`^${T}\\/import-sources$`),
        methods: ['GET', 'POST'],
        permission: 'admin.manage',
        note: 'The connected import sources (never a credential); connect a Jira Cloud site, its token checked first (5.5b).',
    },
    {
        path: new RegExp(`^${T}\\/import-sources\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'admin.manage',
        note: 'Remove a connected source: its credential destroyed at once (decision 722).',
    },
    {
        path: new RegExp(`^${T}\\/import-sources\\/[^\\/]+\\/catalogue$`),
        methods: ['GET'],
        permission: 'admin.manage',
        note: "A connected source's projects, read through the provider (at most 500).",
    },
    {
        path: new RegExp(`^${T}\\/imports\\/csv$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: 'Upload a CSV file to a new import (at most 100 MB, staged and never stored, rule 22); "Import again" names the earlier import.',
    },
    {
        path: new RegExp(`^${T}\\/imports\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'admin.manage',
        note: 'One import: its file, mapping, dry run, progress and outcome (the progress poll).',
    },
    {
        path: new RegExp(`^${T}\\/imports\\/[^\\/]+\\/(people|entities|refused\\.csv)$`),
        methods: ['GET'],
        permission: 'admin.manage',
        note: "An import's people, its staged rows by outcome, and the refused rows as CSV (audited IMPORT_EXPORTED).",
    },
    {
        path: new RegExp(`^${T}\\/imports\\/[^\\/]+\\/(mapping|people)$`),
        methods: ['PUT'],
        permission: 'admin.manage',
        note: "Save an import's mapping or its people, on its version.",
    },
    {
        path: new RegExp(`^${T}\\/imports\\/[^\\/]+\\/(dry-run|import|stop|resume|cancel|undo)$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: "An import's acts, on its version; undo also asks work_items.delete and a typed confirmation.",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/imported-changes$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "An item's imported changes (its Activity's history from the source) and its source key, with the item's visibility.",
    },
    // ── Slack (sub-phase 5.4a; ADR 0022; owner decisions 703 to 705) ──
    // Settings → Chat: integrations.manage; connect and disconnect are a
    // person's acts (the usecase refuses an API key, an agent and a job).
    // A member's own links: work_items.view; another's link removed only
    // under integrations.manage, asked in the usecase.
    {
        path: new RegExp(`^${T}\\/chat\\/connections$`),
        methods: ['GET'],
        permission: 'integrations.manage',
        note: "The workspace's chat connections with their linked-account counts.",
    },
    {
        path: new RegExp(`^${T}\\/chat\\/connections\\/slack$`),
        methods: ['POST'],
        permission: 'integrations.manage',
        note: '"Connect Slack": Slack\'s install URL and the sealed state (a person; decision 703).',
    },
    {
        path: new RegExp(`^${T}\\/chat\\/connections\\/[^\\/]+$`),
        methods: ['GET', 'DELETE'],
        permission: 'integrations.manage',
        note: 'One chat connection, and "Disconnect" (the teardown: apps.uninstall, then the token and rows).',
    },
    {
        path: new RegExp(`^${T}\\/chat\\/connections\\/[^\\/]+\\/identities$`),
        methods: ['GET'],
        permission: 'integrations.manage',
        note: "A connection's linked accounts, named by the member's name in Islestone.",
    },
    // 5.4b (C14): the chat channels, under the same key; removing one is a person's act.
    {
        path: new RegExp(`^${T}\\/chat\\/channels$`),
        methods: ['GET'],
        permission: 'integrations.manage',
        note: "The workspace's chat channels, for Settings → Chat and the rule builder's Channels picker.",
    },
    {
        path: new RegExp(`^${T}\\/chat\\/channels\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'integrations.manage',
        note: '"Remove" a chat channel (through the undo toast); rules naming it then fail CHAT_CHANNEL_GONE.',
    },
    {
        path: new RegExp(`^${T}\\/chat\\/identities$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "The caller's own linked chat accounts (decision 704).",
    },
    {
        path: new RegExp(`^${T}\\/chat\\/identities\\/link$`),
        methods: ['POST'],
        permission: 'work_items.view',
        note: '"Link": Sign in with Slack\'s URL and the sealed state (a person; decision 704).',
    },
    {
        path: new RegExp(`^${T}\\/chat\\/identities\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'work_items.view',
        note: '"Unlink": one\'s own; another member\'s under integrations.manage, asked in the usecase (decision 705).',
    },
    // ── Dashboards (sub-phase 3.6d; owner decisions 326 to 329) ──────
    // analytics.view on every route; the usecase asks analytics.share for a shared
    // dashboard and admits only its creator to change one (audited when refused).
    {
        path: new RegExp(`^${T}\\/dashboards$`),
        methods: ['GET', 'POST'],
        permission: 'analytics.view',
        note: "The caller's own dashboards and every shared one, and save one; a shared one also needs analytics.share (asked in the usecase).",
    },
    {
        path: new RegExp(`^${T}\\/dashboards\\/[^\\/]+$`),
        methods: ['GET', 'PATCH', 'DELETE'],
        permission: 'analytics.view',
        note: 'One dashboard: read, rename or share (its creator), delete (its creator, or an Owner or Admin for a shared one, DASHBOARD_MODERATED).',
    },
    {
        path: new RegExp(`^${T}\\/dashboards\\/[^\\/]+\\/widgets$`),
        methods: ['PUT'],
        permission: 'analytics.view',
        note: "A dashboard's widgets replaced as a whole on its version (If-Match): its creator only, analytics.share for a shared one.",
    },
    // ── Estimates (sub-phase 3.4a; owner decision 257) ───────────────
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/estimate$`),
        methods: ['PUT'],
        permission: 'work_items.edit',
        note: "Set an item's estimate in its team's unit, or clear it (the version increases).",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/ancestry$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "An item's parents, project, initiative and goals in one statement (decision 220).",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/pages$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: '"Mentioned in pages" (4.1c, decision 353): the pages the caller may read that name the item, at most 50; none without pages.view.',
    },

    // ── Waiting on (sub-phase 2.4b; owner decision 104) ─────────────
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/waiting-on$`),
        methods: ['PUT'],
        permission: 'work_items.edit',
        note: 'Name the active member an open item waits on, or nobody (the version increases).',
    },

    // ── Review steps (sub-phase 2.8a; ADR 0009; owner decisions 150, 158, 160) ──
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/review$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "An item's review rounds, steps, reviewers and responses, and what the caller may do.",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/review\\/steps$`),
        methods: ['PUT'],
        permission: 'work_items.edit',
        note: 'Replace the review steps not yet opened (decision 150); naming the assignee is refused (decision 158).',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/review\\/(send|withdraw)$`),
        methods: ['POST'],
        permission: 'work_items.edit',
        note: 'Send the planned round for review (decision 155), or withdraw the open one.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/review\\/steps\\/[^\\/]+\\/respond$`),
        methods: ['POST'],
        permission: 'work_items.view',
        note: "Sign off or return a step (decision 160): the usecase admits only the person named, acting as themselves, never the item's assignee (decision 158), and audits a refusal.",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/review\\/steps\\/[^\\/]+\\/skip$`),
        methods: ['POST'],
        permission: 'work_items.edit',
        note: 'Skip a step, or close one whose reviewers left: the usecase admits the assignee, the sender or an admin (decision 150).',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/review\\/steps\\/[^\\/]+\\/reviewers$`),
        methods: ['POST'],
        permission: 'work_items.edit',
        note: 'Add a reviewer to a step that has not ended.',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/review\\/steps\\/[^\\/]+\\/reviewers\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'work_items.edit',
        note: 'Withdraw a pending reviewer; on an open step the usecase asks the standing of decision 150.',
    },

    // ── The marked answer (sub-phase 2.4b-c; owner decisions 113 to 118) ──
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/answer$`),
        methods: ['PUT', 'DELETE'],
        permission: 'work_items.edit',
        note: 'Mark a comment as the item\'s answer (an open item moves to Done), or clear it; a person only (the usecase refuses an API key).',
    },
    {
        path: new RegExp(`^${T}\\/work-item-types\\/question-preset$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: 'Add the Question type with its field set (decision 116: offered, never seeded).',
    },

    // ── Templates (sub-phase 2.5c; owner decisions 71 and 72) ──────
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/work-item-templates$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: "A visible project's item templates.",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/work-item-templates$`),
        methods: ['POST'],
        permission: 'projects.edit',
        note: 'Create an item template: a template is part of its project (decision 71).',
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/work-item-templates\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'projects.edit',
        note: 'Change, archive, reorder or delete an item template.',
    },
    {
        path: new RegExp(`^${T}\\/project-templates$`),
        methods: ['GET'],
        permission: 'projects.create',
        note: "The workspace's project templates, for whoever may make a project from one.",
    },
    {
        path: new RegExp(`^${T}\\/project-templates$`),
        methods: ['POST'],
        permission: 'admin.manage',
        note: 'Save a project as a template: admins manage project templates (decision 71).',
    },
    {
        path: new RegExp(`^${T}\\/project-templates\\/[^\\/]+$`),
        methods: ['PATCH', 'DELETE'],
        permission: 'admin.manage',
        note: 'Rename, archive or delete a project template.',
    },

    // ── Intake (sub-phase 2.6a; owner decision 92: the intake domain) ──
    {
        path: new RegExp(`^${T}\\/intake\\/requests$`),
        methods: ['GET'],
        permission: 'intake.view',
        note: 'One page of intake requests (they hold outsiders\' personal data from 2.6b).',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/requests\\/count$`),
        methods: ['GET'],
        permission: 'intake.view',
        note: 'New requests per visible project (the sidebar count).',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/requests\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'intake.view',
        note: 'Read one intake request.',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/requests\\/[^\\/]+$`),
        methods: ['PATCH'],
        permission: 'intake.triage',
        note: "Change a new or snoozed request's title or text.",
    },
    {
        path: new RegExp(`^${T}\\/intake\\/requests\\/[^\\/]+\\/(accept|decline|merge|snooze|move|reopen)$`),
        methods: ['POST'],
        permission: 'intake.triage',
        note: 'Triage a request; accepting also needs work_items.create, asserted by the usecase.',
    },
    // ── Intake requests' files (sub-phase 4.4d; owner decisions 455 and 456) ──
    {
        path: new RegExp(`^${T}\\/intake\\/requests\\/[^\\/]+\\/attachments$`),
        methods: ['GET'],
        permission: 'intake.view',
        note: "A request's files (a verified sender's email attachments) with their check's state.",
    },
    {
        path: new RegExp(`^${T}\\/intake\\/requests\\/[^\\/]+\\/files\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'intake.view',
        note: "Read one of a request's files: a five-minute download link (audited) or a sandboxed preview; only an available file.",
    },
    {
        path: new RegExp(`^${T}\\/intake\\/requests\\/[^\\/]+\\/files\\/[^\\/]+\\/content$`),
        methods: ['GET'],
        permission: 'intake.view',
        note: "The local store's token download of a request's file.",
    },
    {
        path: new RegExp(`^${T}\\/intake\\/forms$`),
        methods: ['GET'],
        permission: 'intake.view',
        note: 'The intake forms of the visible projects.',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/forms$`),
        methods: ['POST'],
        permission: 'intake.manage',
        note: 'Create an intake form (Owners and Admins).',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/forms\\/[^\\/]+$`),
        methods: ['GET'],
        permission: 'intake.view',
        note: 'Read one intake form.',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/forms\\/[^\\/]+$`),
        methods: ['PATCH'],
        permission: 'intake.manage',
        note: 'Rename, redefine, publish, unpublish, archive or restore an intake form.',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/forms\\/[^\\/]+\\/requests$`),
        methods: ['POST'],
        permission: 'projects.view',
        note: 'Send a request through an open internal form: anyone who sees its project.',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/open-forms$`),
        methods: ['GET'],
        permission: 'projects.view',
        note: 'The forms a member may send a request through now.',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/projects$`),
        methods: ['GET'],
        permission: 'intake.manage',
        note: "Every visible project's intake and notify list, for Settings.",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/intake$`),
        methods: ['PUT'],
        permission: 'intake.manage',
        note: "Turn a project's intake on or off and set its notify list.",
    },
    {
        path: new RegExp(`^${T}\\/projects\\/[^\\/]+\\/intake\\/email-address$`),
        methods: ['POST'],
        permission: 'intake.manage',
        note: "Generate a new email address for a project's intake (2.6c); the old one stops working.",
    },
    {
        path: new RegExp(`^${T}\\/intake\\/blocked-senders$`),
        methods: ['GET', 'POST'],
        permission: 'intake.manage',
        note: 'The blocked senders of the workspace and the visible projects; block an address (2.6c).',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/blocked-senders\\/[^\\/]+$`),
        methods: ['DELETE'],
        permission: 'intake.manage',
        note: 'Unblock a sender (2.6c).',
    },
    {
        path: new RegExp(`^${T}\\/intake\\/blocked-senders\\/find$`),
        methods: ['POST'],
        permission: 'intake.manage',
        note: "Find one address's blocks by the address typed (2.6c; a body, never a URL).",
    },
    // ── Repeats (sub-phase 2.5d; owner decisions 70 and 72) ────────
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/recurrence$`),
        methods: ['GET'],
        permission: 'work_items.view',
        note: "An item's place in a series: the repeat set on it, and the series it is an occurrence of.",
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/recurrence$`),
        methods: ['PUT'],
        permission: 'work_items.create',
        note: 'Set, change, hold or resume a repeat: it makes items in the caller\'s name (the usecase also asserts work_items.edit).',
    },
    {
        path: new RegExp(`^${T}\\/work-items\\/[^\\/]+\\/recurrence$`),
        methods: ['DELETE'],
        permission: 'work_items.edit',
        note: 'Stop a repeat; the items it made stay.',
    },
] as const;

// ─── Resolver ───────────────────────────────────────────────────────

export interface ResolvedRoutePermission {
    rule: RoutePermissionRule;
    permission: PermissionKey | readonly PermissionKey[];
    mode: PermissionMode;
}

/**
 * Look up the permission rule that applies to a request path + method.
 * Returns `null` for routes the map doesn't cover — callers decide
 * whether to fall back to legacy guards (Epic C.1 scope) or to fail
 * closed (a future Epic C.3 enforcement-by-default mode).
 */
export function resolveRoutePermission(
    pathname: string,
    method: string,
): ResolvedRoutePermission | null {
    const upperMethod = method.toUpperCase() as HttpMethod;
    for (const rule of ROUTE_PERMISSIONS) {
        if (!rule.path.test(pathname)) continue;
        if (rule.methods && !rule.methods.includes(upperMethod)) {
            continue;
        }
        return {
            rule,
            permission: rule.permission,
            mode: rule.mode ?? 'all',
        };
    }
    return null;
}

/**
 * Quick membership test for guard / coverage tests. True iff the path
 * matches at least one rule (regardless of method).
 */
export function isRouteCovered(pathname: string): boolean {
    return ROUTE_PERMISSIONS.some((r) => r.path.test(pathname));
}
