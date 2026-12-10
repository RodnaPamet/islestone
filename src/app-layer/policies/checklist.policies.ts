/**
 * Gates for checklists (sub-phase 4.5a; docs/porting/maps/4.5.md, "Keys and
 * who sees what"; owner decision 467). `checklists.view` reads checklists
 * (a workspace checklist to every holder, a project's to readers of that
 * project); `checklists.manage` creates, changes (a new version), archives
 * and restores a project's checklists; a workspace checklist also asks
 * `admin.manage`, as a workspace recipient list does. `checklists.record`
 * starts a record, records its results and completes it (4.5b).
 *
 * Same semantics as the other policies: the coarse tier applies, and a
 * present granular layer must also grant the key. Each gate is a predicate
 * and an assertion built on it; the pages read `checklistAffordances` on the
 * server, so a component never restates the rule.
 *
 * Written fresh for Islestone.
 */
import type { RequestContext } from '../types';
import { forbidden } from '@/lib/errors/types';
import type { ChecklistAffordances } from '@/lib/checklists/types';
import { mayManageWorkConfig } from './work-config.policies';

export type ChecklistViewer = Pick<RequestContext, 'permissions' | 'appPermissions'>;

function granted(ctx: ChecklistViewer, read: (p: NonNullable<RequestContext['appPermissions']>) => boolean | undefined): boolean {
    if (!ctx.appPermissions) return true;
    return read(ctx.appPermissions) === true;
}

export function mayReadChecklists(ctx: ChecklistViewer): boolean {
    return ctx.permissions.canRead && granted(ctx, (p) => p.checklists?.view);
}

/** Starting a record and recording its results (4.5b, decision 467). */
export function mayRecordChecklists(ctx: ChecklistViewer): boolean {
    return ctx.permissions.canWrite && granted(ctx, (p) => p.checklists?.record);
}

export function mayManageProjectChecklists(ctx: ChecklistViewer): boolean {
    return ctx.permissions.canWrite && granted(ctx, (p) => p.checklists?.manage);
}

export function mayManageWorkspaceChecklists(ctx: ChecklistViewer): boolean {
    return mayManageProjectChecklists(ctx) && mayManageWorkConfig(ctx);
}

/** Whether the viewer may manage a checklist of this scope (`null`: the workspace). */
export function mayManageChecklistsOf(ctx: ChecklistViewer, projectId: string | null): boolean {
    return projectId === null ? mayManageWorkspaceChecklists(ctx) : mayManageProjectChecklists(ctx);
}

export function checklistAffordances(ctx: ChecklistViewer): ChecklistAffordances {
    return {
        view: mayReadChecklists(ctx),
        record: mayRecordChecklists(ctx),
        manageWorkspaceChecklists: mayManageWorkspaceChecklists(ctx),
        manageProjectChecklists: mayManageProjectChecklists(ctx),
    };
}

export function assertCanReadChecklists(ctx: RequestContext) {
    if (!mayReadChecklists(ctx)) throw forbidden('You do not have permission to view checklists.');
}

export function assertCanRecordChecklists(ctx: RequestContext) {
    if (!mayRecordChecklists(ctx)) throw forbidden('You do not have permission to record check results.');
}
