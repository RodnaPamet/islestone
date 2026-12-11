/**
 * Page versions, the export and the print view (sub-phase 4.1e;
 * docs/pages.md, "Versions" and "Export and print"; docs/porting/maps/4.1.md,
 * "Versions (decisions 348 to 350; 4.1e)" and "Export (decision 365; 4.1e)";
 * ADR 0015 §4 and §11; owner decisions 348 to 350, 361 and 365).
 *
 *   - `listPageVersions` (`GET /pages/:id/versions`, `pages.view`): a page's
 *     versions, newest first, without their content, and what the caller may
 *     do (`save`, `restore`: a person who edits pages, on a text page in a
 *     writable tree), with the people's names for a reader of work items.
 *   - `getPageVersionContent` (`GET /pages/:id/versions/:versionId`,
 *     `pages.view`; `current` is the page's stored content): the content as
 *     Markdown (the compare's input, decision 350) and sanitised HTML (the
 *     view), with references resolved under the caller's visibility.
 *   - `savePageVersion` (`POST /pages/:id/versions`, `pages.edit`) and
 *     `restorePageVersion` (`POST /pages/:id/versions/:versionId/restore`,
 *     `pages.edit`): a person's act, sent to the collaboration server's
 *     private port (decision 361), which records the version in the store
 *     path's own transaction and audits it as the person
 *     (`PAGE_VERSION_SAVED`, `PAGE_VERSION_RESTORED`). The app never writes
 *     `PageVersion` or `PageContent` itself. An archived project's page is
 *     refused (409 `PROJECT_ARCHIVED`); the server unreachable is a 503 and
 *     changes nothing.
 *   - Canvases (4.2d, decision 395): a canvas's versions are listed, saved
 *     and restored the same way. Its content answers `canvas.records` (the
 *     version's validated records, drawn read-only by the versions view and
 *     compared with `computeCanvasDiff`) beside its texts as a list
 *     (`markdown`, `html`).
 *   - `exportPageMarkdown` (`GET /pages/:id/export?format=md`, `pages.view`)
 *     and `printPage` (the print view, `/t/<slug>/pages/<id>/print`): the
 *     page's stored content as Markdown (decision 365) or sanitised HTML,
 *     each audited `PAGE_EXPORTED` (the format; never the text). A canvas
 *     exports its title and its shape texts as a list (decision 384's
 *     companion; its drawing is exported in the browser as PNG or SVG).
 *
 * References follow 4.1c's rule 8: item keys and people's names only for a
 * reader of work items; anything else reads "No access" or "Unknown person".
 *
 * Written fresh for Islestone.
 */
import { logEvent } from '../events/audit';
import { formatKey } from '../domain/work-item-key';
import { appLink } from '../notifications/app-link';
import { mayEditPages, assertCanEditPages, assertCanReadPages } from '../policies/page.policies';
import { visibleProjects, type ProjectVisibility } from '../policies/project-visibility';
import { assertActingAsPerson } from '../policies/person-only.policies';
import { mayReadWorkItems } from '../policies/work-item.policies';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { ElectricalDesignSettingsRepository } from '../repositories/ElectricalDesignSettingsRepository';
import { FileRepository } from '../repositories/FileRepository';
import { PageContentRepository } from '../repositories/PageContentRepository';
import { PageRepository, type PageRow } from '../repositories/PageRepository';
import { PageVersionRepository, PAGE_VERSIONS_TAKE } from '../repositories/PageVersionRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { loadReadablePage, toPageDto } from './page';
import { EMPTY_PAGE_CONTENT_JSON } from '../domain/page-version';
import { applyPageChange, CollaborationRefusedError } from '@/lib/collab/internal';
import { runInTenantContext, runInTenantReadContext, type PrismaTx } from '@/lib/db-context';
import { ConflictError, ValidationError, notFound } from '@/lib/errors/types';
import { escapeMarkdownText, pageToMarkdown, referenceIdsOf, type PageJsonNode, type PageReferenceResolver } from '@/lib/pages/markdown';
import { pageToHtml } from '@/lib/pages/page-html';
import { pagePath } from '@/lib/pages/paths';
import { pageTextLabels } from '@/lib/pages/text-labels';
import { canvasContentRecords, canvasRecordTexts } from '@/lib/canvas/restore';
import type { CanvasRecord } from '@/lib/canvas/schema';
import { electricalTablesOf, type ElectricalTables } from '@/lib/electrical/tables';
import { electricalPackOf, planPackUnderlays, type ElectricalPack, type PackUnderlayLine } from '@/lib/electrical/pack';
import { ATTACHMENTS_PER_PARENT } from '@/lib/files/attachments';
import { canvasKindOf } from '@/lib/canvas/kind';
import type { PageScope } from '@/lib/pages/types';
import {
    CURRENT_VERSION_ID,
    PAGE_VERSION_NAME_MAX,
    type PageVersionContentData,
    type PageVersionsData,
    type PageVersionWriteData,
} from '@/lib/pages/versions';
import { sanitizePlainText } from '@/lib/security/sanitize';
import type { SanitizedHtml } from '@/lib/security/sanitized-html';

/** At most this many references of each kind are resolved for one content (the projection's own bound). */
const REFERENCES_MAX = 500;
/** At most this many people are named in a version list. */
const PEOPLE_MAX = 500;

function versionNotFound(): never {
    throw notFound('Version not found', { reason: 'PAGE_VERSION_NOT_FOUND' });
}

function archived(scope: PageScope): boolean {
    return scope.kind === 'project' && scope.archived;
}

/** May the caller save or restore here: a person who edits pages, on a text page in a writable tree. */
function mayWriteVersions(ctx: RequestContext, page: PageRow, scope: PageScope): boolean {
    return mayEditPages(ctx) && !archived(scope) && !ctx.apiKeyId;
}

function parseContent(raw: string | null): PageJsonNode {
    if (!raw) return JSON.parse(EMPTY_PAGE_CONTENT_JSON) as PageJsonNode;
    try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === 'object' ? (parsed as PageJsonNode) : (JSON.parse(EMPTY_PAGE_CONTENT_JSON) as PageJsonNode);
    } catch {
        return JSON.parse(EMPTY_PAGE_CONTENT_JSON) as PageJsonNode;
    }
}

/**
 * What a content's references read for this caller, under their visibility:
 * items and people only for a reader of work items (4.1c rule 8). `absolute`
 * links (the export, a file read outside the app) go through `appLink`.
 */
async function resolveReferences(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, doc: PageJsonNode, absolute: boolean): Promise<PageReferenceResolver> {
    const ids = referenceIdsOf(doc);
    const slug = ctx.tenantSlug ?? '';
    const link = (path: string) => (absolute ? appLink(path) : path);
    const readsWork = mayReadWorkItems(ctx);
    const [items, pages, people] = await Promise.all([
        readsWork ? WorkItemRepository.refsByIds(db, ctx, v, ids.workItems.slice(0, REFERENCES_MAX)) : Promise.resolve([]),
        PageRepository.refsByIds(db, ctx, v, ids.pages.slice(0, REFERENCES_MAX)),
        readsWork ? MembershipRepository.partiesOf(db, ctx, ids.people.slice(0, REFERENCES_MAX)) : Promise.resolve([]),
    ]);
    const itemById = new Map(items.map((r) => [r.id, formatKey(r.project.keyPrefix, r.number)]));
    const pageById = new Map(pages.map((p) => [p.id, p.title]));
    const nameById = new Map(people.filter((p) => p.name).map((p) => [p.userId, p.name as string]));
    return {
        item: (id) => {
            const key = itemById.get(id);
            return key ? { key, href: link(`/t/${slug}/work-items/${encodeURIComponent(key)}`) } : null;
        },
        page: (id) => {
            const title = pageById.get(id);
            return title !== undefined ? { title, href: link(`/t/${slug}${pagePath(id)}`) } : null;
        },
        person: (id) => nameById.get(id) ?? null,
    };
}

/** A canvas's export: its title and its shape texts as a list (its drawing is exported in the browser, 4.2d). */
function canvasMarkdown(title: string, plainText: string | null): string {
    const lines = (plainText ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
    return `${[`# ${escapeMarkdownText(title)}`, ...(lines.length > 0 ? ['', ...lines.map((l) => `- ${escapeMarkdownText(l)}`)] : [])].join('\n')}\n`;
}

function canvasDoc(plainText: string | null): PageJsonNode {
    const lines = (plainText ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.length === 0
        ? { type: 'doc', content: [] }
        : { type: 'doc', content: [{ type: 'bulletList', content: lines.map((text) => ({ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })) }] };
}

// ─── Reads ────────────────────────────────────────────────────────────────

export async function listPageVersions(ctx: RequestContext, pageId: string): Promise<PageVersionsData> {
    assertCanReadPages(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const { page, scope } = await loadReadablePage(db, ctx, v, pageId);
        const rows = await PageVersionRepository.list(db, ctx, page.id, PAGE_VERSIONS_TAKE + 1);
        const shown = rows.slice(0, PAGE_VERSIONS_TAKE);
        const named = new Set<string>();
        for (const r of shown) {
            if (r.createdByUserId) named.add(r.createdByUserId);
            for (const id of r.contributorIds) named.add(id);
        }
        const parties = mayReadWorkItems(ctx) ? await MembershipRepository.partiesOf(db, ctx, [...named].slice(0, PEOPLE_MAX)) : [];
        const write = mayWriteVersions(ctx, page, scope);
        return {
            page: toPageDto(page),
            currentAt: page.contentUpdatedAt ? page.contentUpdatedAt.toISOString() : null,
            versions: shown.map((r) => ({
                id: r.id,
                number: r.number,
                origin: r.origin,
                name: r.name,
                createdAt: r.createdAt.toISOString(),
                createdByUserId: r.createdByUserId,
                contributorIds: r.contributorIds,
            })),
            truncated: rows.length > PAGE_VERSIONS_TAKE,
            people: Object.fromEntries(parties.filter((p) => p.name).map((p) => [p.userId, p.name as string])),
            readsWorkItems: mayReadWorkItems(ctx),
            affordances: { save: write, restore: write },
        };
    });
}

export async function getPageVersionContent(ctx: RequestContext, pageId: string, versionId: string): Promise<PageVersionContentData> {
    assertCanReadPages(ctx);
    const labels = pageTextLabels();
    return runInTenantReadContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const { page } = await loadReadablePage(db, ctx, v, pageId);
        if (versionId === CURRENT_VERSION_ID) {
            const stored = await PageContentRepository.readProjection(db, ctx, page.id);
            if (page.kind === 'CANVAS') {
                const doc = canvasDoc(stored?.plainText ?? null);
                const refs = await resolveReferences(db, ctx, v, doc, false);
                const records = stored?.contentJson ? canvasContentRecords(stored.contentJson) : new Map();
                return {
                    id: CURRENT_VERSION_ID,
                    number: null,
                    markdown: pageToMarkdown(doc, refs, labels),
                    html: pageToHtml(doc, refs, labels),
                    canvas: { records: [...(records ?? new Map()).values()] },
                };
            }
            const doc = parseContent(stored?.contentJson ?? null);
            const refs = await resolveReferences(db, ctx, v, doc, false);
            return { id: CURRENT_VERSION_ID, number: null, markdown: pageToMarkdown(doc, refs, labels), html: pageToHtml(doc, refs, labels) };
        }
        const version = await PageVersionRepository.get(db, ctx, page.id, versionId);
        if (!version) versionNotFound();
        if (page.kind === 'CANVAS') {
            // The stored projection's records (decision 395); its texts in reading order, as the store wrote them.
            const records = [...(canvasContentRecords(version.contentJson) ?? new Map()).values()];
            const doc = canvasDoc(canvasRecordTexts(records, canvasKindOf(page.canvasKind)).map((text) => sanitizePlainText(text)).join('\n'));
            const refs = await resolveReferences(db, ctx, v, doc, false);
            return { id: version.id, number: version.number, markdown: pageToMarkdown(doc, refs, labels), html: pageToHtml(doc, refs, labels), canvas: { records } };
        }
        const doc = parseContent(version.contentJson);
        const refs = await resolveReferences(db, ctx, v, doc, false);
        return { id: version.id, number: version.number, markdown: pageToMarkdown(doc, refs, labels), html: pageToHtml(doc, refs, labels) };
    });
}

// ─── Writes (through the collaboration server) ────────────────────────────

/** The page a save or restore may change, read and checked as the caller. */
async function loadVersionablePage(ctx: RequestContext, pageId: string, versionId?: string): Promise<{ page: PageRow; version: { id: string; number: number } | null }> {
    return runInTenantReadContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const { page, scope } = await loadReadablePage(db, ctx, v, pageId);
        if (archived(scope)) throw new ConflictError('The project is archived; unarchive it to change its pages.', { reason: 'PROJECT_ARCHIVED' });
        if (versionId === undefined) return { page, version: null };
        const version = await PageVersionRepository.get(db, ctx, page.id, versionId);
        if (!version) versionNotFound();
        return { page, version: { id: version.id, number: version.number } };
    });
}

export async function savePageVersion(ctx: RequestContext, pageId: string, input: { name?: string | null }): Promise<PageVersionWriteData> {
    assertCanEditPages(ctx);
    assertActingAsPerson(ctx, 'Saving a version');
    const name = input.name ? sanitizePlainText(input.name).replace(/\s+/g, ' ').trim() : '';
    if (name.length > PAGE_VERSION_NAME_MAX) {
        throw new ValidationError(`A version's name is at most ${PAGE_VERSION_NAME_MAX} characters.`, { reason: 'VERSION_NAME_TOO_LONG' });
    }
    const { page } = await loadVersionablePage(ctx, pageId);
    const answer = await applyPageChange({
        tenantId: ctx.tenantId,
        pageId: page.id,
        actorUserId: ctx.userId,
        change: { kind: 'saveVersion', name: name.length > 0 ? name : null },
    }).catch(refusedAsNotFound);
    return { version: answer.version ?? null };
}

export async function restorePageVersion(ctx: RequestContext, pageId: string, versionId: string): Promise<PageVersionWriteData> {
    assertCanEditPages(ctx);
    assertActingAsPerson(ctx, 'Restoring a version');
    const { page, version } = await loadVersionablePage(ctx, pageId, versionId);
    const answer = await applyPageChange({
        tenantId: ctx.tenantId,
        pageId: page.id,
        actorUserId: ctx.userId,
        change: { kind: 'restoreVersion', versionId: version!.id },
    }).catch(refusedAsNotFound);
    return { version: answer.version ?? version, beforeRestoreVersion: answer.beforeRestoreVersion ?? null };
}

/** The collaboration server found no such version (deleted by a cascade meanwhile): a 404. */
function refusedAsNotFound(err: unknown): never {
    if (err instanceof CollaborationRefusedError && err.refusal === 'not_found') versionNotFound();
    throw err;
}

// ─── Export and print ─────────────────────────────────────────────────────

async function auditExport(ctx: RequestContext, page: PageRow, format: 'md' | 'print' | 'pack'): Promise<void> {
    await runInTenantContext(ctx, (db) =>
        logEvent(db, ctx, {
            action: 'PAGE_EXPORTED',
            entityType: 'Page',
            entityId: page.id,
            details: format === 'md' ? 'Exported the page as Markdown' : format === 'pack' ? "Opened the electrical design's documentation pack to print" : 'Opened the page to print',
            detailsJson: { category: 'data_lifecycle', operation: 'exported', recordCount: 1, model: 'Page', reason: format },
            metadata: { format },
        }),
    );
}

/** The page as a Markdown file: its title, then its content (decision 365). */
export async function exportPageMarkdown(ctx: RequestContext, pageId: string): Promise<{ filename: string; body: string }> {
    assertCanReadPages(ctx);
    const labels = pageTextLabels();
    const { page, body } = await runInTenantReadContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const { page } = await loadReadablePage(db, ctx, v, pageId);
        const stored = await PageContentRepository.readProjection(db, ctx, page.id);
        if (page.kind === 'CANVAS') return { page, body: canvasMarkdown(page.title, stored?.plainText ?? null) };
        const doc = parseContent(stored?.contentJson ?? null);
        const refs = await resolveReferences(db, ctx, v, doc, true);
        return { page, body: pageToMarkdown(doc, refs, labels, page.title) };
    });
    await auditExport(ctx, page, 'md');
    return { filename: markdownFilename(page.title), body };
}

/**
 * An electrical design's print view (4.6d, decision 408): the stored
 * projection's records (the drawing, drawn read-only in the browser) and the
 * title block, string table and bill of materials read from them by the same
 * pure functions the side panel runs (`electricalTablesOf`; 4.6c's rule 2).
 * Nothing is stored; a record the canvas schema refuses leaves the drawing
 * empty, as the versions read does.
 */
export interface ElectricalPrintData {
    records: CanvasRecord[];
    tables: ElectricalTables;
    /**
     * The documentation pack (4.6g, decision 408), when the print view was
     * opened as the pack (`?view=pack`): what `electricalPackOf` reads from the
     * same records, and the canvas's own listed files, its datasheets, and its
     * underlays with whether the drawing draws each (owner decision 593: the
     * browser draws an underlay from its file's checked preview copy, so only
     * one whose file is available with that copy; the rest are named).
     */
    pack: { model: ElectricalPack; datasheets: ElectricalPackDatasheet[]; datasheetsNotListed: number; underlays: PackUnderlayLine[] } | null;
}

/** A file on an electrical design canvas, as its pack lists it. */
export interface ElectricalPackDatasheet {
    name: string;
    bytes: number;
    state: 'available' | 'checking' | 'held';
}

/**
 * The print view's data: the title and the sanitised HTML of the stored
 * content, and for an electrical design canvas whose workspace has the
 * setting on (decision 411), its drawing and tables (4.6d).
 */
export async function printPage(
    ctx: RequestContext,
    pageId: string,
    options: { pack?: boolean } = {},
): Promise<{ title: string; html: SanitizedHtml; contentUpdatedAt: string | null; electrical: ElectricalPrintData | null }> {
    assertCanReadPages(ctx);
    const labels = pageTextLabels();
    const out = await runInTenantReadContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const { page } = await loadReadablePage(db, ctx, v, pageId);
        const stored = await PageContentRepository.readProjection(db, ctx, page.id);
        const doc = page.kind === 'CANVAS' ? canvasDoc(stored?.plainText ?? null) : parseContent(stored?.contentJson ?? null);
        const refs = await resolveReferences(db, ctx, v, doc, false);
        let electrical: ElectricalPrintData | null = null;
        if (page.kind === 'CANVAS' && page.canvasKind === 'ELECTRICAL_DESIGN' && (await ElectricalDesignSettingsRepository.enabled(db, ctx))) {
            const records = [...(stored?.contentJson ? (canvasContentRecords(stored.contentJson) ?? new Map<string, CanvasRecord>()) : new Map<string, CanvasRecord>()).values()];
            let pack: ElectricalPrintData['pack'] = null;
            if (options.pack) {
                const model = electricalPackOf(records);
                const files = await FileRepository.pagePackFiles(db, ctx, page.id);
                const underlayRows = await FileRepository.pageUnderlayFiles(db, ctx, page.id, model.underlays.flatMap((u) => (u.attachmentId ? [u.attachmentId] : [])));
                const underlayFiles = new Map(
                    underlayRows.map((r) => [
                        r.id,
                        { name: r.storedFile.fileName, sha256: r.storedFile.sha256, check: r.storedFile.check, allowed: r.storedFile.allowedAt !== null, preview: r.storedFile.previewKey !== null },
                    ]),
                );
                pack = {
                    model,
                    datasheets: files.slice(0, ATTACHMENTS_PER_PARENT).map((r) => {
                        const f = r.storedFile;
                        const state: ElectricalPackDatasheet['state'] = f.check === 'CLEAN' || (f.check === 'UNCHECKED' && f.allowedAt !== null) ? 'available' : f.check === 'PENDING' ? 'checking' : 'held';
                        return { name: f.fileName, bytes: Number(f.byteCount), state };
                    }),
                    datasheetsNotListed: Math.max(0, files.length - ATTACHMENTS_PER_PARENT),
                    // The print view's browser draws every drawable underlay: no PDF limit applies.
                    underlays: planPackUnderlays(model.underlays, underlayFiles),
                };
                electrical = { records, tables: model.tables, pack };
            } else electrical = { records, tables: electricalTablesOf(records), pack: null };
        }
        return { page, html: pageToHtml(doc, refs, labels), electrical };
    });
    await auditExport(ctx, out.page, out.electrical?.pack ? 'pack' : 'print');
    return { title: out.page.title, html: out.html, contentUpdatedAt: out.page.contentUpdatedAt ? out.page.contentUpdatedAt.toISOString() : null, electrical: out.electrical };
}

/** A safe file name from a title: letters, digits, spaces and dashes, at most 80, `.md`. */
export function markdownFilename(title: string): string {
    const base = title
        .normalize('NFKD')
        .replace(/[^\p{L}\p{N} _-]+/gu, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80)
        .trim();
    return `${base.length > 0 ? base : 'page'}.md`;
}
