/**
 * What the page views read on the server (sub-phase 4.1a): the request
 * context (`getTenantCtx`, the same gates the API asks), a tree with its top
 * level and the writes it offers (`pageAffordances`, the predicates the
 * usecases assert), or a page with its breadcrumb, and the trees a page may
 * move to (the workspace's and every live, unarchived project the caller
 * sees). Since 4.1c a page also reads, for a caller who reads work items, the
 * view configuration "Create work item" opens the create dialog with and
 * whether it is offered (`mayCreateWorkItems`, the predicate the create
 * asserts). A caller without `pages.view`, an unknown or invisible project and
 * an unknown, deleted or invisible page are a 404. Since 4.1e a page's
 * versions page and its print view read here too. Since 4.2c a canvas also
 * reads what it offers with work items (`canvasAffordances`).
 *
 * Written fresh for Islestone.
 */
import { notFound } from 'next/navigation';

import { getTenantCtx } from '@/app-layer/context';
import { canvasAffordances } from '@/app-layer/policies/canvas.policies';
import { canvasKindOffer, electricalCanvasTools } from '@/app-layer/policies/electrical.policies';
import { mayReadPages } from '@/app-layer/policies/page.policies';
import { mayCreateWorkItems } from '@/app-layer/policies/recurrence.policies';
import { mayReadWorkItems } from '@/app-layer/policies/work-item.policies';
import { mayReadWorkConfig } from '@/app-layer/policies/work-config.policies';
import type { RequestContext } from '@/app-layer/types';
import { electricalDesignOn } from '@/app-layer/usecases/electrical-design-settings';
import { getPage, getPageTree } from '@/app-layer/usecases/page';
import { listPageVersions, printPage } from '@/app-layer/usecases/page-version';
import { listProjects } from '@/app-layer/usecases/project';
import { getWorkItemViewConfig } from '@/app-layer/usecases/work-item-views';
import { isAppError } from '@/lib/errors/types';
import type { CanvasAffordances } from '@/lib/canvas/work-items';
import type { CanvasKindOffer } from '@/lib/electrical/types';
import type { PageAffordances, PageChildren, PageDetail, PageScope, PageTreeOption } from '@/lib/pages/types';
import type { PageVersionsData } from '@/lib/pages/versions';
import type { WorkItemViewConfig } from '@/lib/work-items/types';

async function or404<T>(read: () => Promise<T>): Promise<T> {
    try {
        return await read();
    } catch (err) {
        if (isAppError(err) && (err.status === 404 || err.status === 403)) notFound();
        throw err;
    }
}

/** The workspace's tree and every live, unarchived project the caller sees, by name. */
async function moveTrees(ctx: RequestContext, workspaceLabel: string): Promise<PageTreeOption[]> {
    const projects = mayReadWorkConfig(ctx) ? await listProjects(ctx) : [];
    return [
        { key: { kind: 'workspace' }, label: workspaceLabel },
        ...projects.map((p) => ({ key: { kind: 'project' as const, projectId: p.id }, label: `${p.name} (${p.keyPrefix})` })),
    ];
}

export interface PageTreePageData {
    scope: PageScope;
    children: PageChildren;
    affordances: PageAffordances;
    trees: PageTreeOption[];
    /** What "New canvas" offers (decision 401): an electrical design and the starter while the setting is on. */
    canvasKinds: CanvasKindOffer;
}

/** Workspace pages (`keyPrefix` absent) or a project's Pages, by its key prefix. */
export async function pageTreePageContext(tenantSlug: string, keyPrefix: string | null, workspaceLabel: string): Promise<PageTreePageData> {
    return or404(async () => {
        const ctx = await getTenantCtx({ tenantSlug });
        if (!mayReadPages(ctx)) notFound();
        let ref: Parameters<typeof getPageTree>[1] = { kind: 'workspace' };
        if (keyPrefix !== null) {
            if (!mayReadWorkConfig(ctx)) notFound();
            const project = (await listProjects(ctx, { includeArchived: true })).find((p) => p.keyPrefix === keyPrefix);
            if (!project) notFound();
            ref = { kind: 'project', projectId: project.id };
        }
        const tree = await getPageTree(ctx, ref);
        const canvasKinds = canvasKindOffer(ctx, tree.affordances.create && (await electricalDesignOn(ctx)));
        return { ...tree, trees: await moveTrees(ctx, workspaceLabel), canvasKinds };
    });
}

/** What a page's references read of work items (4.1c): nothing for a caller who reads none. */
export interface PageWorkContext {
    config: WorkItemViewConfig;
    /** "Create work item" is offered. */
    createItems: boolean;
}

export async function pagePageContext(
    tenantSlug: string,
    pageId: string,
    workspaceLabel: string,
): Promise<{ detail: PageDetail; trees: PageTreeOption[]; work: PageWorkContext | null; canvas: CanvasAffordances | null; electrical: boolean }> {
    return or404(async () => {
        const ctx = await getTenantCtx({ tenantSlug });
        if (!mayReadPages(ctx)) notFound();
        const detail = await getPage(ctx, pageId);
        const work = mayReadWorkItems(ctx) ? { config: await getWorkItemViewConfig(ctx), createItems: mayCreateWorkItems(ctx) } : null;
        // What a canvas offers (4.2c's work-item writes, 4.2d's Tidy up and export), asked here with the predicates the routes assert.
        const canvas = detail.page.kind === 'CANVAS'
            ? canvasAffordances(ctx, { archived: detail.scope.kind === 'project' && detail.scope.archived })
            : null;
        // An electrical design canvas's tool group and inspector (decision 411): the setting on and the canvas of that kind.
        const electrical =
            detail.page.canvasKind === 'ELECTRICAL_DESIGN' && electricalCanvasTools(ctx, { canvasKind: detail.page.canvasKind, settingOn: await electricalDesignOn(ctx) });
        return { detail, trees: await moveTrees(ctx, workspaceLabel), work, canvas, electrical };
    });
}

/** A page's versions (4.1e; a canvas's since 4.2d). */
export async function pageVersionsPageContext(tenantSlug: string, pageId: string): Promise<PageVersionsData> {
    return or404(async () => {
        const ctx = await getTenantCtx({ tenantSlug });
        if (!mayReadPages(ctx)) notFound();
        return listPageVersions(ctx, pageId);
    });
}

/**
 * The print view's data (4.1e, decision 365): the sanitised HTML of the
 * stored content, and an electrical design's drawing and tables (4.6d), or
 * its documentation pack (`pack`, 4.6g); the read is audited. `readsItems`: whether linked symbols' item keys are read.
 */
export async function pagePrintContext(tenantSlug: string, pageId: string, options: { pack?: boolean } = {}): Promise<Awaited<ReturnType<typeof printPage>> & { readsItems: boolean }> {
    return or404(async () => {
        const ctx = await getTenantCtx({ tenantSlug });
        if (!mayReadPages(ctx)) notFound();
        return { ...(await printPage(ctx, pageId, options)), readsItems: mayReadWorkItems(ctx) };
    });
}
