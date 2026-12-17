/**
 * Gates for imports (sub-phase 5.5a; docs/imports.md, "Who"; owner decision
 * 724): an import is an Owner's or Admin's act (`admin.manage`), a person's
 * only (`actsAsPerson`: no API key, agent, automation or job), who also needs
 * each key the import's writes ask, re-asked of the person when each chunk
 * runs. Pages read `mayImport` on the server; a component never restates it.
 *
 * Written fresh for Islestone.
 */
import type { RequestContext } from '../types';
import { actsAsPerson } from './person-only.policies';

type Viewer = Pick<RequestContext, 'appPermissions' | 'apiKeyId' | 'actorType' | 'automation'> & { userId?: string };

export function mayImport(ctx: Viewer): boolean {
    return ctx.appPermissions.admin.manage === true && actsAsPerson(ctx);
}

/** The keys an import's writes ask of the acting person, besides `admin.manage` (decision 724). */
export function importWriteKeysHeld(ctx: Pick<RequestContext, 'appPermissions'>, opts: { createsProject: boolean; jira?: boolean }): string | null {
    const p = ctx.appPermissions;
    if (p.admin.manage !== true) return 'admin.manage';
    if (p.work_items.create !== true) return 'work_items.create';
    if (p.work_items.edit !== true) return 'work_items.edit';
    if (p.work_items.assign !== true) return 'work_items.assign';
    if (p.work_items.comment !== true) return 'work_items.comment';
    if (opts.createsProject && p.projects.create !== true) return 'projects.create';
    // A Jira import makes cycles of its sprints and milestones of its versions (5.5b, decision 726).
    if (opts.jira && p.cycles.manage !== true) return 'cycles.manage';
    if (opts.jira && p.projects.edit !== true) return 'projects.edit';
    return null;
}
