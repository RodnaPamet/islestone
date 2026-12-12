/**
 * Which change notices a stream may write (sub-phase 4.3a; ADR 0005 §4;
 * docs/porting/maps/4.3.md, "The change-notice stream").
 *
 * A notice is content-free, but even a bare id tells someone a record exists
 * and is changing, so the server filters before it writes, per notice and per
 * stream, in memory:
 *
 *   - `workItem`, `workItemOrder`, `workItemPart`, `resync`: `work_items.view`
 *     and the project visible (a move: either project);
 *   - `project`, `milestone`: `projects.view` and the project visible;
 *   - `cycle`: `cycles.view`;
 *   - `savedView`: `views.view`, and a personal view's only to its owner;
 *   - `page`, `pageTree`: `pages.view` (a project's tree: the project visible);
 *   - `checklist`, `checklistRecord` (4.5b): `checklists.view` and the
 *     project visible (a workspace checklist: every holder of the key);
 *   - `notification`, `access`: only to the person they name.
 *
 * Today every member with a key sees every live project, so the filter rarely
 * refuses; it is built for guests (decision 204: a guest receives no record
 * notice) and for 8.4's private projects, where it becomes load-bearing.
 *
 * Pure and server-only by use (it imports no server module). Written fresh
 * for Islestone.
 */
import type { ChangeNotice } from '@/lib/collab/notices';
import type { PermissionSet } from '@/lib/permissions';

/** The stream's viewer, loaded once at connect. */
export interface NoticeViewer {
    userId: string;
    permissions: PermissionSet;
    /** `ALL`: every live project; `GRANTED`: these ids alone (a guest's, empty before 8.4). */
    visibility: { kind: 'ALL' } | { kind: 'GRANTED'; projectIds: readonly string[] };
}

function sees(viewer: NoticeViewer, projectId: string): boolean {
    return viewer.visibility.kind === 'ALL' || viewer.visibility.projectIds.includes(projectId);
}

export function noticeReaches(notice: ChangeNotice, viewer: NoticeViewer): boolean {
    const p = viewer.permissions;
    switch (notice.kind) {
        case 'access':
        case 'notification':
            return notice.userId === viewer.userId;
        case 'workItem':
            return p.work_items.view && (sees(viewer, notice.projectId) || (notice.fromProjectId !== undefined && sees(viewer, notice.fromProjectId)));
        case 'workItemOrder':
        case 'workItemPart':
        case 'resync':
            return p.work_items.view && sees(viewer, notice.projectId);
        case 'project':
            return p.projects.view && sees(viewer, notice.id);
        case 'milestone':
            return p.projects.view && sees(viewer, notice.projectId);
        case 'cycle':
            return p.cycles.view;
        case 'savedView':
            return p.views.view && (notice.userId === undefined || notice.userId === viewer.userId);
        case 'page':
            return p.pages.view;
        case 'pageTree':
            return p.pages.view && (notice.projectId === undefined || sees(viewer, notice.projectId));
        case 'checklist':
            return p.checklists.view && (notice.projectId === undefined || sees(viewer, notice.projectId));
        case 'checklistRecord':
            return p.checklists.view && sees(viewer, notice.projectId);
        case 'automationRule':
            return p.automations.view && (notice.projectId === undefined || sees(viewer, notice.projectId));
        default: {
            // A kind this server does not know is never written.
            const unknown: never = notice;
            void unknown;
            return false;
        }
    }
}
