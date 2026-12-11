/**
 * Collaboration on a page's body (sub-phase 4.1b; docs/collaboration.md;
 * docs/porting/maps/4.1.md, "Collaboration (4.1b)"; ADR 0005 §6; ADR 0015 §2
 * and §9; owner decisions 345, 346, 357 to 363).
 *
 *   - `mintCollaborationToken`: the token route's usecase. A person who may
 *     read the page gets a 60-second token naming their sign-in session and
 *     its version, the page and the access level: `write` when they hold
 *     `pages.edit` and the page's tree takes writes (not an archived
 *     project's), else `read`. A page they cannot read is a 404.
 *   - `authorizeCollaboration`: what the collaboration server asks on every
 *     authentication, every token refresh and every change notice. It
 *     re-reads the session (live, its version current), the membership
 *     (ACTIVE in a live workspace, holding `pages.view`), and the page (live,
 *     in a tree the person may read), and answers the access the person has
 *     NOW, never more than the token's: a refresh or a notice may downgrade
 *     `write` to `read`, never the reverse.
 *   - A canvas (sub-phase 4.2a; decision 376) is a page of another kind:
 *     from 4.2b it takes collaboration through the same token and checks,
 *     and every answer names the page's kind (`PageKind`), read from the
 *     page, never from a client, so the server projects its document over
 *     the canvas schema and never over the page schema (`storeCanvasContent`).
 *   - `loadPageContentState` and `storePageContent`: the store path, the one
 *     writer of `PageContent` (ADR 0005 §6.6), as the workspace's system
 *     user. A store writes the state (base64, encrypted by the manifest,
 *     decision 346), its size and, when the state projects over the shared
 *     schema, `contentJson` and `plainText` at `PAGE_SCHEMA_REVISION`; a
 *     state that does not project keeps the stored projections (never an
 *     unvalidated one). Then one `PAGE_EDITED` entry per person the server's
 *     ten-minute window says is due (ADR 0005 §6.11), written as that person
 *     when they still resolve, else by the system user naming them by id;
 *     never what they wrote. From 4.1c the same transaction writes what the
 *     validated content names: `PageItemMention` (the work items, decision
 *     353) and the person mentions the server attributed (decision 354,
 *     `page-mention.ts`), whose bells ring after the commit. From 4.1e it
 *     locks the content row first and writes the page's versions in the same
 *     transaction (`planPageVersions`, `docs/pages.md`, "Versions"): the
 *     automatic ones by the quiet and hourly rules, and the saved and
 *     before-restore ones the collaboration server's private port asked for,
 *     each audited as the person who asked (`PAGE_VERSION_SAVED`,
 *     `PAGE_VERSION_RESTORED`; ids and numbers, never a name or text). From
 *     4.1f a changed body's search vector is replaced in the same
 *     transaction (`PageSearchVectorRepository`, decision 347).
 *
 * Written fresh for Islestone.
 */
import { emitPageEvent } from './page';
import { logEvent } from '../events/audit';
import { buildTenantSystemJobContext, resolveInitiatorContext, resolveMemberContext } from '../context-system';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { FileRepository } from '../repositories/FileRepository';
import { PageContentRepository, type LockedPageContent } from '../repositories/PageContentRepository';
import { PageItemMentionRepository } from '../repositories/PageItemMentionRepository';
import { PageRepository } from '../repositories/PageRepository';
import { PageSearchVectorRepository } from '../repositories/PageSearchVectorRepository';
import { PageVersionRepository } from '../repositories/PageVersionRepository';
import { planPageVersions, type PageVersionPlan, type PageVersionRequest, type PlannedPageVersion } from '../domain/page-version';
import { visibleProjects } from '../policies/project-visibility';
import { assertCanReadPages, mayEditPages, mayReadPages } from '../policies/page.policies';
import { assertActingAsPerson } from '../policies/person-only.policies';
import { loadReadablePage } from './page';
import { emitPageMentionBells, recordPageMentionsInTx, type PageMentionInput, type PageMentionNotice, type PageRef } from './page-mention';
import type { RequestContext } from '../types';
import type { PageKind } from '@prisma/client';
import { canvasKindOf, type CanvasKind } from '@/lib/canvas/kind';
import { runInTenantContext, runInTenantReadContext, type PrismaTx } from '@/lib/db-context';
import { unauthorized } from '@/lib/errors/types';
import {
    COLLAB_TOKEN_REFRESH_MS,
    COLLAB_TOKEN_TTL_MS,
    issueCollabToken,
    pageDocumentName,
    type CollabAccess,
    type CollabTokenClaims,
} from '@/lib/collab/token';
import type { ProjectionDrops } from '@/lib/pages/projection';
import type { CanvasDrops, CanvasOverCap } from '@/lib/canvas/projection';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { sessionIsLive } from '@/lib/security/session-liveness';

export interface CollaborationToken {
    token: string;
    documentName: string;
    access: CollabAccess;
    expiresInMs: number;
    refreshInMs: number;
}

/**
 * Mint a collaboration token for a page the caller may read. `session` is
 * the sign-in session the request's JWT names; without one there is nothing
 * to bind, so the mint is refused (401).
 */
export async function mintCollaborationToken(
    ctx: RequestContext,
    pageId: string,
    session: { userSessionId: string; sessionVersion: number } | null,
): Promise<CollaborationToken> {
    assertCanReadPages(ctx);
    assertActingAsPerson(ctx, 'Opening a page in the editor');
    if (!session) throw unauthorized('Sign in again to open this page in the editor.');
    const access = await runInTenantReadContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const { scope } = await loadReadablePage(db, ctx, v, pageId);
        const archived = scope.kind === 'project' && scope.archived;
        return mayEditPages(ctx) && !archived ? ('write' as const) : ('read' as const);
    });
    const token = issueCollabToken({
        tenantId: ctx.tenantId,
        pageId,
        userId: ctx.userId,
        userSessionId: session.userSessionId,
        sessionVersion: session.sessionVersion,
        access,
    });
    return {
        token,
        documentName: pageDocumentName(ctx.tenantId, pageId),
        access,
        expiresInMs: COLLAB_TOKEN_TTL_MS,
        refreshInMs: COLLAB_TOKEN_REFRESH_MS,
    };
}

export type CollaborationRefusal = 'SESSION' | 'MEMBERSHIP' | 'PAGE';
export type CollaborationAuthorization =
    | { ok: true; access: CollabAccess; ctx: RequestContext; displayName: string; kind: PageKind }
    | { ok: false; reason: CollaborationRefusal };

/**
 * May the person the claims name still hold a connection to this page, and
 * with which access? Never more than the claims' access. Never throws for a
 * refusal: the server closes the connection with a generic reason.
 */
export async function authorizeCollaboration(claims: CollabTokenClaims): Promise<CollaborationAuthorization> {
    if (!(await sessionIsLive(claims))) return { ok: false, reason: 'SESSION' };
    const ctx = await resolveInitiatorContext({
        tenantId: claims.tenantId,
        userId: claims.userId,
        requestId: `collab-${claims.pageId}`,
    });
    if (!ctx || !mayReadPages(ctx)) return { ok: false, reason: 'MEMBERSHIP' };
    try {
        return await runInTenantReadContext(ctx, async (db): Promise<CollaborationAuthorization> => {
            const v = await visibleProjects(ctx, db);
            const { page, scope } = await loadReadablePage(db, ctx, v, claims.pageId);
            const archived = scope.kind === 'project' && scope.archived;
            const writable = claims.access === 'write' && mayEditPages(ctx) && !archived;
            // The name carets show is read here, from the person's id, never
            // taken from what a client puts in its awareness state (ADR 0005 §5).
            const [party] = await MembershipRepository.partiesOf(db, ctx, [claims.userId]);
            return { ok: true as const, access: writable ? ('write' as const) : ('read' as const), ctx, displayName: party?.name ?? '', kind: page.kind };
        });
    } catch {
        // A deleted or invisible page (or one in an invisible project) reads as absent.
        return { ok: false, reason: 'PAGE' };
    }
}

/**
 * May this person change the page's content through the server-side write
 * path (decision 361: a restore now, an approved proposal from 6.2)? They
 * must be an ACTIVE member holding `pages.edit` and the page must be live in
 * a tree they may write. Their context, or `null` (a refusal: never a
 * fallback to the system user), with the page's kind: a text change is never
 * applied to a canvas, nor a canvas operation to a text page.
 */
export async function authorizeServerWrite(input: {
    tenantId: string;
    userId: string;
    pageId: string;
}): Promise<{ ctx: RequestContext; kind: PageKind; canvasKind: CanvasKind } | null> {
    const ctx = await resolveInitiatorContext({ tenantId: input.tenantId, userId: input.userId, requestId: `collab-apply-${input.pageId}` });
    if (!ctx || !mayEditPages(ctx)) return null;
    try {
        return await runInTenantReadContext(ctx, async (db) => {
            const v = await visibleProjects(ctx, db);
            const { page, scope } = await loadReadablePage(db, ctx, v, input.pageId);
            // A canvas's operations and restores are checked against its own kind (4.6a, decision 401).
            return scope.kind === 'project' && scope.archived ? null : { ctx, kind: page.kind, canvasKind: canvasKindOf(page.canvasKind) };
        });
    } catch {
        return null;
    }
}

/**
 * The version a restore puts back (4.1e), read as the person restoring (whose
 * context `authorizeServerWrite` answered): its id, number, content JSON and,
 * for a canvas's version, its Yjs state (4.2d), or `null` when the page holds
 * no such version.
 */
export async function loadPageVersionForRestore(
    ctx: RequestContext,
    pageId: string,
    versionId: string,
): Promise<{ id: string; number: number; contentJson: string; state: string | null } | null> {
    return runInTenantReadContext(ctx, async (db) => {
        // A canvas's version carries its Yjs state (4.2d); a text page's is `null`.
        const v = await PageVersionRepository.getWithState(db, ctx, pageId, versionId);
        return v ? { id: v.id, number: v.number, contentJson: v.contentJson, state: v.state } : null;
    });
}

/**
 * The stored Yjs state of a page, decoded from base64 (`null` while it was
 * never stored), and the page's kind (`null` when the page is gone).
 */
export async function loadPageContentState(tenantId: string, pageId: string): Promise<{ state: Uint8Array | null; stateBytes: number; kind: PageKind | null }> {
    const ctx = await buildTenantSystemJobContext({ tenantId, job: 'collab-load' });
    const row = await runInTenantReadContext(ctx, (db) => PageContentRepository.read(db, ctx, pageId));
    if (!row) return { state: null, stateBytes: 0, kind: null };
    if (!row.state) return { state: null, stateBytes: 0, kind: row.kind };
    return { state: new Uint8Array(Buffer.from(row.state, 'base64')), stateBytes: row.stateBytes, kind: row.kind };
}

export interface StoreOutcome {
    /** False when the page was gone (purged) and nothing was written. */
    stored: boolean;
    /** False when the state did not project and the stored projections were kept. */
    projected: boolean;
    stateBytes: number;
    drops: ProjectionDrops;
    /** The versions this store wrote (4.1e); `request` is the index in `versionRequests` a version answers. */
    versions: Array<{ id: string; number: number; origin: 'AUTOMATIC' | 'SAVED' | 'BEFORE_RESTORE'; request?: number }>;
}

/**
 * The store path (ADR 0005 §6.6): write `state` and its projections, then the
 * `PAGE_EDITED` entries for the people in `auditFor`. The caller (the
 * collaboration server) has already refused a state past the cap.
 */
export async function storePageContent(input: {
    tenantId: string;
    pageId: string;
    state: Uint8Array;
    auditFor: readonly string[];
    /** The page's person mentions as the server attributed them (4.1c); absent: left as stored. */
    mentions?: PageMentionInput;
    /** Who changed the document since the last store (4.1e: a version's contributors). */
    contributors?: readonly string[];
    /** Versions a person asked for through the private port (4.1e). */
    versionRequests?: readonly PageVersionRequest[];
    /** False when the document did not change since the last store (a save): the page's `contentUpdatedAt` is kept. */
    contentChanged?: boolean;
    now?: Date;
}): Promise<StoreOutcome> {
    // Loaded here, not at the top: the token route shares this module, and the
    // editor's schema (Tiptap) belongs to the collaboration server, not the app's routes.
    const { pageReferences, projectState } = await import('@/lib/pages/projection');
    const { PAGE_SCHEMA_REVISION } = await import('@/lib/pages/schema');
    const at = input.now ?? new Date();
    const sys = await buildTenantSystemJobContext({ tenantId: input.tenantId, job: 'collab-store', discriminator: input.pageId });
    // The page's own embedded files (4.4c): an image node naming any other
    // attachment is dropped by the projection, so a document can never show
    // another page's file.
    const embeddedIds = new Set(await runInTenantContext(sys, (db) => FileRepository.embeddedIdsOfPage(db, sys, input.pageId)));
    const projection = projectState(input.state, { embeddedIds });
    const references = projection.ok ? pageReferences(projection.contentJson) : null;
    const editors = await Promise.all(
        [...new Set(input.auditFor)].map(async (userId) => ({
            userId,
            ctx: await resolveMemberContext({ tenantId: input.tenantId, userId, job: 'collab-store', discriminator: input.pageId }),
        })),
    );
    const requests = input.versionRequests ?? [];
    const requesters = new Map<string, RequestContext | null>();
    for (const userId of new Set(requests.map((r) => r.actorUserId))) {
        // guardrail-allow: n+1 — one resolve per person who asked for a version (at most a few a store).
        requesters.set(userId, await resolveMemberContext({ tenantId: input.tenantId, userId, job: 'collab-store', discriminator: input.pageId }));
    }
    const mentionAuthors = new Map<string, RequestContext | null>();
    if (references && input.mentions) {
        for (const authorUserId of new Set(input.mentions.added.map((a) => a.authorUserId))) {
            // guardrail-allow: n+1 — one resolve per person who typed a mention since the last store.
            mentionAuthors.set(authorUserId, await resolveMemberContext({ tenantId: input.tenantId, userId: authorUserId, job: 'collab-store', discriminator: input.pageId }));
        }
    }
    let notices: PageMentionNotice[] = [];
    let pageRef: PageRef | null = null;
    let written: StoreOutcome['versions'] = [];
    const newContentJson = projection.ok ? JSON.stringify(projection.contentJson) : null;
    const stored = await runInTenantContext(sys, async (db) => {
        // The content row first (4.1e): the versions are planned from what it holds.
        const locked = await PageContentRepository.lockForStore(db, sys, input.pageId);
        // A canvas's document is never projected over the page schema (4.2b: `storeCanvasContent`).
        if (!locked || locked.kind !== 'TEXT') return false;
        const newest = await PageVersionRepository.newest(db, sys, input.pageId);
        const plan = planPageVersions({
            now: at,
            prevStoreAt: locked.prevStoreAt,
            prevContentJson: locked.contentJson,
            newContentJson,
            editingSince: locked.editingSince,
            accumulated: locked.contributorIds,
            storeContributors: input.contributors ?? input.auditFor,
            newest: newest ? { contentJson: newest.contentJson, createdAt: newest.createdAt } : null,
            requests,
        });
        const ok = await PageContentRepository.store(db, sys, input.pageId, {
            state: Buffer.from(input.state).toString('base64'),
            stateBytes: input.state.byteLength,
            projections: projection.ok && newContentJson !== null
                ? { contentJson: newContentJson, plainText: projection.plainText, schemaRevision: PAGE_SCHEMA_REVISION }
                : null,
            at,
            touchPage: input.contentChanged !== false,
            versioning: { editingSince: plan.editingSince, contributorIds: plan.contributorIds },
        });
        if (!ok) return false;
        // The body's search vector (4.1f, decision 347): from the validated
        // projection, in the store's transaction, only when the content
        // changed, so its time stays when a person last wrote the text
        // (decision 250's "recent"). A state that does not project keeps it.
        if (projection.ok && newContentJson !== null && newContentJson !== locked.contentJson) {
            await PageSearchVectorRepository.replaceForSource(db, sys, { pageId: input.pageId, commentId: null }, projection.plainText);
        }
        written = await writePlannedVersions(db, sys, {
            pageId: input.pageId,
            plan,
            requests,
            requesters,
            locked,
            after: newest?.number ?? 0,
            revision: PAGE_SCHEMA_REVISION,
            newState: null,
        });
        // The projections the validated content names (4.1c): the items behind
        // "Mentioned in pages", and the person mentions. A content that did not
        // validate leaves both as stored; a deleted page keeps them for a restore.
        const page = references ? await PageRepository.getAny(db, sys, input.pageId) : null;
        if (references && page && !page.deletedAt) {
            pageRef = { id: page.id, projectId: page.projectId, title: page.title };
            await PageItemMentionRepository.replaceForPage(db, sys, page.id, references.workItems);
            if (input.mentions) {
                const people = new Set(references.people);
                notices = await recordPageMentionsInTx(
                    db,
                    sys,
                    pageRef,
                    { named: input.mentions.named.filter((id) => people.has(id)), added: input.mentions.added.filter((a) => people.has(a.userId)) },
                    mentionAuthors,
                );
            }
        }
        for (const editor of editors) {
            await logEvent(db, editor.ctx ?? sys, {
                action: 'PAGE_EDITED',
                entityType: 'Page',
                entityId: input.pageId,
                details: 'Edited the page',
                detailsJson: { category: 'entity_lifecycle', entityName: 'Page', operation: 'updated', changedFields: ['content'] },
                // A contributor who no longer resolves is named by id in the
                // system user's entry, never made the actor (decision 129's spirit).
                metadata: editor.ctx ? undefined : { editorUserId: editor.userId },
            });
        }
        if (editors.length > 0) {
            // On the audit entry's window (decision 634): one per person and page in ten minutes.
            const page = await PageRepository.getAny(db, sys, input.pageId);
            if (page && !page.deletedAt) {
                for (const editor of editors) {
                    await emitPageEvent(editor.ctx ?? sys, db, 'PAGE_EDITED', page, `${page.id}:edited:${editor.userId}:${at.toISOString()}`, { editorUserId: editor.userId });
                }
            }
        }
        return true;
    });
    // After the commit: the bells and emails of the new mentions (decision 364).
    const ref = pageRef as PageRef | null;
    if (stored && ref) for (const notice of notices) await emitPageMentionBells(ref, notice);
    return { stored, projected: projection.ok, stateBytes: input.state.byteLength, drops: projection.drops, versions: stored ? written : [] };
}

/**
 * Write the versions a store planned and audit the requested ones (4.1e; the
 * canvas's since 4.2d). A text page's versions keep no state; a canvas's keep
 * the Yjs state each one names (`stateFrom`, decision 395): the previous
 * store's, this store's (`newState`) or the restore request's.
 */
async function writePlannedVersions(
    db: PrismaTx,
    sys: RequestContext,
    input: {
        pageId: string;
        plan: PageVersionPlan;
        requests: readonly PageVersionRequest[];
        requesters: ReadonlyMap<string, RequestContext | null>;
        locked: LockedPageContent;
        after: number;
        revision: number;
        /** This store's state, base64, for a canvas; `null` on a text page. */
        newState: string | null;
    },
): Promise<StoreOutcome['versions']> {
    const { plan, requests, requesters, locked } = input;
    const canvas = locked.kind === 'CANVAS';
    const stateOf = (v: PlannedPageVersion): string | null => {
        if (!canvas) return null;
        if (v.stateFrom === 'new') return input.newState;
        if (v.stateFrom === 'previous') return locked.state;
        const request = v.request === undefined ? undefined : requests[v.request];
        return request?.origin === 'BEFORE_RESTORE' ? (request.beforeState ?? null) : null;
    };
    const rows = await PageVersionRepository.insert(
        db,
        sys,
        input.pageId,
        input.after,
        plan.versions.map((v) => ({
            origin: v.origin,
            contentJson: v.contentJson,
            state: stateOf(v),
            // What the previous store left keeps its own revision; everything else was projected now.
            schemaRevision: v.origin === 'AUTOMATIC' && v.contentJson === locked.contentJson && locked.schemaRevision > 0 ? locked.schemaRevision : input.revision,
            name: v.name,
            createdByUserId: v.createdByUserId,
            contributorIds: v.contributorIds,
            createdAt: v.createdAt,
        })),
    );
    const written: StoreOutcome['versions'] = plan.versions.map((v, i) => ({ id: rows[i]!.id, number: rows[i]!.number, origin: v.origin, ...(v.request !== undefined ? { request: v.request } : {}) }));
    for (const version of written) {
        if (version.request === undefined) continue;
        const request = requests[version.request]!;
        const actor = requesters.get(request.actorUserId) ?? null;
        // A person who no longer resolves is named by id in the system user's entry, never made the actor.
        const metadata = actor ? {} : { requestedByUserId: request.actorUserId };
        if (request.origin === 'SAVED') {
            await logEvent(db, actor ?? sys, {
                action: 'PAGE_VERSION_SAVED',
                entityType: 'Page',
                entityId: input.pageId,
                details: `Saved version ${version.number}`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'PageVersion', operation: 'created' },
                metadata: { ...metadata, versionId: version.id, versionNumber: version.number, named: request.name !== null },
            });
        } else {
            await logEvent(db, actor ?? sys, {
                action: 'PAGE_VERSION_RESTORED',
                entityType: 'Page',
                entityId: input.pageId,
                details: `Restored version ${request.restored.number}`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'Page', operation: 'updated', changedFields: ['content'] },
                metadata: {
                    ...metadata,
                    versionId: request.restored.id,
                    versionNumber: request.restored.number,
                    beforeRestoreVersionId: version.id,
                    beforeRestoreVersionNumber: version.number,
                },
            });
        }
    }
    return written;
}

export interface CanvasStoreOutcome {
    /** False when the page was gone or is not a canvas, or the store was refused past a cap. */
    stored: boolean;
    stateBytes: number;
    drops: CanvasDrops;
    /** The cap the document is past: nothing was written (decision 389). */
    over: CanvasOverCap | null;
    /** The versions this store wrote (4.2d), as a text page's store answers them. */
    versions: StoreOutcome['versions'];
}

/**
 * The store path's canvas branch (sub-phase 4.2b; `docs/canvas.md`, "The
 * store path"; ADR 0016 §3; decisions 387 to 389). The collaboration server
 * calls it for a page whose stored kind is `CANVAS`.
 *
 * The document is projected over the canvas schema (`projectCanvasDoc`):
 * records the schema refuses are dropped and counted, never stored in a
 * projection; past a cap (2,000 shapes, 4,000 bindings) NOTHING is written
 * and the outcome names the cap, so the server can tell the editors and
 * refuse later changes. Otherwise one transaction, as the workspace's
 * system user, locks the content row, re-checks that the page is a canvas,
 * and writes the state (base64, encrypted by the manifest), `contentJson`
 * (the validated records), `plainText` (each shape's text sanitised, in
 * reading order) at `CANVAS_SCHEMA_REVISION`, and the page's
 * `contentUpdatedAt` when the document changed, then one `PAGE_EDITED` per
 * person the ten-minute window says is due, exactly as for a text page.
 *
 * Since 4.2c the same transaction writes the work items its work item shapes
 * name as `PageItemMention` rows (decision 392), as a text page's store does.
 *
 * Since 4.2d (decisions 395 and 396) the same transaction also plans and
 * writes the canvas's versions exactly as a text page's (`planPageVersions`
 * over the canvas's `contentJson`; the quiet, hourly, saved and
 * before-restore versions), each keeping the Yjs state it names beside the
 * projection, and, when the content changed, the canvas's plain text as the
 * page body's search vector (`PageSearchVectorRepository.replaceForSource`).
 * A canvas holds no person mention, so it records none.
 */
export async function storeCanvasContent(input: {
    tenantId: string;
    pageId: string;
    state: Uint8Array;
    auditFor: readonly string[];
    /** False when the document did not change since the last store: `contentUpdatedAt` is kept. */
    contentChanged?: boolean;
    /** Who changed the document since the last store (a version's contributors, 4.2d). */
    contributors?: readonly string[];
    /** Versions a person asked for through the private port (4.2d). */
    versionRequests?: readonly PageVersionRequest[];
    now?: Date;
}): Promise<CanvasStoreOutcome> {
    const Y = await import('yjs');
    const { projectCanvasDoc } = await import('@/lib/canvas/projection');
    const { CANVAS_SCHEMA_REVISION } = await import('@/lib/canvas/schema');
    const doc = new Y.Doc();
    try {
        Y.applyUpdate(doc, input.state);
        const sys = await buildTenantSystemJobContext({ tenantId: input.tenantId, job: 'collab-store', discriminator: input.pageId });
        // The canvas's own embedded files (4.4c): an asset naming any other attachment is dropped.
        // The canvas's own embedded files (4.4c) and its kind (4.6a, decision 401): a shape the kind does not admit is dropped.
        const { embeddedIds, canvasKind } = await runInTenantContext(sys, async (db) => ({
            embeddedIds: new Set(await FileRepository.embeddedIdsOfPage(db, sys, input.pageId)),
            canvasKind: await PageContentRepository.canvasKindOf(db, sys, input.pageId),
        }));
        const projection = projectCanvasDoc(doc, canvasKindOf(canvasKind), { embeddedIds });
        if (projection.over) return { stored: false, stateBytes: input.state.byteLength, drops: projection.drops, over: projection.over, versions: [] };
        const plainText = projection.texts.map((text) => sanitizePlainText(text)).filter((text) => text !== '').join('\n');
        const contentJson = JSON.stringify(projection.content);
        const at = input.now ?? new Date();
        const editors = await Promise.all(
            [...new Set(input.auditFor)].map(async (userId) => ({
                userId,
                ctx: await resolveMemberContext({ tenantId: input.tenantId, userId, job: 'collab-store', discriminator: input.pageId }),
            })),
        );
        const requests = input.versionRequests ?? [];
        const requesters = new Map<string, RequestContext | null>();
        for (const userId of new Set(requests.map((r) => r.actorUserId))) {
            // guardrail-allow: n+1 — one resolve per person who asked for a version (at most a few a store).
            requesters.set(userId, await resolveMemberContext({ tenantId: input.tenantId, userId, job: 'collab-store', discriminator: input.pageId }));
        }
        const state = Buffer.from(input.state).toString('base64');
        let written: StoreOutcome['versions'] = [];
        const stored = await runInTenantContext(sys, async (db) => {
            const locked = await PageContentRepository.lockForStore(db, sys, input.pageId);
            if (!locked || locked.kind !== 'CANVAS') return false;
            const newest = await PageVersionRepository.newest(db, sys, input.pageId);
            const plan = planPageVersions({
                now: at,
                prevStoreAt: locked.prevStoreAt,
                prevContentJson: locked.contentJson,
                newContentJson: contentJson,
                editingSince: locked.editingSince,
                accumulated: locked.contributorIds,
                storeContributors: input.contributors ?? input.auditFor,
                newest: newest ? { contentJson: newest.contentJson, createdAt: newest.createdAt } : null,
                requests,
            });
            const ok = await PageContentRepository.store(db, sys, input.pageId, {
                state,
                stateBytes: input.state.byteLength,
                projections: { contentJson, plainText, schemaRevision: CANVAS_SCHEMA_REVISION },
                at,
                touchPage: input.contentChanged !== false,
                versioning: { editingSince: plan.editingSince, contributorIds: plan.contributorIds },
            });
            if (!ok) return false;
            // The canvas's text as the page body's search vector (4.2d, decision
            // 396): in the store's transaction, only when the content changed, so
            // its time stays when a person last wrote on the canvas (decision 250).
            if (contentJson !== locked.contentJson) {
                await PageSearchVectorRepository.replaceForSource(db, sys, { pageId: input.pageId, commentId: null }, plainText);
            }
            written = await writePlannedVersions(db, sys, {
                pageId: input.pageId,
                plan,
                requests,
                requesters,
                locked,
                after: newest?.number ?? 0,
                revision: CANVAS_SCHEMA_REVISION,
                newState: state,
            });
            // The work items its work item shapes name (4.2c, decision 392): 4.1c's
            // projection behind an item's "Mentioned in pages and canvases",
            // exactly as a text page's mentions. A deleted canvas keeps its rows
            // for a restore, as a deleted page does.
            const page = await PageRepository.getAny(db, sys, input.pageId);
            if (page && !page.deletedAt) await PageItemMentionRepository.replaceForPage(db, sys, page.id, projection.workItemIds);
            for (const editor of editors) {
                await logEvent(db, editor.ctx ?? sys, {
                    action: 'PAGE_EDITED',
                    entityType: 'Page',
                    entityId: input.pageId,
                    details: 'Edited the canvas',
                    detailsJson: { category: 'entity_lifecycle', entityName: 'Page', operation: 'updated', changedFields: ['content'] },
                    metadata: editor.ctx ? undefined : { editorUserId: editor.userId },
                });
                if (page && !page.deletedAt) {
                    await emitPageEvent(editor.ctx ?? sys, db, 'PAGE_EDITED', page, `${page.id}:edited:${editor.userId}:${at.toISOString()}`, { editorUserId: editor.userId });
                }
            }
            return true;
        });
        return { stored, stateBytes: input.state.byteLength, drops: projection.drops, over: null, versions: stored ? written : [] };
    } finally {
        doc.destroy();
    }
}
