/**
 * What the checklist pages read on the server (sub-phase 4.5a;
 * `docs/porting/maps/4.5.md`, "The UI"): the request context
 * (`getTenantCtx`, the gates the API asks), whether the viewer reads
 * checklists at all (a 404 otherwise, as every refused page), the writes the
 * page offers (`checklistAffordances`, the predicates the usecases assert),
 * the visible projects, and for the editor the checklist itself and the
 * failure item types it may name. Nothing here is decided in a component.
 *
 * Written fresh for Islestone.
 */
import { notFound } from 'next/navigation';

import { getTenantCtx } from '@/app-layer/context';
import { checklistAffordances, mayManageChecklistsOf, mayReadChecklists } from '@/app-layer/policies/checklist.policies';
import { mayReadWorkItems } from '@/app-layer/policies/work-item.policies';
import { getChecklist, listChecklistProjects, type ChecklistProjectRef } from '@/app-layer/usecases/checklist';
import { getChecklistRecord } from '@/app-layer/usecases/checklist-record';
import { getWorkItemViewConfig } from '@/app-layer/usecases/work-item-views';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import type { RequestContext } from '@/app-layer/types';
import type { ChecklistAffordances, ChecklistData } from '@/lib/checklists/types';
import type { ChecklistRecordData } from '@/lib/checklists/record-types';
import type { WorkItemViewConfig } from '@/lib/work-items/types';
import { isAppError } from '@/lib/errors/types';

/** A failure item type the editor offers. */
export interface ChecklistTypeOption {
    id: string;
    name: string;
}

async function orNotFound<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (err) {
        if (isAppError(err) && (err.status === 404 || err.status === 403)) notFound();
        throw err;
    }
}

async function readerContext(tenantSlug: string): Promise<RequestContext> {
    const ctx = await getTenantCtx({ tenantSlug });
    if (!mayReadChecklists(ctx)) notFound();
    return ctx;
}

/** The live types a check's failure item may take; none for a viewer who may not read the configuration. */
async function typeOptions(ctx: RequestContext): Promise<ChecklistTypeOption[]> {
    try {
        return (await listWorkItemTypes(ctx)).map((t) => ({ id: t.id, name: t.name }));
    } catch (err) {
        if (isAppError(err) && err.status === 403) return [];
        throw err;
    }
}

/** The Checklists page: the viewer's affordances and the visible projects (the scope column). */
export function checklistsPageContext(tenantSlug: string): Promise<{ affordances: ChecklistAffordances; projects: ChecklistProjectRef[] }> {
    return orNotFound(async () => {
        const ctx = await readerContext(tenantSlug);
        return { affordances: checklistAffordances(ctx), projects: await listChecklistProjects(ctx) };
    });
}

/** A project's checklists page: the project by its key prefix, and whether the viewer may change its checklists. */
export function projectChecklistsPageContext(tenantSlug: string, keyPrefix: string): Promise<{ project: ChecklistProjectRef; canManage: boolean }> {
    return orNotFound(async () => {
        const ctx = await readerContext(tenantSlug);
        const project = (await listChecklistProjects(ctx)).find((p) => p.keyPrefix === keyPrefix);
        if (!project) notFound();
        return { project, canManage: mayManageChecklistsOf(ctx, project.id) && !project.archived };
    });
}

export interface ChecklistEditorContext {
    /** `null` for a new checklist. */
    checklist: ChecklistData | null;
    /** The project a project checklist belongs to; `null` for a workspace checklist. */
    project: ChecklistProjectRef | null;
    canManage: boolean;
    types: ChecklistTypeOption[];
}

/** The editor of one checklist (either scope): read for everyone who reads checklists, written per its scope. */
export function checklistEditorContext(tenantSlug: string, checklistId: string): Promise<ChecklistEditorContext> {
    return orNotFound(async () => {
        const ctx = await readerContext(tenantSlug);
        const checklist = await getChecklist(ctx, checklistId);
        const project = checklist.projectId ? ((await listChecklistProjects(ctx)).find((p) => p.id === checklist.projectId) ?? null) : null;
        if (checklist.projectId && !project) notFound();
        const canManage = mayManageChecklistsOf(ctx, checklist.projectId) && !(project?.archived ?? false);
        return { checklist, project, canManage, types: canManage ? await typeOptions(ctx) : [] };
    });
}

/** A new checklist's editor: the workspace's (`keyPrefix` null) or a project's; a 404 for a viewer who may not create it. */
export function newChecklistContext(tenantSlug: string, keyPrefix: string | null): Promise<ChecklistEditorContext> {
    return orNotFound(async () => {
        const ctx = await readerContext(tenantSlug);
        let project: ChecklistProjectRef | null = null;
        if (keyPrefix !== null) {
            project = (await listChecklistProjects(ctx)).find((p) => p.keyPrefix === keyPrefix) ?? null;
            if (!project || project.archived) notFound();
        }
        if (!mayManageChecklistsOf(ctx, project?.id ?? null)) notFound();
        return { checklist: null, project, canManage: true, types: await typeOptions(ctx) };
    });
}

/** The Records tab (4.5b): every visible project's records, and whether the viewer may start one (`checklists.record`). */
export function recordsPageContext(tenantSlug: string): Promise<{ projects: ChecklistProjectRef[]; canStart: boolean }> {
    return orNotFound(async () => {
        const ctx = await readerContext(tenantSlug);
        return { projects: await listChecklistProjects(ctx), canStart: checklistAffordances(ctx).record };
    });
}

/** A project's Records tab (4.5b): nothing is started in an archived project. */
export function projectChecklistRecordsPageContext(tenantSlug: string, keyPrefix: string): Promise<{ project: ChecklistProjectRef; canStart: boolean }> {
    return orNotFound(async () => {
        const ctx = await readerContext(tenantSlug);
        const project = (await listChecklistProjects(ctx)).find((p) => p.keyPrefix === keyPrefix);
        if (!project) notFound();
        return { project, canStart: checklistAffordances(ctx).record && !project.archived };
    });
}

/**
 * One record's page (4.5b): the record with its viewer's
 * affordances (decided by its own read), and the work-item view
 * configuration of its project for the failure item's dialog, read only for
 * a viewer who reads work items (`null` otherwise: the dialog then links an
 * existing item only when the server says so).
 */
export function recordPageContext(tenantSlug: string, recordId: string): Promise<{ record: ChecklistRecordData; config: WorkItemViewConfig | null }> {
    return orNotFound(async () => {
        const ctx = await readerContext(tenantSlug);
        const record = await getChecklistRecord(ctx, recordId);
        let config: WorkItemViewConfig | null = null;
        if (mayReadWorkItems(ctx)) {
            try {
                config = await getWorkItemViewConfig(ctx, { projectKeyPrefix: record.project.keyPrefix });
            } catch (err) {
                if (!(isAppError(err) && (err.status === 403 || err.status === 404))) throw err;
            }
        }
        return { record, config };
    });
}
