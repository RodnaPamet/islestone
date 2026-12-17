/**
 * `V1_ROUTES`: the public API's one route table (sub-phase 5.2a; owner
 * decision 644; the map's rule 4). Three things read it: the OpenAPI builder
 * (`scripts/openapi-v1.ts`), the guard that every file under
 * `src/app/api/v1/` is a row and every row has its file with the same scope
 * (`tests/unit/api-v1/routes.test.ts`), and the v1 scope matrix
 * (`tests/integration/api-v1-matrix/`).
 *
 * A row is a path in OpenAPI's form (`{workItemId}`), a method, the scope the
 * handler names in `withApiKey(<scope>, …)`, the response component, and the
 * query parameters it takes. 5.2a holds the reads; 5.2b adds the writes.
 */
import type { z } from 'zod';

import type { V1Scope } from './context';
import * as S from './schemas';

export interface V1Route {
    path: string;
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    scope: V1Scope;
    /** The OpenAPI operation id. */
    operationId: string;
    summary: string;
    tag: 'Workspace' | 'Projects' | 'Teams' | 'Work items';
    response: z.ZodType;
    query?: z.ZodObject;
    /** The list answers keyset pages (docs/pagination.md). */
    paged?: boolean;
    /** A path parameter that takes a work item's id or its key. */
    idOrKey?: boolean;
}

export const V1_ROUTES: readonly V1Route[] = [
    { path: '/workspace', method: 'GET', scope: 'any', operationId: 'getWorkspace', summary: 'The workspace, and the calling key\'s scopes, expiry and projects', tag: 'Workspace', response: S.Workspace },
    { path: '/members', method: 'GET', scope: 'workspace:read', operationId: 'listMembers', summary: 'The workspace\'s active members with their role', tag: 'Workspace', response: S.MemberList },
    { path: '/projects', method: 'GET', scope: 'workspace:read', operationId: 'listProjects', summary: 'The projects the key may see', tag: 'Projects', response: S.ProjectList, query: S.ProjectListQuery },
    { path: '/projects/{projectId}', method: 'GET', scope: 'workspace:read', operationId: 'getProject', summary: 'One project', tag: 'Projects', response: S.Project },
    { path: '/projects/{projectId}/milestones', method: 'GET', scope: 'workspace:read', operationId: 'listMilestones', summary: 'A project\'s milestones with their progress', tag: 'Projects', response: S.MilestoneList },
    { path: '/projects/{projectId}/custom-fields', method: 'GET', scope: 'workspace:read', operationId: 'listCustomFields', summary: 'A project\'s custom fields with their options', tag: 'Projects', response: S.CustomFieldList, query: S.ArchivedQuery },
    { path: '/teams', method: 'GET', scope: 'workspace:read', operationId: 'listTeams', summary: 'The workspace\'s teams', tag: 'Teams', response: S.TeamList },
    { path: '/teams/{teamId}/statuses', method: 'GET', scope: 'workspace:read', operationId: 'listStatuses', summary: 'A team\'s statuses, in its workflow order', tag: 'Teams', response: S.StatusList, query: S.ArchivedQuery },
    { path: '/work-item-types', method: 'GET', scope: 'workspace:read', operationId: 'listWorkItemTypes', summary: 'The workspace\'s work item types', tag: 'Workspace', response: S.WorkItemTypeList, query: S.ArchivedQuery },
    { path: '/labels', method: 'GET', scope: 'workspace:read', operationId: 'listLabels', summary: 'The workspace\'s and the teams\' labels', tag: 'Workspace', response: S.LabelList, query: S.LabelListQuery },
    { path: '/cycles', method: 'GET', scope: 'workspace:read', operationId: 'listCycles', summary: 'The teams\' cycles', tag: 'Teams', response: S.CycleList, query: S.CycleListQuery },
    { path: '/work-items', method: 'GET', scope: 'work_items:read', operationId: 'listWorkItems', summary: 'Work items, filtered and ordered, one page at a time', tag: 'Work items', response: S.WorkItemPage, query: S.WorkItemListQuery, paged: true },
    { path: '/work-items/{workItemId}', method: 'GET', scope: 'work_items:read', operationId: 'getWorkItem', summary: 'One work item, by its id or its key', tag: 'Work items', response: S.WorkItem, idOrKey: true },
    { path: '/work-items/{workItemId}/relations', method: 'GET', scope: 'work_items:read', operationId: 'listRelations', summary: 'A work item\'s relations', tag: 'Work items', response: S.RelationList, idOrKey: true },
    { path: '/work-items/{workItemId}/links', method: 'GET', scope: 'work_items:read', operationId: 'listLinks', summary: 'A work item\'s links', tag: 'Work items', response: S.LinkList, idOrKey: true },
    { path: '/work-items/{workItemId}/comments', method: 'GET', scope: 'work_items:read', operationId: 'listComments', summary: 'A work item\'s comments, oldest first, one page at a time', tag: 'Work items', response: S.CommentPage, query: S.PageQuery, paged: true, idOrKey: true },
];

/** The route file a row is served by, relative to the repository root. */
export function routeFileOf(path: string): string {
    return `src/app/api/v1${path.replace(/\{([^}]+)\}/g, '[$1]')}/route.ts`;
}
