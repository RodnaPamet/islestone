/**
 * The work-item usecases (sub-phase 2.2): list, get, key lookup, create,
 * update, state, assign, delete and restore, the bulk verbs, metrics,
 * activity and sub-items.
 *
 * Copied from inflect-compliance `src/app-layer/usecases/task.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e and edited per
 * docs/porting/maps/2.1-2.2.md ("work-item.ts edits"): renamed to the ADR 0006
 * vocabulary; the fixed status enum replaced by a team's workflow states
 * (`checkWorkflowStateTransition`, whose effects every path applies); the
 * compliance sections cut (type relevance, link targets, reviewer and
 * four-eyes, source reconciliation, SLA, metadata, evidence, the checklist);
 * delete made an explicit subtree soft delete under one `deletionId` (the
 * source's `db.task.delete` was soft only through an extension Islestone does
 * not port); optimistic concurrency on every write that changes what the
 * item shows; project visibility on every read and write; and every Prisma
 * call moved into a repository.
 *
 * Side-effect ORDER is each path's own, as in the source, and pinned by
 * tests/unit/usecases/work-item-sequence-order.test.ts:
 *   - create: audit, automation and the assignment email INSIDE the
 *     transaction; the due bell and the assignment bell after it (the core
 *     is `createWorkItemInTx`, which the intake accept shares);
 *   - a state change (single and bulk): audit inside; then COMMIT, the
 *     automation event and the watcher fan-out;
 *   - update, assign and waiting on: audit inside; bells and watchers after.
 */
import { randomUUID } from 'node:crypto';

import type { CustomFieldType, EstimateUnit, WorkflowStateCategory, WorkItemPriority } from '@prisma/client';

import { emitAutomationEvent } from '../automation';
import { emitWorkItemEvent } from '../automation/emit-item';
import { logEvent } from '../events/audit';
import { ActivityRepository, ACTIVITY_ORDER } from '../repositories/ActivityRepository';
import { AutomationRuleRepository } from '../repositories/AutomationRuleRepository';
import { mayReadAutomations } from '../policies/automation.policies';
import { LabelRepository } from '../repositories/LabelRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { MentionRepository } from '../repositories/MentionRepository';
import { ProjectRepository } from '../repositories/ProjectRepository';
import { ReviewRepository } from '../repositories/ReviewRepository';
import { WorkItemRelationRepository } from '../repositories/WorkItemRelationRepository';
import { SEARCH_MATCH_CAP, SearchVectorRepository } from '../repositories/SearchVectorRepository';
import { TeamRepository } from '../repositories/TeamRepository';
import { WorkItemTypeRepository } from '../repositories/WorkItemTypeRepository';
import {
    CommentRepository,
    LIST_ORDERS,
    WorkItemRepository,
    WorkItemWatcherRepository,
    listSortSpec,
    type KeyHit,
    type WorkItemFilters,
    type WorkItemPatch,
} from '../repositories/WorkItemRepository';
import {
    assertCanAssignWorkItems,
    assertCanCreateWorkItem,
    assertCanDeleteWorkItems,
    assertCanEditWorkItems,
    assertCanReadWorkItems,
} from '../policies/work-item.policies';
import { visibleProjects, type ProjectVisibility } from '../policies/project-visibility';
import {
    collidingRestoredRows,
    isValidSortKey,
    keyBetween,
    planRestoredSortKeys,
    type LiveSortKeyNeighbours,
    type RestoredSortKeyRow,
} from '../domain/fractional-index';
import { fitsDepthCap, MAX_SUB_ITEM_DEPTH } from '../domain/work-item-graph';
import { formatKey, parseKey } from '../domain/work-item-key';
import {
    checkWorkflowStateTransition,
    formatStateTransitionError,
    stateTransitionEffects,
    type StateRef,
} from '../domain/workflow-state';
import { todayInTz } from '../notifications/work-item-due';
import { lockWorkItemGraph } from './work-item-graph-lock';
import { lockedSubset, type LockedWorkItemIds } from '../repositories/work-item-locks';
import { inProjectSequenceQueue } from './project-sequence-queue';
import { inWorkItemGraphQueue } from './work-item-graph-queue';
import { enqueueCalendarSync, enqueueCalendarSyncForItems } from './calendar-sync-enqueue';
import { recordMentionsInTx, writesAsPerson } from './mention';
import { itemTextFromInput, itemTextFromStored, tokenAllowance, type ItemText, type ItemTextInput } from './item-text';
import type { ItemTextDocument } from '@/lib/pages/item-text';
import { endOpenRoundsOnClose, withdrawNewAssigneeRows, type ReviewNoticeOut } from './review-engine';
import { assertReviewAllowsDone, copiedReviewDefaultsMetadata, copyTypeReviewDefaultsInTx } from './review-defaults';
import {
    assertProjectWritable,
    assertStartNotAfterDue,
    dateOnly,
    emitAssignedBells,
    emitDueBell,
    emitMentionBells,
    emitReviewNotices,
    emitWaitingOnBell,
    emitWatcherActivity,
    enqueueAssignedEmail,
    keyOf,
    loadVisibleItem,
    loadWritableItem,
    notificationsTz,
    parseDateOnly,
    preconditionRequired,
    throwWriteConflict,
    toWorkItemDto,
    withAttachmentCounts,
    type WorkItemDto,
} from './work-item-shared';
import type { RequestContext } from '../types';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db-context';
import { AppError, ConflictError, badRequest, notFound } from '@/lib/errors/types';
import { WORK_ITEM_DELETED_LIST_CAP } from '@/lib/list-backfill-cap';
import {
    clampLimit,
    computeKeysetPage,
    computeSortPage,
    decodeCursor,
    decodeSortCursor,
    encodeSortCursor,
    InvalidCursorError,
    type CursorPayload,
    type KeysetOrder,
    type SortCursor,
    type SortSpec,
} from '@/lib/pagination';
import { CUSTOM_FIELD_TYPE_SPECS, fieldIdOfOrder } from '@/lib/work-items/custom-fields';
import { DEFAULT_SORT_DIRECTION, LIST_SORTS, type ListSort, type SortDirection } from '@/lib/work-items/list-sorts';
import { resolveListCustomFields, writeInitialCustomFieldValues } from './custom-field';
import { assertCycleTakesItems, currentCycleIdsInTx } from './cycle';
import { assertMilestoneOfProject } from './milestone';
import { assertGoalLinkable } from './work-item-goal';
import { estimateWriteFor } from './work-item-estimate';
import { GoalRepository } from '../repositories/GoalRepository';
import { InitiativeRepository } from '../repositories/InitiativeRepository';
import { assertCanReadGoals } from '../policies/goal.policies';
import { loadUsableTemplate, peopleNamedBy, templateSource, templateUseContextInTx } from './work-item-template';
import { templateToCreateInput, type TemplateOverrides, type TemplateProjection } from '../domain/work-item-template';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { normaliseSearchQuery } from '@/lib/search/query';
import { isClosedCategory, requirementOf, type FieldKey, type FieldValues, type ResolvedFieldSet } from '@/lib/work-items/field-sets';
import { countedEstimate, estimateColumnOf } from '@/lib/work-items/estimate';
import { isTenantSystemUserId } from '@/lib/tenant-system-user';
import { assertFieldWrite, checkCreate, checkTypeChange, checkWrite, loadFieldSet, loadFieldSets, ESTIMATE_UNIT_IF_RULED, type LoadedFieldSet } from './field-set';
import { todayClock } from '@/lib/clock';
import { parseRefIds } from '@/lib/work-items/refs';
import { WORK_ITEM_IDS_FILTER_MAX } from '@/lib/work-items/rows';

// ─── Shared helpers ───────────────────────────────────────────────────────

function cursorOf(raw: string | undefined, order: KeysetOrder): CursorPayload | undefined {
    if (!raw) return undefined;
    try {
        return decodeCursor(raw, order);
    } catch (err) {
        if (err instanceof InvalidCursorError) throw badRequest('Invalid cursor.');
        throw err;
    }
}

/** Per-id outcome of a bulk verb: applied, or not found among the visible live items. */
function bulkResults(requested: readonly string[], applied: ReadonlySet<string>) {
    return {
        count: applied.size,
        results: requested.map((id) => ({ id, status: applied.has(id) ? ('ok' as const) : ('not_found' as const) })),
    };
}

/** Bulk refusals name the item by its title. */
function bulkStateRefusalPrefix(item: { title?: string | null } | undefined): string {
    const title = item?.title?.trim();
    return title ? `Cannot change the state of "${title}": ` : 'Cannot change the state of a selected work item: ';
}

/** De-duplicate ids, keeping their order (inflect #5318: a repeated id counted twice). */
function uniqueIds(ids: readonly string[]): string[] {
    return [...new Set(ids)];
}

/**
 * The person a write names on an item (its assignee, whom it waits on) is an
 * ACTIVE member, their membership read `FOR KEY SHARE` for the rest of the
 * transaction (issue #113, owner decision 280). The caller holds the item's
 * row first, in a member's removal's order (its items, then the
 * membership): a removal past its membership lock is waited for and the
 * person refused, a 400, never the key's P2003; one that comes later waits
 * for this write and clears it again before its delete.
 */
async function assertActiveMember(db: PrismaTx, ctx: RequestContext, userId: string, who = 'The assignee') {
    const active = await MembershipRepository.lockActiveUserIds(db, ctx, [userId]);
    if (!active.has(userId)) throw badRequest(`${who} must be an active member of this workspace.`);
}


function refuseWaitingOnClosed(): ConflictError {
    return new ConflictError('A closed work item waits on nobody. Reopen it first.', { reason: 'ITEM_CLOSED' });
}

/**
 * A `sortKey` for a placement among a project's live items. The caller has
 * locked the project's key sequence first, so placements in one project are
 * serialised and two writers never mint the same key into one gap.
 */
export async function sortKeyForPosition(
    db: PrismaTx,
    ctx: RequestContext,
    projectId: string,
    position: { afterId?: string; beforeId?: string } | undefined,
    selfId?: string,
): Promise<string> {
    if (!position || (!position.afterId && !position.beforeId)) {
        return keyBetween(await WorkItemRepository.lastSortKey(db, ctx, projectId), null);
    }
    if (position.afterId && position.beforeId) throw badRequest('Give either afterId or beforeId, not both.');
    const anchorId = (position.afterId ?? position.beforeId)!;
    if (anchorId === selfId) throw badRequest('An item cannot be placed next to itself.');
    const [anchor] = await WorkItemRepository.sortKeysOf(db, ctx, projectId, [anchorId]);
    if (!anchor) throw badRequest('The position names an item that is not a live item of this project.');
    if (position.afterId) {
        const next = await WorkItemRepository.nextSortKeyAfter(db, ctx, projectId, anchor, selfId);
        return keyBetween(anchor.sortKey, next && next.sortKey > anchor.sortKey ? next.sortKey : null);
    }
    const prev = await WorkItemRepository.prevSortKeyBefore(db, ctx, projectId, anchor, selfId);
    return keyBetween(prev && prev.sortKey < anchor.sortKey ? prev.sortKey : null, anchor.sortKey);
}

/**
 * An imported row's key: the planned one while it is a valid key after the
 * project's last live key (read under the sequence row), else an append. A
 * create made beside a running import can only make some rows append.
 */
async function importSortKey(db: PrismaTx, ctx: RequestContext, projectId: string, planned: string): Promise<string> {
    const last = await WorkItemRepository.lastSortKey(db, ctx, projectId);
    if (isValidSortKey(planned) && (last === null || last < planned)) return planned;
    return keyBetween(last, null);
}

/** Checks a parent for a new or re-parented item, under the graph lock the caller holds. */
export async function assertParentAllowed(
    db: PrismaTx,
    ctx: RequestContext,
    v: ProjectVisibility,
    parentId: string,
    child: { id?: string; projectId: string; subtreeHeight: number },
): Promise<void> {
    const parent = await WorkItemRepository.findVisible(db, ctx, v, parentId);
    if (!parent) throw notFound('Parent work item not found');
    if (parent.projectId !== child.projectId) {
        throw badRequest('A sub-item is in the same project as its parent.');
    }
    const ancestors = await WorkItemRepository.ancestors(db, ctx, parentId);
    if (child.id && (parentId === child.id || ancestors.includes(child.id))) {
        throw new ConflictError('An item cannot be placed under itself or one of its sub-items.', { reason: 'PARENT_WOULD_CYCLE' });
    }
    if (!fitsDepthCap(ancestors.length, child.subtreeHeight)) {
        throw new ConflictError(`Sub-items nest at most ${MAX_SUB_ITEM_DEPTH} levels deep.`, { reason: 'SUB_ITEM_DEPTH_EXCEEDED' });
    }
}

// ─── List / get / key lookup ──────────────────────────────────────────────

export interface ListWorkItemsQuery extends Omit<WorkItemFilters, 'customFields'> {
    limit?: number;
    cursor?: string;
    /** A named sort (`LIST_SORTS`) or `cf:<fieldId>` (2.4). */
    order?: string;
    dir?: SortDirection;
    /** `cf.<fieldId>` conditions, keyed by field id (2.4). */
    customFields?: Readonly<Record<string, string>>;
}

function sortCursorOf(raw: string | undefined, spec: SortSpec): SortCursor | undefined {
    if (!raw) return undefined;
    try {
        return decodeSortCursor(raw, spec);
    } catch (err) {
        if (err instanceof InvalidCursorError) throw badRequest('Invalid cursor.');
        throw err;
    }
}

/**
 * The live, visible items whose title (stemmed), description or a live
 * comment matches `q` in full text (2.7f), each at most `SEARCH_MATCH_CAP`;
 * the list keeps its own sort. `contentMatchesBounded`: more descriptions and
 * comments matched than the content match ranks (owner decision 250), so the
 * content half holds the most recently written matches only.
 */
async function fullTextMatchIdsFor(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, q: string): Promise<{ ids: string[]; contentMatchesBounded: boolean }> {
    const query = normaliseSearchQuery(q);
    if (!query) return { ids: [], contentMatchesBounded: false };
    const [titles, content, names] = await Promise.all([
        WorkItemRepository.titleFullTextIds(db, ctx, v, query, SEARCH_MATCH_CAP),
        SearchVectorRepository.matchItems(db, ctx, v, query, SEARCH_MATCH_CAP),
        // Listed attachments' names (4.4b, decision 452), the same bound as the contents.
        SearchVectorRepository.matchAttachmentNames(db, ctx, v, query, SEARCH_MATCH_CAP),
    ]);
    return {
        ids: [...new Set([...titles, ...content.matches.map((m) => m.workItemId), ...names.matches.map((m) => m.workItemId)])],
        contentMatchesBounded: content.bounded || names.bounded,
    };
}

/**
 * The live, visible items whose title holds `q` (owner decision 245), read on
 * the trigram index through the search function, or `undefined` when the cap
 * came back full: then there may be more, and the list filters by the
 * pattern itself (a broad `q`, whose matches its own order finds quickly).
 */
async function titleSubstringMatchIdsFor(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, q: string): Promise<string[] | undefined> {
    const ids = await WorkItemRepository.titleSubstringIds(db, ctx, v, q, SEARCH_MATCH_CAP);
    return ids.length < SEARCH_MATCH_CAP ? ids : undefined;
}

/** Resolve a `q` that parses as a key to its project and number (any prefix the project had). */
async function keyHitFor(db: PrismaTx, ctx: RequestContext, q: string | undefined): Promise<KeyHit | null> {
    const parsed = q ? parseKey(q) : null;
    if (!parsed) return null;
    const prefix = await ProjectRepository.projectIdForPrefix(db, ctx, parsed.prefix);
    return prefix ? { projectId: prefix.projectId, number: parsed.number } : null;
}

/**
 * The cycle filter (2.5a): ids and `none` as given; `current` becomes the ids of the
 * cycles current today (each team's), alongside any ids given. An empty
 * result is the empty string, which matches nothing.
 */
async function resolveCycleFilter(db: PrismaTx, ctx: RequestContext, raw: string): Promise<string> {
    const members = raw.split(',').map((m) => m.trim()).filter(Boolean);
    if (!members.includes('current')) return members.join(',');
    const current = await currentCycleIdsInTx(db, ctx);
    return [...members.filter((m) => m !== 'current'), ...current].join(',');
}

/** The projects a goal filter may reach at most; more is refused with the count, never cut (3.2a). */
export const GOAL_FILTER_PROJECT_CAP = 1_000;
/** The goals one goal filter's subtrees may hold. */
const GOAL_FILTER_GOAL_CAP = 2_000;

function goalFilterIds(raw: string): string[] {
    return [...new Set(raw.split(',').map((m) => m.trim()).filter(Boolean))];
}

function goalScopeTooLarge(count: number): AppError {
    return new AppError(`This filter reaches more than ${GOAL_FILTER_PROJECT_CAP} projects (${count}). Narrow it.`, 'GOAL_SCOPE_TOO_LARGE', 422, true, {
        reason: 'GOAL_SCOPE_TOO_LARGE',
        count,
        limit: GOAL_FILTER_PROJECT_CAP,
    });
}

/**
 * `initiativeId` (3.2a, decision 220): the initiatives' visible, live
 * projects (archived ones included). Naming one asks `goals.view`; a deleted
 * or unknown initiative is 404 `INITIATIVE_NOT_FOUND`.
 */
async function resolveInitiativeFilter(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, raw: string): Promise<string[]> {
    assertCanReadGoals(ctx);
    const ids = goalFilterIds(raw);
    const found = await InitiativeRepository.getManyLite(db, ctx, ids);
    if (found.length !== ids.length || found.some((i) => i.deletedAt)) throw notFound('Initiative not found', { reason: 'INITIATIVE_NOT_FOUND' });
    const projectIds = await ProjectRepository.idsOfInitiatives(db, ctx, v, ids, GOAL_FILTER_PROJECT_CAP + 1);
    if (projectIds.length > GOAL_FILTER_PROJECT_CAP) throw goalScopeTooLarge(projectIds.length);
    return projectIds;
}

/**
 * `goalId` (3.2a, decisions 211 and 220): each goal's live subtree, and the
 * visible projects of those goals' live initiatives. An item matches through
 * its project OR through its own goal. Naming one asks `goals.view`; a
 * deleted or unknown goal is 404 `GOAL_NOT_FOUND`.
 */
async function resolveGoalFilter(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, raw: string): Promise<{ projectIds: string[]; goalIds: string[] }> {
    assertCanReadGoals(ctx);
    const ids = goalFilterIds(raw);
    const found = await GoalRepository.getManyLite(db, ctx, ids);
    if (found.length !== ids.length || found.some((g) => g.deletedAt)) throw notFound('Goal not found', { reason: 'GOAL_NOT_FOUND' });
    const goalIds = await GoalRepository.liveSubtreeIds(db, ctx, ids, GOAL_FILTER_GOAL_CAP);
    const initiativeIds = await InitiativeRepository.liveIdsOfGoals(db, ctx, goalIds);
    const projectIds = await ProjectRepository.idsOfInitiatives(db, ctx, v, initiativeIds, GOAL_FILTER_PROJECT_CAP + 1);
    if (projectIds.length > GOAL_FILTER_PROJECT_CAP) throw goalScopeTooLarge(projectIds.length);
    return { projectIds, goalIds };
}

/**
 * The list's filters as the repository reads them (2.3 to 2.7): the request's
 * facets, its `cf.<fieldId>` conditions parsed against their fields, `q`'s
 * key hit and full-text matches, and `cycleId=current` resolved. The list
 * and the timeline (3.1b) both call it, so a timeline and a list with the
 * same filters hold the same items.
 */
export async function resolveListFiltersInTx(
    db: PrismaTx,
    ctx: RequestContext,
    v: ProjectVisibility,
    query: ListWorkItemsQuery,
    sortFieldId: string | null = null,
): Promise<{
    listFilters: WorkItemFilters;
    keyHit: KeyHit | null;
    today: Date;
    sortField: { id: string; type: CustomFieldType } | null;
    /** `q`'s content half was cut to the most recent matches (decision 250). */
    contentMatchesBounded: boolean;
}> {
    const { customFields: rawConditions, order: _order, dir: _dir, cursor: _cursor, limit: _limit, ...filters } = query;
    void _order;
    void _dir;
    void _cursor;
    void _limit;
    // The ids filter (4.3a, decision 430): at most 100 well-formed ids.
    if (filters.ids !== undefined && filters.ids !== '') {
        const ids = parseRefIds(filters.ids, WORK_ITEM_IDS_FILTER_MAX);
        if (!ids) throw badRequest(`The ids filter names at most ${WORK_ITEM_IDS_FILTER_MAX} work items, by id.`, { reason: 'IDS_FILTER_INVALID' });
        filters.ids = ids.join(',');
    } else delete filters.ids;
    const keyHit = await keyHitFor(db, ctx, query.q);
    const today = todayInTz(todayClock(notificationsTz()), notificationsTz());
    const { conditions, sortField } = await resolveListCustomFields(db, ctx, rawConditions ?? {}, sortFieldId);
    const listFilters: WorkItemFilters = { ...filters, customFields: conditions };
    // `q` also matches stemmed titles, descriptions and comments (2.7f,
    // ADR 0008): the ids are the usecase's, never the request's.
    const fullText = filters.q ? await fullTextMatchIdsFor(db, ctx, v, filters.q) : undefined;
    listFilters.fullTextMatchIds = fullText?.ids;
    listFilters.titleSubstringMatchIds = filters.q ? await titleSubstringMatchIdsFor(db, ctx, v, filters.q) : undefined;
    // An empty parameter is no filter; a resolved empty list matches nothing.
    if (filters.cycleId) listFilters.cycleId = await resolveCycleFilter(db, ctx, filters.cycleId);
    else delete listFilters.cycleId;
    // Goals and initiatives (3.2a, decision 220): one bounded read each.
    delete listFilters.goalScope;
    delete listFilters.initiativeProjectIds;
    if (filters.initiativeId) listFilters.initiativeProjectIds = await resolveInitiativeFilter(db, ctx, v, filters.initiativeId);
    else delete listFilters.initiativeId;
    if (filters.goalId) listFilters.goalScope = await resolveGoalFilter(db, ctx, v, filters.goalId);
    else delete listFilters.goalId;
    return { listFilters, keyHit, today, sortField, contentMatchesBounded: fullText?.contentMatchesBounded ?? false };
}

/**
 * The live list, one cursor page. Sorts (2.4, docs/pagination.md): a named
 * sort over the item's own columns, or `cf:<fieldId>`, a custom field's value
 * (empty values last). `cf.<fieldId>` conditions filter by a field.
 */
export async function listWorkItems(ctx: RequestContext, query: ListWorkItemsQuery = {}) {
    assertCanReadWorkItems(ctx);
    const order = query.order ?? 'manual';
    const sortFieldId = fieldIdOfOrder(order);
    if (!sortFieldId && !(LIST_SORTS as readonly string[]).includes(order)) {
        throw badRequest(`Invalid order. Must be one of: ${LIST_SORTS.join(', ')}, or cf:<fieldId>.`);
    }
    const limit = clampLimit(query.limit);
    const { dir, cursor: rawCursor } = query;
    return runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const { listFilters, keyHit, today, sortField, contentMatchesBounded } = await resolveListFiltersInTx(db, ctx, v, query, sortFieldId);
        if (sortField) {
            const direction = dir ?? 'asc';
            const valueKind = CUSTOM_FIELD_TYPE_SPECS[sortField.type].column === 'dateValue' ? 'date' : 'string';
            const cursor = sortCursorOf(rawCursor, {
                columns: [
                    { path: ['phase'], direction: 'asc', kind: 'number' },
                    { path: ['value'], direction, kind: valueKind, nullable: true },
                ],
            });
            if (cursor && cursor.v[0] !== 0 && cursor.v[0] !== 1) throw badRequest('Invalid cursor.');
            const page = await WorkItemRepository.listByCustomField(db, ctx, v, listFilters, {
                limit,
                field: sortField,
                direction,
                cursor,
                keyHit,
                today,
            });
            const items = page.rows.slice(0, limit);
            return {
                items: await withAttachmentCounts(db, ctx, items.map(toWorkItemDto)),
                pageInfo: page.next ? { hasNextPage: true, nextCursor: encodeSortCursor(page.next) } : { hasNextPage: false },
                contentMatchesBounded,
            };
        }
        const sort = listSortSpec(order as ListSort, order === 'manual' ? undefined : (dir ?? DEFAULT_SORT_DIRECTION[order as ListSort]));
        const cursor = sortCursorOf(rawCursor, sort);
        const rows = await WorkItemRepository.list(db, ctx, v, listFilters, { limit, sort, cursor, keyHit, today });
        const page = computeSortPage(rows, limit, sort);
        // Decision 250: `q`'s description and comment matches are the most recent ones only.
        return { items: await withAttachmentCounts(db, ctx, page.items.map(toWorkItemDto)), pageInfo: page.pageInfo, contentMatchesBounded };
    });
}

/** The Deleted view: the restore surface, capped (one past the cap marks truncation). */
export async function listDeletedWorkItems(ctx: RequestContext) {
    assertCanDeleteWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rows = await WorkItemRepository.listDeleted(db, ctx, await visibleProjects(ctx, db), WORK_ITEM_DELETED_LIST_CAP);
        const truncated = rows.length > WORK_ITEM_DELETED_LIST_CAP;
        return {
            rows: rows.slice(0, WORK_ITEM_DELETED_LIST_CAP).map((r) => ({
                ...toWorkItemDto(r),
                deletedAt: r.deletedAt,
                deletedByUserId: r.deletedByUserId,
                deletionId: r.deletionId,
            })),
            truncated,
        };
    });
}

export async function getWorkItem(ctx: RequestContext, id: string) {
    assertCanReadWorkItems(ctx);
    return runInTenantContext(ctx, async (db) => {
        const item = await WorkItemRepository.getById(db, ctx, await visibleProjects(ctx, db), id);
        if (!item) throw notFound('Work item not found');
        // The marked answer's comment (2.4b-c), pinned on the detail; live by the trigger.
        const answer = item.answerCommentId ? await CommentRepository.getWithBody(db, ctx, item.id, item.answerCommentId) : null;
        // Who the description and the answer mention (2.7d): the renderer's authority.
        const descriptionMentions = await MentionRepository.listForSource(db, ctx, { workItemId: item.id, commentId: null });
        const answerMentions = answer ? await MentionRepository.listForSource(db, ctx, { workItemId: item.id, commentId: answer.id }) : new Set<string>();
        return {
            ...toWorkItemDto(item),
            answer: answer
                ? {
                      id: answer.id,
                      authorUserId: answer.authorUserId,
                      // Rich text since 4.1g (decision 340): the stored document, or its text read through the converter.
                      body: itemTextFromStored(answer.body, answer.bodyJson, answerMentions),
                      editedAt: answer.editedAt,
                      createdAt: answer.createdAt,
                      mentions: [...answerMentions],
                  }
                : null,
            // The item-text document (4.1g, decision 340): the stored one while
            // its projection is the stored text, else the text converted, a
            // token a mention only where a row backs it (`itemTextFromStored`).
            description: itemTextFromStored(item.description, item.descriptionJson, descriptionMentions),
            descriptionMentions: [...descriptionMentions],
            createdByUserId: item.createdByUserId,
            project: item.project,
            state: item.state,
            type: item.type,
            parent: item.parent && !item.parent.deletedAt
                ? { id: item.parent.id, key: formatKey(item.parent.project.keyPrefix, item.parent.number), title: item.parent.title }
                : null,
            labels: item.labels.map((l) => l.label),
            counts: { subItems: item._count.subItems, comments: item._count.comments, watchers: item._count.watchers },
        };
    });
}

/**
 * Resolve a key: the current prefix, then a retired one (`ProjectKeyPrefix`),
 * then an alias left by a move (`WorkItemKeyAlias`). `redirected` tells the
 * client to rewrite an old key's URL to `canonicalKey`. Unknown and invisible
 * keys are the same 404.
 */
export async function getWorkItemByKey(ctx: RequestContext, rawKey: string) {
    assertCanReadWorkItems(ctx);
    const parsed = parseKey(rawKey);
    if (!parsed) throw notFound('Work item not found');
    return runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const prefix = await ProjectRepository.projectIdForPrefix(db, ctx, parsed.prefix);
        if (!prefix) throw notFound('Work item not found');
        let id = (await WorkItemRepository.findByNumber(db, ctx, v, prefix.projectId, parsed.number))?.id;
        let redirected = prefix.retiredAt !== null;
        if (!id) {
            const alias = await WorkItemRepository.findAlias(db, ctx, prefix.projectId, parsed.number);
            if (alias) {
                id = alias.workItemId;
                redirected = true;
            }
        }
        if (!id) throw notFound('Work item not found');
        const item = await WorkItemRepository.getById(db, ctx, v, id);
        if (!item) throw notFound('Work item not found');
        const dto = toWorkItemDto(item);
        return { item: dto, canonicalKey: dto.key, redirected };
    });
}

// ─── Create ───────────────────────────────────────────────────────────────

export interface CreateWorkItemInput {
    projectId: string;
    /** Required unless a template gives one. */
    typeId?: string;
    /** Required unless a template gives one. */
    title?: string;
    /**
     * An item-text document, or a plain string converted by its lines and
     * accepted for good (4.1g, decisions 340 and 372); `null` for none.
     */
    description?: ItemTextInput;
    stateId?: string;
    priority?: WorkItemPriority;
    assigneeId?: string | null;
    parentId?: string | null;
    labelIds?: string[];
    startDate?: string | null;
    dueDate?: string | null;
    position?: { afterId?: string; beforeId?: string };
    /** Field id → value, for the project's live custom fields (2.4). */
    customFields?: Readonly<Record<string, unknown>>;
    /** A cycle of the project's team that is not completed (2.5a). */
    cycleId?: string | null;
    /** A milestone of the project (2.5b). */
    milestoneId?: string | null;
    /** A live, unarchived goal of the workspace, named directly (3.2a, decision 211); asks `goals.view`. */
    goalId?: string | null;
    /**
     * The estimate (3.4a, decision 257) in the column of the project's team's
     * unit: the other column is 400 `ESTIMATE_UNIT`, any value on a team that
     * does not estimate 409 `ESTIMATES_OFF`.
     */
    estimatePoints?: number | null;
    estimateMinutes?: number | null;
    /** The active member the item waits on (2.4b); refused into a closed state. */
    waitingOnUserId?: string | null;
    /**
     * An item template of the project (2.5c): the item starts from it, every
     * field the request names winning, and its sub-items are made with it.
     */
    templateId?: string;
}

/** The fields a create names, which win over a template's (`templateToCreateInput`). */
function overridesOf(input: CreateWorkItemInput): TemplateOverrides {
    const out: TemplateOverrides = {};
    if (input.title !== undefined) out.title = input.title;
    if (input.description !== undefined) out.description = input.description;
    if (input.typeId !== undefined) out.typeId = input.typeId;
    if (input.priority !== undefined) out.priority = input.priority;
    if (input.labelIds !== undefined) out.labelIds = input.labelIds;
    if (input.assigneeId !== undefined) out.assigneeId = input.assigneeId;
    if (input.dueDate !== undefined) out.dueDate = input.dueDate;
    if (input.milestoneId !== undefined) out.milestoneId = input.milestoneId;
    if (input.estimatePoints !== undefined) out.estimatePoints = input.estimatePoints;
    if (input.estimateMinutes !== undefined) out.estimateMinutes = input.estimateMinutes;
    if (input.customFields !== undefined) out.customFields = input.customFields;
    return out;
}

/**
 * The estimate a create names, checked against the team's unit (3.4a): the
 * value in the unit's column, `null` when it names none, `undefined` when it
 * does not name the estimate. A value in the other column is 400
 * `ESTIMATE_UNIT`; any value on a team that does not estimate is 409
 * `ESTIMATES_OFF`. A `null` in either column names no value.
 */
function requestedEstimate(input: Pick<CreateWorkItemInput, 'estimatePoints' | 'estimateMinutes'>, unit: EstimateUnit | null): number | null | undefined {
    if (input.estimatePoints === undefined && input.estimateMinutes === undefined) return undefined;
    const points = input.estimatePoints ?? null;
    const minutes = input.estimateMinutes ?? null;
    if (points !== null && minutes !== null) throw badRequest('Give the estimate in one unit.', { reason: 'ESTIMATE_UNIT' });
    if (points === null && minutes === null) return null;
    const patch = estimateWriteFor(unit, points ?? minutes, points !== null ? 'POINTS' : 'HOURS');
    return (unit === 'POINTS' ? patch.estimatePoints : patch.estimateMinutes) ?? null;
}

/**
 * What a caller of `createWorkItemInTx` may add. `metadata` joins the
 * `WORK_ITEM_CREATED` entry (the intake accept's request id and channel,
 * 2.6a). A repeat's copy (2.5d) names the occurrence it stands for, which is
 * written on the row (`recurrenceId`, `occurrenceOn`, unique together), and
 * the source's sub-items, made with it as a template's would be.
 */
export interface CreateInTxOptions {
    metadata?: Record<string, unknown>;
    recurrenceId?: string;
    /** `YYYY-MM-DD`. */
    occurrenceOn?: string;
    /** Sub-items to make with the item when no template brings them (a repeat's copy of its source's). */
    subItems?: ReadonlyArray<{ title: string }>;
    /**
     * Which values came from a projection rather than from a person (2.4b-b,
     * decision 111): a hidden field among them is skipped and named, not
     * refused. `all` (a repeat's copy of its source) or `customFields` (an
     * intake request's answers mapped to fields). A template's projected
     * fields are known without it.
     */
    projected?: 'all' | 'customFields';
    /**
     * A person's own create (`createWorkItem`; 2.7d, decision 129): when
     * given, a description the REQUEST names records its mentions, and the
     * people to ring after the commit are put in `notify`. Intake accept, a
     * repeat copy and a template's projected description never pass it, so
     * their text mentions nobody.
     */
    mentions?: { notify: string[] };
    /**
     * An import's create (5.5a, decision 735): every rule of a create, with
     * the number the source kept when it is above the project's sequence
     * (decision 725; else the next one), the source's created, started and
     * completed times (decision 730), `via: 'import'` and the import in the
     * audit entry, and no automation event or assignment email (decision
     * 734). The caller has set `app.import_id` in the transaction, so the
     * trigger marks the insert row as the item's arrival.
     */
    import?: ImportCreateOptions;
}

export interface ImportCreateOptions {
    importId: string;
    /**
     * The key the import planned for the row (`keyAt` from the project's last
     * key when the import began), used while it sorts after the project's last
     * live key; otherwise the item is appended as any create is.
     */
    sortKey?: string;
    /** The source's number, kept when the sequence is below it. */
    keptNumber?: number;
    createdAt?: Date;
    /** Written only when the item is created into a started or closed state. */
    startedAt?: Date;
    /** Written only when the item is created into a closed state. */
    completedAt?: Date;
}

/** Does the create request name `key` itself (rather than take it from a template)? */
function requestNames(input: CreateWorkItemInput, key: FieldKey): boolean {
    if (key.startsWith('cf:')) return input.customFields !== undefined && Object.prototype.hasOwnProperty.call(input.customFields, key.slice(3));
    switch (key) {
        case 'description':
            return input.description !== undefined;
        case 'assignee':
            return input.assigneeId !== undefined;
        case 'waitingOn':
            return input.waitingOnUserId !== undefined;
        case 'priority':
            return input.priority !== undefined;
        case 'labels':
            return input.labelIds !== undefined;
        case 'startDate':
            return input.startDate !== undefined;
        case 'dueDate':
            return input.dueDate !== undefined;
        case 'cycle':
            return input.cycleId !== undefined;
        case 'milestone':
            return input.milestoneId !== undefined;
        case 'goal':
            return input.goalId !== undefined;
        case 'estimate':
            return input.estimatePoints !== undefined || input.estimateMinutes !== undefined;
        default:
            return true;
    }
}

/**
 * A bulk write's field-set check (2.4b-b, decision 109): every item against
 * its own type's set in its own project, all or nothing, the refusal naming
 * the item. One read per project of the batch.
 */
async function assertBulkFieldWrite(
    db: PrismaTx,
    ctx: RequestContext,
    items: ReadonlyArray<{ number: number; typeId: string; projectId: string; stateCategory: WorkflowStateCategory; project: { keyPrefix: string } }>,
    named: FieldValues,
): Promise<void> {
    const byProject = new Map<string, typeof items[number][]>();
    for (const item of items) byProject.set(item.projectId, [...(byProject.get(item.projectId) ?? []), item]);
    for (const [projectId, group] of byProject) {
        // guardrail-allow: n+1 — one field-set read per project of the batch (at most BULK_MAX items).
        const sets = await loadFieldSets(db, ctx, group.map((i) => i.typeId), projectId);
        for (const item of group) checkWrite(sets.get(item.typeId)!, named, { open: !isClosedCategory(item.stateCategory), subject: keyOf(item) });
    }
}

/** An existing item's values as the field set reads them (a type change checks them all); the estimate under the team's unit (3.4a). */
function itemFieldValues(row: NonNullable<Awaited<ReturnType<typeof WorkItemRepository.getById>>>, estimateUnit: EstimateUnit | null = null): FieldValues {
    const dto = toWorkItemDto(row);
    return {
        description: row.description,
        assigneeId: dto.assigneeId,
        waitingOnUserId: dto.waitingOnUserId,
        priority: dto.priority,
        labelIds: dto.labelIds,
        startDate: dto.startDate,
        dueDate: dto.dueDate,
        cycleId: dto.cycleId,
        milestoneId: dto.milestoneId,
        goalId: dto.goalId,
        answerCommentId: dto.answerCommentId,
        estimate: countedEstimate(estimateUnit, row),
        customFields: dto.customFields,
    };
}

/**
 * A create's values as the field set reads them; `estimate` is already the
 * unit's value (3.4a), the description its item text's projection (4.1g: a
 * document holding text or a mention is present, an empty one is not).
 */
function createValues(plan: CreateWorkItemInput & { estimate?: number | null }, description: ItemText | null): FieldValues {
    return {
        description: description?.plainText ?? null,
        assigneeId: plan.assigneeId ?? null,
        waitingOnUserId: plan.waitingOnUserId ?? null,
        priority: plan.priority ?? 'NONE',
        labelIds: plan.labelIds ?? [],
        startDate: plan.startDate ?? null,
        dueDate: plan.dueDate ?? null,
        cycleId: plan.cycleId ?? null,
        milestoneId: plan.milestoneId ?? null,
        goalId: plan.goalId ?? null,
        estimate: plan.estimate ?? null,
        customFields: plan.customFields ?? {},
    };
}

/**
 * Decision 117 (2.4b-c): the creator of an item whose type shows the answer
 * watches it, so the asker hears when it is answered. Never the workspace
 * system user, who has no membership.
 */
async function watchIfAnswerShown(db: PrismaTx, ctx: RequestContext, set: ResolvedFieldSet, workItemId: string): Promise<boolean> {
    if (requirementOf(set, 'answer') === 'HIDDEN' || isTenantSystemUserId(ctx.userId)) return false;
    // The creator's membership FOR KEY SHARE (the item is this transaction's
    // own new row): a removal of the creator in flight is waited for and the
    // watch skipped, as if the create had committed first and the removal
    // cascaded it (Hardening H2, issue #109).
    if (!(await MembershipRepository.lockActiveUserIds(db, ctx, [ctx.userId])).has(ctx.userId)) return false;
    await WorkItemWatcherRepository.add(db, ctx, workItemId, ctx.userId);
    return true;
}

/**
 * The create path inside a caller's transaction: every rule of a create
 * (visibility, a writable project, a template's projection, type, state,
 * assignee, cycle, milestone, labels, parent, the key number, the order,
 * custom fields), its audit entry, a template's sub-items, the automation
 * event and the assignment email, in that order, and nothing after the
 * commit. `createWorkItem` runs it alone; the intake accept (2.6a) runs it
 * with the request's own writes, so an accepted request and its item commit
 * together. `metadata` adds to the `WORK_ITEM_CREATED` entry (the accept's
 * request id and channel). The caller asserts `work_items.create`, and rings
 * the due and assignment bells after ITS commit (`emitCreatedItemBells`).
 */
/** Whether a create takes the workspace's graph lock: a parent, or a template's sub-items. */
function takesGraphLock(input: Pick<CreateWorkItemInput, 'parentId' | 'templateId'>): boolean {
    return !!(input.parentId || input.templateId);
}

export async function createWorkItemInTx(
    db: PrismaTx,
    ctx: RequestContext,
    input: CreateWorkItemInput,
    opts: CreateInTxOptions = {},
): Promise<WorkItemDto & { templateSkipped?: string[] }> {
    // The graph lock comes FIRST, before any row read or lock (a
    // template may bring sub-items, which are parent links).
    if (takesGraphLock(input)) await lockWorkItemGraph(db, ctx.tenantId);
    const v = await visibleProjects(ctx, db);
    const project = await ProjectRepository.getVisible(db, ctx, v, input.projectId);
    if (!project) throw notFound('Project not found');
    assertProjectWritable(project);
    // The team's estimate unit (3.4a, decision 257): it decides the column,
    // refuses a value in the other one, and the field set's estimate rule.
    // Read only when the create names an estimate (a template's context
    // brings its own read): a create without one stays within its statement
    // budget (`tests/perf/statements.test.ts`).
    const namesEstimate = input.estimatePoints !== undefined || input.estimateMinutes !== undefined;
    let estimateUnit: EstimateUnit | null | undefined = namesEstimate ? ((await TeamRepository.estimateUnitOf(db, ctx, project.teamId)) ?? null) : undefined;
    const asked = namesEstimate ? requestedEstimate(input, estimateUnit ?? null) : undefined;

    // A template is projected into the create (the ONE projection,
    // `templateToCreateInput`), then the create runs as any other.
    let fromTemplate: TemplateProjection | null = null;
    let plan: CreateWorkItemInput = input;
    if (input.templateId) {
        const template = await loadUsableTemplate(db, ctx, project.id, input.templateId);
        const source = templateSource(template);
        const use = await templateUseContextInTx(db, ctx, project, peopleNamedBy(source));
        if (estimateUnit === undefined) estimateUnit = use.estimateUnit;
        fromTemplate = templateToCreateInput(source, overridesOf(input), use);
        plan = {
            ...input,
            title: fromTemplate.title,
            description: fromTemplate.description,
            typeId: fromTemplate.typeId ?? undefined,
            priority: fromTemplate.priority,
            labelIds: fromTemplate.labelIds,
            assigneeId: fromTemplate.assigneeId,
            dueDate: fromTemplate.dueDate,
            milestoneId: fromTemplate.milestoneId,
            estimatePoints: fromTemplate.estimatePoints,
            estimateMinutes: fromTemplate.estimateMinutes,
            customFields: fromTemplate.customFields,
        };
    }
    // The projection keeps only the unit's column; a request's value was checked above.
    let estimate: number | null = asked !== undefined ? asked : estimateUnit !== undefined ? countedEstimate(estimateUnit, plan) : null;
    const title = sanitizePlainText(plan.title ?? '').trim();
    if (!title) throw badRequest('A work item needs a title.');
    if (!plan.typeId) throw badRequest('A work item needs a type.');

    const type = await WorkItemTypeRepository.getById(db, ctx, plan.typeId);
    if (!type) throw notFound('Work item type not found');
    if (type.archivedAt && fromTemplate && input.typeId === undefined) {
        throw new ConflictError(`The template's type ${type.name} is archived. Choose another type.`, { reason: 'TEMPLATE_TYPE_ARCHIVED' });
    }
    if (type.archivedAt) throw badRequest(`The type ${type.name} is archived and takes no new work items.`);

    const state = input.stateId
        ? await TeamRepository.getState(db, ctx, input.stateId)
        : await TeamRepository.defaultState(db, ctx, project.teamId);
    if (!state) throw input.stateId ? notFound('Workflow state not found') : new ConflictError('The team has no default state.', { reason: 'NO_DEFAULT_STATE' });
    if (state.teamId !== project.teamId) throw badRequest(`${state.name} belongs to another team's workflow.`);
    if (state.archivedAt) throw badRequest(`${state.name} is archived and takes no work items.`);

    // The type's field set (2.4b-b, decisions 109 to 111): a hidden value a
    // template or a source brought is skipped and named; one the request
    // named is refused; an open item fills every required field.
    const fieldSet = await loadFieldSet(db, ctx, type.id, project.id, estimateUnit !== undefined ? estimateUnit : ESTIMATE_UNIT_IF_RULED);
    const projected = (key: FieldKey): boolean =>
        opts.projected === 'all' || (opts.projected === 'customFields' && key.startsWith('cf:')) || (fromTemplate !== null && !requestNames(input, key));
    // The description as item text (4.1g, decisions 340, 372 and 374): a
    // document validated (400 `RICH_TEXT_INVALID`), a plain string converted
    // by its lines; its tokens name people only when a person writes it in
    // their own create request (`opts.mentions`), never a template's, an
    // intake request's or a repeat's text (decision 129).
    let descriptionText = itemTextFromInput(plan.description, {
        field: 'description',
        mentions: tokenAllowance(!!opts.mentions && input.description !== undefined && writesAsPerson(ctx)),
    });
    const checked = checkCreate(fieldSet, createValues({ ...plan, estimate }, descriptionText), { open: !isClosedCategory(state.category), projected });
    if (checked.skipped.length > 0) {
        const v2 = checked.values;
        if (!v2.description) descriptionText = null;
        plan = {
            ...plan,
            description: descriptionText?.document ?? null,
            assigneeId: v2.assigneeId ?? null,
            waitingOnUserId: v2.waitingOnUserId ?? null,
            priority: (v2.priority ?? 'NONE') as WorkItemPriority,
            labelIds: [...(v2.labelIds ?? [])],
            startDate: (v2.startDate as string | null | undefined) ?? null,
            dueDate: (v2.dueDate as string | null | undefined) ?? null,
            cycleId: v2.cycleId ?? null,
            milestoneId: v2.milestoneId ?? null,
            goalId: v2.goalId ?? null,
            customFields: v2.customFields ?? {},
        };
        estimate = v2.estimate ?? null;
    }
    const fieldSkipped = checked.skipped;
    // Start after due is refused (3.1a, ADR 0010 §3), whichever path brought the dates.
    assertStartNotAfterDue(plan.startDate, plan.dueDate);
    const description = descriptionText?.plainText ?? null;
    const labelIds = uniqueIds(plan.labelIds ?? []);

    if (plan.waitingOnUserId && isClosedCategory(state.category)) throw refuseWaitingOnClosed();
    if (plan.cycleId) await assertCycleTakesItems(db, ctx, plan.cycleId, project.teamId);
    if (plan.milestoneId) await assertMilestoneOfProject(db, ctx, plan.milestoneId, project.id);
    // The direct goal (3.2a): live, unarchived, read FOR KEY SHARE; naming one asks goals.view.
    if (plan.goalId) await assertGoalLinkable(db, ctx, plan.goalId);
    if (labelIds.length > 0) await assertLabelsUsable(db, ctx, labelIds, project.teamId);
    const subItems = fromTemplate?.subItems ?? opts.subItems ?? [];
    if (input.parentId) await assertParentAllowed(db, ctx, v, input.parentId, { projectId: project.id, subtreeHeight: subItems.length > 0 ? 1 : 0 });

    // The number first: its row lock serialises creates in the project,
    // so the append below reads a settled last key.
    const number = opts.import?.keptNumber
        ? await ProjectRepository.claimKeptNumber(db, ctx, project.id, opts.import.keptNumber)
        : await ProjectRepository.claimNumber(db, ctx, project.id);
    // The people it names, after the rows the insert's keys will hold
    // (issue #113): the parent first, after the sequence row, then each
    // person's membership.
    if (input.parentId && (plan.assigneeId || plan.waitingOnUserId)) await WorkItemRepository.lockParentForKeyShare(db, ctx, input.parentId);
    if (plan.assigneeId) await assertActiveMember(db, ctx, plan.assigneeId);
    if (plan.waitingOnUserId) await assertActiveMember(db, ctx, plan.waitingOnUserId, 'The person it waits on');
    const sortKey = opts.import?.sortKey !== undefined && !input.position ? await importSortKey(db, ctx, project.id, opts.import.sortKey) : await sortKeyForPosition(db, ctx, project.id, input.position);
    const now = new Date();
    // A new item is created INTO its state: the timestamps a move from
    // the backlog into that state writes.
    const effects = stateTransitionEffects('BACKLOG', state.category, {}, now);
    // An import keeps the source's times where the state has them (decision 730).
    const imported = importedTimes(opts.import, state.category, effects);

    const row = await WorkItemRepository.create(db, ctx, {
        projectId: project.id,
        teamId: project.teamId,
        number,
        typeId: type.id,
        title,
        // The projection and its document, together (4.1g, decision 369).
        description: descriptionText?.plainText ?? null,
        descriptionJson: descriptionText?.json ?? null,
        stateId: state.id,
        stateCategory: state.category,
        priority: plan.priority ?? 'NONE',
        assigneeId: plan.assigneeId ?? null,
        waitingOnUserId: plan.waitingOnUserId ?? null,
        parentId: input.parentId ?? null,
        cycleId: plan.cycleId ?? null,
        milestoneId: plan.milestoneId ?? null,
        goalId: plan.goalId ?? null,
        ...(estimate !== null && estimateUnit ? { [estimateColumnOf(estimateUnit)]: estimate } : {}),
        recurrenceId: opts.recurrenceId ?? null,
        occurrenceOn: parseDateOnly(opts.occurrenceOn ?? null),
        sortKey,
        startDate: parseDateOnly(plan.startDate),
        dueDate: parseDateOnly(plan.dueDate),
        startedAt: imported.startedAt,
        completedAt: imported.completedAt,
        cancelledAt: imported.cancelledAt,
        ...(opts.import?.createdAt ? { createdAt: opts.import.createdAt } : {}),
    });
    if (labelIds.length > 0) await LabelRepository.attach(db, ctx, row.id, labelIds);
    // The description's search vector (2.7f, ADR 0008), in this transaction.
    if (description) await SearchVectorRepository.replaceForSource(db, ctx, { workItemId: row.id, commentId: null }, description);
    const customFieldIds = await writeInitialCustomFieldValues(db, ctx, { id: row.id, projectId: project.id }, plan.customFields ?? {});
    const key = formatKey(project.keyPrefix, number);
    const creatorWatching = await watchIfAnswerShown(db, ctx, fieldSet.set, row.id);
    // The type's default review steps, round 1 PLANNED (2.8c, decision 159).
    const reviewDefaults = await copyTypeReviewDefaultsInTx(db, ctx, { id: row.id, typeId: type.id, projectId: project.id, assigneeId: row.assigneeId, stateCategory: state.category, key });

    await logEvent(db, ctx, {
        action: 'WORK_ITEM_CREATED',
        entityType: 'WorkItem',
        entityId: row.id,
        details: `Created work item ${key}: ${title}`,
        detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'created', summary: 'WORK_ITEM_CREATED', ...(opts.import ? { via: 'import' as const } : {}) },
        metadata: {
            ...(opts.import ? { importId: opts.import.importId } : {}),
            typeId: type.id,
            priority: row.priority,
            projectId: project.id,
            parentId: row.parentId,
            ...(row.cycleId ? { cycleId: row.cycleId } : {}),
            ...(row.milestoneId ? { milestoneId: row.milestoneId } : {}),
            ...(row.goalId ? { goalId: row.goalId } : {}),
            ...(estimate !== null && estimateUnit ? { estimateUnit, estimate } : {}),
            ...(row.waitingOnUserId ? { waitingOnUserId: row.waitingOnUserId } : {}),
            ...(customFieldIds.length ? { customFieldIds } : {}),
            ...(fromTemplate ? { templateId: input.templateId, ...(fromTemplate.skipped.length ? { templateSkipped: fromTemplate.skipped } : {}) } : {}),
            ...(fieldSkipped.length ? { fieldSetSkipped: fieldSkipped } : {}),
            ...(creatorWatching ? { creatorWatching: true } : {}),
            ...copiedReviewDefaultsMetadata(reviewDefaults),
            ...(opts.metadata ?? {}),
        },
    });
    if (opts.mentions && input.description !== undefined && descriptionText) {
        const m = await recordMentionsInTx(db, ctx, { workItemId: row.id, projectId: project.id, key, commentId: null }, descriptionText.mentionIds);
        opts.mentions.notify.push(...m.notify);
    }
    // The template's sub-items, in its order, in this transaction.
    // Each is checked against the type's field set like any create (decision 111).
    const subSkipped: string[] = [];
    for (const sub of subItems) {
        // guardrail-allow: n+1 — a template's sub-items, at most TEMPLATE_LIMITS.subItems (50), each claiming its number in order.
        const made = await insertTemplateItemInTx(db, ctx, project, { parentId: row.id, typeId: type.id, title: sub.title, milestoneId: row.milestoneId, templateId: input.templateId ?? null }, fieldSet);
        subSkipped.push(...made.skipped);
    }

    // An import is silent (decision 734): no automation event, no assignment email.
    if (!opts.import) await emitAutomationEvent(ctx, {
        event: 'WORK_ITEM_CREATED',
        entityType: 'WorkItem',
        entityId: row.id,
        actorUserId: ctx.userId,
        stableKey: row.id,
        data: {
            projectId: project.id,
            teamId: project.teamId,
            version: row.version,
            typeId: type.id,
            stateId: state.id,
            stateCategory: state.category,
            priority: row.priority,
            assigneeId: row.assigneeId,
            parentId: row.parentId,
        },
    }, db);

    if (row.assigneeId && !opts.import) {
        await enqueueAssignedEmail(db, ctx, row.assigneeId, [{ id: row.id, title, key, typeName: type.name }]);
    }
    const withLabels = labelIds.length > 0 ? { ...row, labels: labelIds.map((labelId) => ({ labelId })) } : row;
    const allSkipped = [...new Set([...(fromTemplate?.skipped ?? []), ...fieldSkipped, ...subSkipped])];
    const skipped = allSkipped.length > 0 ? { templateSkipped: allSkipped } : {};
    if (customFieldIds.length === 0) return { ...toWorkItemDto(withLabels), ...skipped };
    const reread = await WorkItemRepository.getById(db, ctx, v, row.id);
    return { ...toWorkItemDto({ ...withLabels, customFieldValues: reread?.customFieldValues ?? [] }), ...skipped };
}

/**
 * The started, completed and cancelled times of a created item: the state's
 * own (`stateTransitionEffects` at the create), or an import's source times
 * where the state has them (5.5a, decision 730): a started time on a started
 * or closed item, a completed time on a done one, a cancelled one's on a
 * cancelled one.
 */
function importedTimes(
    imp: ImportCreateOptions | undefined,
    category: WorkflowStateCategory,
    effects: { startedAt?: Date | null; completedAt?: Date | null; cancelledAt?: Date | null },
): { startedAt: Date | null; completedAt: Date | null; cancelledAt: Date | null } {
    const base = { startedAt: effects.startedAt ?? null, completedAt: effects.completedAt ?? null, cancelledAt: effects.cancelledAt ?? null };
    if (!imp) return base;
    const closedAt = imp.completedAt ?? null;
    return {
        startedAt: base.startedAt && imp.startedAt ? imp.startedAt : base.startedAt,
        completedAt: category === 'DONE' && closedAt ? closedAt : base.completedAt,
        cancelledAt: category === 'CANCELLED' && closedAt ? closedAt : base.cancelledAt,
    };
}

/** After a create's commit: the due reminder, the assignment bell and the waiting-on bell (2.4b). */
export async function emitCreatedItemBells(ctx: RequestContext, result: WorkItemDto): Promise<void> {
    await emitDueBell(ctx, { ...result, dueDate: parseDateOnly(result.dueDate) });
    if (result.assigneeId) {
        await emitAssignedBells(ctx, result.assigneeId, [{ id: result.id, title: result.title, key: result.key }]);
    }
    await emitWaitingOnBell(ctx, result.waitingOnUserId, { id: result.id, title: result.title, key: result.key });
}

/**
 * Work a caller runs in the create's own transaction (sub-phase 5.1a: an
 * automation's "Create work item" checks for its open item before the create
 * and records the new one after it, decision 626, so two executions cannot
 * both create). `before` may throw to create nothing; nothing has been
 * written by then.
 */
export interface CreateWorkItemHooks {
    before?: (db: PrismaTx) => Promise<void>;
    after?: (db: PrismaTx, item: WorkItemDto) => Promise<void>;
}

export async function createWorkItem(ctx: RequestContext, input: CreateWorkItemInput, hooks: CreateWorkItemHooks = {}): Promise<WorkItemDto & { templateSkipped?: string[] }> {
    assertCanCreateWorkItem(ctx);
    // A template's sub-items (up to 50) are made in the same transaction.
    const mentions = { notify: [] as string[] };
    // Creates in one project take turns before opening a transaction, so a
    // waiting create holds no pooled connection (decision 174). A create that
    // takes the graph lock (a parent, or a template's sub-items) first takes
    // its workspace's graph turn, in the locks' order (decision 254).
    const create = () =>
        inProjectSequenceQueue(ctx.tenantId, input.projectId, () =>
            runInTenantContext(
                ctx,
                async (db) => {
                    if (hooks.before) await hooks.before(db);
                    const created = await createWorkItemInTx(db, ctx, input, { mentions });
                    if (hooks.after) await hooks.after(db, created);
                    return created;
                },
                input.templateId ? { timeout: 20_000 } : undefined,
            ),
        );
    const result = takesGraphLock(input) ? await inWorkItemGraphQueue(ctx.tenantId, create) : await create();
    // After the commit: the due reminder, the assignment bell and the waiting-on bell (2.4b),
    // then the people the description mentions (2.7d).
    await emitDueBell(ctx, { ...result, dueDate: parseDateOnly(result.dueDate) });
    if (result.assigneeId) {
        await emitAssignedBells(ctx, result.assigneeId, [{ id: result.id, title: result.title, key: result.key }]);
    }
    await emitWaitingOnBell(ctx, result.waitingOnUserId, { id: result.id, title: result.title, key: result.key });
    await emitMentionBells(ctx, { id: result.id, title: result.title, key: result.key }, { commentId: null }, mentions.notify);
    // Roadmap 3.3b (decision 233): the assignee's calendar, within a minute.
    await enqueueCalendarSync(ctx, { userIds: [result.assigneeId] });
    return result;
}

/**
 * An item a template makes alongside a create (2.5c): an item template's
 * sub-items, and a project template's starter items and theirs. Made in the
 * caller's transaction in the team's default state, numbered and placed after
 * the project's last item, audited with the template it came from. Its
 * fields have been projected by `templateToCreateInput` and checked by the
 * caller; no person is assigned, so no bell or mail follows.
 */
export async function insertTemplateItemInTx(
    db: PrismaTx,
    ctx: RequestContext,
    project: { id: string; teamId: string; keyPrefix: string },
    sub: {
        parentId: string | null;
        typeId: string;
        title: string;
        /** A template's item text (a document, or a version 1 project template's text), never mentioning (decision 129). */
        description?: ItemTextInput;
        priority?: WorkItemPriority;
        labelIds?: readonly string[];
        dueDate?: string | null;
        milestoneId: string | null;
        templateId: string | null;
        projectTemplateId?: string;
        /** A starter item's estimate (3.4a), already projected to the team's unit's column. */
        estimatePoints?: number | null;
        estimateMinutes?: number | null;
    },
    /** The type's field set in the project, when the caller has read it (it reads it otherwise). */
    fieldSet?: LoadedFieldSet,
) {
    const state = await TeamRepository.defaultState(db, ctx, project.teamId);
    if (!state) throw new ConflictError('The team has no default state.', { reason: 'NO_DEFAULT_STATE' });
    // The type's field set (2.4b-b, decision 111): checked like any create;
    // every value here came from a template, so a hidden one is skipped and named.
    const loaded = fieldSet ?? (await loadFieldSet(db, ctx, sub.typeId, project.id));
    // A template's text names nobody (decision 129): its mention nodes render as text.
    let descriptionText = itemTextFromInput(sub.description, { field: 'description' });
    const checked = checkCreate(
        loaded,
        {
            description: descriptionText?.plainText ?? null,
            priority: sub.priority ?? 'NONE',
            labelIds: sub.labelIds ?? [],
            dueDate: sub.dueDate ?? null,
            milestoneId: sub.milestoneId,
            assigneeId: null,
            waitingOnUserId: null,
            startDate: null,
            cycleId: null,
            estimate: sub.estimatePoints ?? sub.estimateMinutes ?? null,
            customFields: {},
        },
        { open: !isClosedCategory(state.category), projected: () => true, subject: `The item "${sanitizePlainText(sub.title).trim()}" a template makes` },
    );
    if (!checked.values.description) descriptionText = null;
    sub = {
        ...sub,
        priority: (checked.values.priority ?? 'NONE') as WorkItemPriority,
        labelIds: checked.values.labelIds ?? [],
        dueDate: (checked.values.dueDate as string | null | undefined) ?? null,
        milestoneId: checked.values.milestoneId ?? null,
        // A hidden estimate is skipped (`hidden:estimate`): both columns go.
        ...(checked.values.estimate === null || checked.values.estimate === undefined ? { estimatePoints: null, estimateMinutes: null } : {}),
    };
    const number = await ProjectRepository.claimNumber(db, ctx, project.id);
    const sortKey = await sortKeyForPosition(db, ctx, project.id, undefined);
    const effects = stateTransitionEffects('BACKLOG', state.category, {}, new Date());
    const title = sanitizePlainText(sub.title).trim();
    const description = descriptionText?.plainText ?? null;
    const row = await WorkItemRepository.create(db, ctx, {
        projectId: project.id,
        teamId: project.teamId,
        number,
        typeId: sub.typeId,
        title,
        description: descriptionText?.plainText ?? null,
        descriptionJson: descriptionText?.json ?? null,
        stateId: state.id,
        stateCategory: state.category,
        priority: sub.priority ?? 'NONE',
        assigneeId: null,
        parentId: sub.parentId,
        cycleId: null,
        milestoneId: sub.milestoneId,
        estimatePoints: sub.estimatePoints ?? null,
        estimateMinutes: sub.estimateMinutes ?? null,
        sortKey,
        startDate: null,
        dueDate: parseDateOnly(sub.dueDate ?? null),
        startedAt: effects.startedAt ?? null,
        completedAt: effects.completedAt ?? null,
        cancelledAt: effects.cancelledAt ?? null,
    });
    if (sub.labelIds && sub.labelIds.length > 0) await LabelRepository.attach(db, ctx, row.id, [...sub.labelIds]);
    // The description's search vector (2.7f, ADR 0008), in the caller's transaction.
    if (description) await SearchVectorRepository.replaceForSource(db, ctx, { workItemId: row.id, commentId: null }, description);
    const key = formatKey(project.keyPrefix, number);
    const creatorWatching = await watchIfAnswerShown(db, ctx, loaded.set, row.id);
    // The type's default review steps, round 1 PLANNED (2.8c, decision 159).
    const reviewDefaults = await copyTypeReviewDefaultsInTx(db, ctx, { id: row.id, typeId: sub.typeId, projectId: project.id, assigneeId: null, stateCategory: state.category, key });
    await logEvent(db, ctx, {
        action: 'WORK_ITEM_CREATED',
        entityType: 'WorkItem',
        entityId: row.id,
        details: `Created work item ${key}: ${title}`,
        detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'created', summary: 'WORK_ITEM_CREATED' },
        metadata: {
            typeId: sub.typeId,
            priority: row.priority,
            projectId: project.id,
            parentId: sub.parentId,
            ...(sub.templateId ? { templateId: sub.templateId } : {}),
            ...(sub.projectTemplateId ? { projectTemplateId: sub.projectTemplateId } : {}),
            ...(checked.skipped.length ? { fieldSetSkipped: checked.skipped } : {}),
            ...(creatorWatching ? { creatorWatching: true } : {}),
            ...copiedReviewDefaultsMetadata(reviewDefaults),
        },
    });
    await emitAutomationEvent(ctx, {
        event: 'WORK_ITEM_CREATED',
        entityType: 'WorkItem',
        entityId: row.id,
        actorUserId: ctx.userId,
        stableKey: row.id,
        data: { projectId: project.id, teamId: project.teamId, version: row.version, typeId: sub.typeId, stateId: state.id, stateCategory: state.category, priority: row.priority, assigneeId: null, parentId: sub.parentId },
    }, db);
    return { row, key, skipped: checked.skipped };
}

async function assertLabelsUsable(db: PrismaTx, ctx: RequestContext, labelIds: readonly string[], teamId: string) {
    const labels = await LabelRepository.getMany(db, ctx, labelIds);
    if (labels.length !== labelIds.length) throw notFound('Label not found');
    for (const label of labels) {
        if (label.deletionStartedAt) {
            throw new ConflictError(`The label ${label.name} is being deleted.`, { reason: 'LABEL_BEING_DELETED' });
        }
        if (label.teamId && label.teamId !== teamId) throw badRequest(`The label ${label.name} belongs to another team.`);
    }
}

export { assertLabelsUsable };

// ─── Update ───────────────────────────────────────────────────────────────

export interface UpdateWorkItemInput {
    title?: string;
    /** An item-text document, or a plain string accepted for good (4.1g, decision 372). */
    description?: ItemTextInput;
    priority?: WorkItemPriority;
    typeId?: string;
    startDate?: string | null;
    dueDate?: string | null;
}

/**
 * A multi-field edit. A title or description change must name the version it
 * was based on (`If-Match`, ADR 0002 §9): a 428 without it, a 409 when the
 * item has moved on. The audit entry lists the changed field NAMES only,
 * never the description's text (ADR 0002 §11).
 */
/**
 * Where an edit came from, when not the item's own forms: the calendar
 * read-back (3.3c, decision 225) applies a moved day as the member's own
 * due-date edit through this function, refused on a closed item (409
 * `ITEM_CLOSED`, decision 225's checks) and audited with `via` and the
 * provider.
 */
export interface UpdateWorkItemVia {
    via: 'calendar';
    provider: 'GOOGLE' | 'MICROSOFT';
}

/** An import again's update (5.5a, decision 732): audited `via: 'import'` with the import. */
export interface UpdateWorkItemImport {
    via: 'import';
    importId: string;
}

/**
 * The edit inside a caller's transaction (5.5a: an import again updates an
 * item nobody has edited since its import, decision 732, in its chunk's
 * transaction). The caller asserts the key; `updateWorkItem` runs it alone
 * and rings after its commit.
 */
export async function updateWorkItemInTx(
    db: PrismaTx,
    ctx: RequestContext,
    id: string,
    input: UpdateWorkItemInput,
    expectedVersion: number | undefined,
    origin?: UpdateWorkItemVia | UpdateWorkItemImport,
) {
    const patch: WorkItemPatch = {};
    if (input.title !== undefined) {
        patch.title = sanitizePlainText(input.title).trim();
        if (!patch.title) throw badRequest('A work item needs a title.');
    }
    // The description's document and projection, written together (4.1g); a
    // person's plain string mentions through its tokens (decision 374), never
    // an import's text (5.5a, rule 13: decision 129, not the person's own).
    const descriptionText = input.description !== undefined
        ? itemTextFromInput(input.description, { field: 'description', mentions: tokenAllowance(writesAsPerson(ctx) && origin?.via !== 'import') })
        : undefined;
    if (descriptionText !== undefined) {
        patch.description = descriptionText?.plainText ?? null;
        patch.descriptionJson = descriptionText?.json ?? null;
    }
    if (input.priority !== undefined) patch.priority = input.priority;
    if (input.startDate !== undefined) patch.startDate = parseDateOnly(input.startDate);
    if (input.dueDate !== undefined) patch.dueDate = parseDateOnly(input.dueDate);

    const v = await visibleProjects(ctx, db);
    const before = await loadWritableItem(db, ctx, v, id);
    if (input.typeId !== undefined && input.typeId !== before.typeId) {
        const type = await WorkItemTypeRepository.getById(db, ctx, input.typeId);
        if (!type) throw notFound('Work item type not found');
        if (type.archivedAt) throw badRequest(`The type ${type.name} is archived.`);
        patch.typeId = type.id;
    }
    // A change read back from a calendar never reaches a closed item (3.3c, decision 225).
    if (origin?.via === 'calendar' && isClosedCategory(before.stateCategory)) {
        throw new ConflictError('The work item is closed; its due date is not changed from a calendar.', { reason: 'ITEM_CLOSED' });
    }
    // The document is the description's own column: the audit names `description` only.
    const changedFields = Object.keys(patch).filter((f) => f !== 'descriptionJson');
    if (changedFields.length === 0) return { item: before, changedFields, dueChanged: false, startChanged: false, mentioned: [] as string[] };
    // The field set (2.4b-b, decision 109): of the item's type, or of the
    // new type, whose whole set the item must then fill.
    const open = !isClosedCategory(before.stateCategory);
    const named: FieldValues = {};
    if (patch.description !== undefined) named.description = patch.description;
    if (patch.priority !== undefined) named.priority = patch.priority;
    if (patch.startDate !== undefined) named.startDate = patch.startDate;
    if (patch.dueDate !== undefined) named.dueDate = patch.dueDate;
    const estimateUnit = (await TeamRepository.estimateUnitOf(db, ctx, before.teamId)) ?? null;
    const fieldSet = await loadFieldSet(db, ctx, patch.typeId ?? before.typeId, before.projectId, estimateUnit);
    checkWrite(fieldSet, named, { open });
    // A date change must not put the start after the due date (3.1a, ADR 0010 §3).
    if (patch.startDate !== undefined || patch.dueDate !== undefined) {
        assertStartNotAfterDue(patch.startDate !== undefined ? patch.startDate : before.startDate, patch.dueDate !== undefined ? patch.dueDate : before.dueDate);
    }
    if (patch.typeId) {
        const current = await WorkItemRepository.getById(db, ctx, v, id);
        if (current) checkTypeChange(fieldSet, { ...itemFieldValues(current, estimateUnit), ...named }, { open });
    }
    const count = await WorkItemRepository.updateVersioned(db, ctx, v, id, expectedVersion, patch);
    if (count === 0) await throwWriteConflict(db, ctx, v, id);
    // A description edit replaces its search vector (2.7f); cleared, it is removed.
    if (patch.description !== undefined) {
        await SearchVectorRepository.replaceForSource(db, ctx, { workItemId: id, commentId: null }, patch.description);
    }
    await logEvent(db, ctx, {
        action: 'WORK_ITEM_UPDATED',
        entityType: 'WorkItem',
        entityId: id,
        details: origin?.via === 'calendar' ? `Updated work item ${keyOf(before)} from a calendar` : origin?.via === 'import' ? `Updated work item ${keyOf(before)} from an import` : `Updated work item ${keyOf(before)}`,
        detailsJson: {
            category: 'entity_lifecycle',
            entityName: 'WorkItem',
            operation: 'updated',
            changedFields,
            ...(origin?.via === 'calendar' ? { via: origin.via, provider: origin.provider } : origin ? { via: origin.via } : {}),
        },
        metadata: origin?.via === 'calendar'
            ? { changedFields, via: origin.via, provider: origin.provider, dueDate: { from: dateOnly(before.dueDate), to: dateOnly(patch.dueDate ?? null) } }
            : origin ? { changedFields, via: origin.via, importId: origin.importId } : { changedFields },
    });
    const dueChanged = input.dueDate !== undefined && (before.dueDate?.getTime() ?? null) !== (patch.dueDate?.getTime() ?? null);
    const startChanged = input.startDate !== undefined;
    // The description's mentions (2.7d): only people the edit adds are notified.
    const mentioned = descriptionText !== undefined
        ? (await recordMentionsInTx(db, ctx, { workItemId: id, projectId: before.projectId, key: keyOf(before), commentId: null }, descriptionText?.mentionIds ?? [])).notify
        : [];
    return { item: before, changedFields, dueChanged, startChanged, mentioned };
}

export async function updateWorkItem(ctx: RequestContext, id: string, input: UpdateWorkItemInput, expectedVersion?: number, origin?: UpdateWorkItemVia) {
    assertCanEditWorkItems(ctx);
    if ((input.title !== undefined || input.description !== undefined) && expectedVersion === undefined) {
        throw preconditionRequired();
    }
    const result = await runInTenantContext(ctx, (db) => updateWorkItemInTx(db, ctx, id, input, expectedVersion, origin));

    const after = await getWorkItem(ctx, id);
    await emitMentionBells(ctx, { id, title: after.title, key: after.key }, { commentId: null }, result.mentioned);
    if (result.changedFields.length > 0) {
        await emitWorkItemEvent(ctx, 'WORK_ITEM_UPDATED', after, after.version, { changed: result.changedFields });
        // Material edits only: a title or description edit rings no bell.
        const material: string[] = [];
        if (result.dueChanged) material.push(after.dueDate ? `due date ${after.dueDate}` : 'due date cleared');
        if (result.startChanged && result.changedFields.includes('startDate')) {
            material.push(after.startDate ? `start date ${after.startDate}` : 'start date cleared');
        }
        if (material.length > 0) {
            await emitWatcherActivity(ctx, [
                { workItemId: id, kind: 'updated', discriminator: `v${after.version}`, detail: material.join(', ') },
            ]);
        }
        if (result.dueChanged) {
            await emitDueBell(ctx, { ...after, dueDate: parseDateOnly(after.dueDate) });
        }
        // Roadmap 3.3b (decision 233): a title or a due date is what a calendar shows.
        if (result.dueChanged || result.changedFields.includes('title')) await enqueueCalendarSync(ctx, { userIds: [after.assigneeId] });
    }
    return after;
}

// ─── State ────────────────────────────────────────────────────────────────

function toStateRef(s: { id: string; teamId: string; name: string; category: WorkflowStateCategory; archivedAt: Date | null }): StateRef {
    return s;
}

/**
 * Move an item to another state of its team. Audit inside the transaction;
 * after the COMMIT, the automation event and the watcher fan-out.
 */
export async function setWorkItemState(ctx: RequestContext, id: string, input: { stateId: string }, expectedVersion?: number) {
    assertCanEditWorkItems(ctx);
    const outcome = await runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const item = await loadWritableItem(db, ctx, v, id);
        const [from, to] = await Promise.all([TeamRepository.getState(db, ctx, item.stateId), TeamRepository.getState(db, ctx, input.stateId)]);
        if (!to) throw notFound('Workflow state not found');
        const err = checkWorkflowStateTransition(toStateRef(from!), toStateRef(to));
        if (err) throw badRequest(formatStateTransitionError(err), { reason: err.kind });
        // The type may require its review to finish before Done (2.8c, decision 149).
        await assertReviewAllowsDone(db, ctx, [{ item, fromCategory: from!.category, toCategory: to.category }]);
        const effects = stateTransitionEffects(from!.category, to.category, item);
        const count = await WorkItemRepository.updateVersioned(db, ctx, v, id, expectedVersion, {
            stateId: to.id,
            stateCategory: to.category,
            ...effects,
        });
        if (count === 0) await throwWriteConflict(db, ctx, v, id);
        // A close withdraws an open review round (decision 149).
        if (isClosedCategory(to.category)) await endOpenRoundsOnClose(db, ctx, [id], 'ITEM_CLOSED');
        await applyStateAudit(db, ctx, item, from!, to);
        return { item, from: from!, to };
    });

    // After the COMMIT.
    await afterStateCommit(ctx, [outcome]);
    return getWorkItem(ctx, id);
}

/** The state change's audit entry (inside the transaction). */
async function applyStateAudit(
    db: PrismaTx,
    ctx: RequestContext,
    item: { id: string; number: number; project: { keyPrefix: string } },
    from: { id: string; name: string; category: WorkflowStateCategory },
    to: { id: string; name: string; category: WorkflowStateCategory },
) {
    await logEvent(db, ctx, {
        action: 'WORK_ITEM_STATE_CHANGED',
        entityType: 'WorkItem',
        entityId: item.id,
        details: `Changed the state of ${keyOf(item)}: ${from.name} → ${to.name}`,
        detailsJson: {
            category: 'custom',
            event: 'state_changed',
            fromStateId: from.id,
            toStateId: to.id,
            fromCategory: from.category,
            toCategory: to.category,
        },
        metadata: { fromStateId: from.id, toStateId: to.id },
    });
}

/** After the COMMIT of one or more state changes: automation, then watchers. */
async function afterStateCommit(
    ctx: RequestContext,
    changes: ReadonlyArray<{
        item: { id: string; number: number; version: number; teamId: string; projectId: string; project: { keyPrefix: string } };
        from: { id: string; name: string; category: WorkflowStateCategory };
        to: { id: string; name: string; category: WorkflowStateCategory };
    }>,
) {
    for (const c of changes) {
        await emitAutomationEvent(ctx, {
            event: 'WORK_ITEM_STATE_CHANGED',
            entityType: 'WorkItem',
            entityId: c.item.id,
            actorUserId: ctx.userId,
            // One event per write: the version the change produced (the map's rule 6).
            stableKey: `${c.item.id}:v${c.item.version + 1}`,
            data: {
                version: c.item.version + 1,
                fromStateId: c.from.id,
                toStateId: c.to.id,
                fromCategory: c.from.category,
                toCategory: c.to.category,
                teamId: c.item.teamId,
                projectId: c.item.projectId,
            },
        });
    }
    await emitWatcherActivity(
        ctx,
        changes.map((c) => ({
            workItemId: c.item.id,
            kind: 'state_changed' as const,
            discriminator: `${c.from.id}->${c.to.id}`,
            detail: `state ${c.from.name} → ${c.to.name}`,
        })),
    );
    // Roadmap 3.3b (decision 233): an item closed or reopened leaves or joins its assignee's calendar.
    await enqueueCalendarSyncForItems(ctx, changes.map((c) => c.item.id));
}

export { applyStateAudit, afterStateCommit };

// ─── Assign ───────────────────────────────────────────────────────────────

/**
 * Assign the item to one ACTIVE member, or clear the assignee. Changing the
 * assignee does not touch the delegate (6.3, ADR 0003).
 */
export async function assignWorkItem(ctx: RequestContext, id: string, input: { assigneeId: string | null }, expectedVersion?: number) {
    assertCanAssignWorkItems(ctx);
    const outcome = await runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        await loadWritableItem(db, ctx, v, id);
        // The item's row first, then the person's membership (issue #113).
        await WorkItemRepository.lockForWrite(db, ctx, [id]);
        const item = await loadWritableItem(db, ctx, v, id);
        if (item.assigneeId === input.assigneeId) return { item, changed: false, typeName: null as string | null, reviewNotices: [] as ReviewNoticeOut[] };
        await assertFieldWrite(db, ctx, item, { assigneeId: input.assigneeId });
        if (input.assigneeId) await assertActiveMember(db, ctx, input.assigneeId);
        const count = await WorkItemRepository.updateVersioned(db, ctx, v, id, expectedVersion, { assigneeId: input.assigneeId });
        if (count === 0) await throwWriteConflict(db, ctx, v, id);
        await logEvent(db, ctx, {
            action: 'WORK_ITEM_ASSIGNED',
            entityType: 'WorkItem',
            entityId: id,
            details: `Assigned work item ${keyOf(item)}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: ['assigneeId'] },
            metadata: { fromAssigneeId: item.assigneeId, toAssigneeId: input.assigneeId },
        });
        await emitWorkItemEvent(ctx, 'WORK_ITEM_ASSIGNED', item, item.version + 1, { fromAssigneeId: item.assigneeId, toAssigneeId: input.assigneeId }, db);
        // A person never reviews their own work (decision 158): their pending rows go.
        const reviewNotices = await withdrawNewAssigneeRows(db, ctx, v, [item], input.assigneeId);
        const type = await WorkItemTypeRepository.getById(db, ctx, item.typeId);
        if (input.assigneeId) {
            await enqueueAssignedEmail(db, ctx, input.assigneeId, [{ id, title: item.title, key: keyOf(item), typeName: type?.name ?? null }]);
        }
        return { item, changed: true, typeName: type?.name ?? null, reviewNotices };
    });

    const after = await getWorkItem(ctx, id);
    if (outcome.changed) {
        if (input.assigneeId) {
            await emitDueBell(ctx, { ...after, dueDate: parseDateOnly(after.dueDate) });
            await emitAssignedBells(ctx, input.assigneeId, [{ id, title: after.title, key: after.key }]);
        }
        await emitWatcherActivity(ctx, [
            {
                workItemId: id,
                kind: 'assigned',
                discriminator: input.assigneeId ?? 'unassigned',
                detail: input.assigneeId ? 'assignee changed' : 'assignee cleared',
            },
        ]);
        await emitReviewNotices(ctx, outcome.reviewNotices);
        // Roadmap 3.3b (decision 233): out of the old assignee's calendar, into the new one's.
        await enqueueCalendarSync(ctx, { userIds: [outcome.item.assigneeId, input.assigneeId] });
    }
    return after;
}

// ─── Waiting on ───────────────────────────────────────────────────────────

/**
 * Name the active member an open item waits on, or nobody (2.4b, ADR 0002
 * §14; owner decisions 103 to 105). A single-field change: `If-Match` is
 * optional and the version increases. It never makes the person accountable
 * (ADR 0003 §1). Audit inside; after the commit, one bell to the person
 * named (unless they named themselves), the due reminder when today is on a
 * window (decision 137), and the watcher fan-out.
 */
export async function setWorkItemWaitingOn(ctx: RequestContext, id: string, input: { userId: string | null }, expectedVersion?: number) {
    assertCanEditWorkItems(ctx);
    const outcome = await runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        await loadWritableItem(db, ctx, v, id);
        // Under the item's lock, as a review round's opening is (decision 153).
        await ReviewRepository.lockItem(db, ctx, id);
        const item = await loadWritableItem(db, ctx, v, id);
        if (item.waitingOnUserId === input.userId) return { changed: false };
        if (await ReviewRepository.hasOpenRound(db, ctx, id)) {
            throw new ConflictError(
                "A review round is open: the item waits on its open step's reviewers. Add a reviewer, skip the step or withdraw the round instead.",
                { reason: 'REVIEW_ROUND_OPEN' },
            );
        }
        await assertFieldWrite(db, ctx, item, { waitingOnUserId: input.userId });
        if (input.userId) {
            if (isClosedCategory(item.stateCategory)) throw refuseWaitingOnClosed();
            await assertActiveMember(db, ctx, input.userId, 'The person it waits on');
        }
        const count = await WorkItemRepository.updateVersioned(db, ctx, v, id, expectedVersion, { waitingOnUserId: input.userId });
        if (count === 0) await throwWriteConflict(db, ctx, v, id);
        await logEvent(db, ctx, {
            action: 'WORK_ITEM_WAITING_ON_CHANGED',
            entityType: 'WorkItem',
            entityId: id,
            details: `Changed who ${keyOf(item)} waits on`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: ['waitingOnUserId'] },
            metadata: { fromUserId: item.waitingOnUserId, toUserId: input.userId },
        });
        await emitWorkItemEvent(ctx, 'WORK_ITEM_WAITING_ON_CHANGED', item, item.version + 1, { fromUserId: item.waitingOnUserId, toUserId: input.userId }, db);
        return { changed: true };
    });

    const after = await getWorkItem(ctx, id);
    if (outcome.changed) {
        await emitWaitingOnBell(ctx, input.userId, { id, title: after.title, key: after.key });
        // The newly named person hears today's due window too (decision 137).
        if (input.userId) await emitDueBell(ctx, { ...after, dueDate: parseDateOnly(after.dueDate) });
        await emitWatcherActivity(ctx, [
            {
                workItemId: id,
                kind: 'updated',
                discriminator: `waiting:${input.userId ?? 'none'}:v${after.version}`,
                detail: input.userId ? 'waiting on changed' : 'waiting on cleared',
            },
        ]);
    }
    return after;
}

// ─── Delete / restore ─────────────────────────────────────────────────────

/**
 * Soft-delete items with their live sub-items, all under ONE new
 * `deletionId`, so a restore brings back exactly what was deleted together
 * (ADR 0002 §8). Never a hard delete: rows, numbers, relations and comments
 * stay until the purge.
 */
async function softDeleteSubtrees(db: PrismaTx, ctx: RequestContext, rootIds: readonly string[]) {
    const subtree = await WorkItemRepository.liveSubtree(db, ctx, rootIds);
    // Every row of the subtrees, locked in id order before anything is
    // written (decision 173); a row deleted meanwhile is skipped by the write.
    const locked = await WorkItemRepository.lockForWrite(db, ctx, subtree.map((r) => r.id));
    // A delete withdraws an open review round (ADR 0009 §14); a restore does not reopen it.
    await endOpenRoundsOnClose(db, ctx, [...locked], 'ITEM_DELETED');
    const deletionId = randomUUID();
    const count = await WorkItemRepository.softDelete(db, ctx, locked, deletionId, new Date());
    return { deletionId, count };
}

export async function deleteWorkItem(ctx: RequestContext, id: string) {
    assertCanDeleteWorkItems(ctx);
    const out = await runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const item = await loadWritableItem(db, ctx, v, id);
        const { deletionId, count } = await softDeleteSubtrees(db, ctx, [id]);
        await logEvent(db, ctx, {
            action: 'WORK_ITEM_DELETED',
            entityType: 'WorkItem',
            entityId: id,
            details: `Deleted work item ${keyOf(item)}: ${item.title}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'deleted' },
            metadata: { key: keyOf(item), typeId: item.typeId, deletionId, subtreeCount: count },
        });
        await emitWorkItemEvent(ctx, 'WORK_ITEM_DELETED', item, item.version, { deletionId }, db, `${item.id}:deleted:${deletionId}`);
        return { deleted: true, deletionId, count };
    });
    await enqueueCalendarSyncForItems(ctx, [id]);
    return out;
}

export async function bulkDeleteWorkItems(ctx: RequestContext, workItemIds: readonly string[]) {
    assertCanDeleteWorkItems(ctx);
    const ids = uniqueIds(workItemIds);
    const out = await runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        // The requested items AND their sub-items, locked in id order in one
        // statement, then read (decision 173): a sub-item can have a lower id
        // than its parent, so locking the roots first and the rest later would
        // break the order. `softDeleteSubtrees` re-takes them (already held).
        const subtree = await WorkItemRepository.liveSubtree(db, ctx, ids);
        await WorkItemRepository.lockForWrite(db, ctx, [...ids, ...subtree.map((r) => r.id)]);
        const items = await WorkItemRepository.listByIds(db, ctx, v, ids);
        for (const item of items) assertProjectWritable(item.project);
        const { deletionId, count } = await softDeleteSubtrees(db, ctx, items.map((i) => i.id));
        for (const item of items) {
            await logEvent(db, ctx, {
                action: 'WORK_ITEM_DELETED',
                entityType: 'WorkItem',
                entityId: item.id,
                details: `Deleted work item ${keyOf(item)}: ${item.title}`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'deleted' },
                metadata: { key: keyOf(item), typeId: item.typeId, deletionId, bulk: true },
            });
            await emitWorkItemEvent(ctx, 'WORK_ITEM_DELETED', item, item.version, { deletionId }, db, `${item.id}:deleted:${deletionId}`);
        }
        return { ...bulkResults(ids, new Set(items.map((i) => i.id))), deletionId, deletedRows: count };
    });
    await enqueueCalendarSyncForItems(ctx, ids);
    return out;
}

/**
 * An import's undo (5.5a, decision 733): exactly these items soft-deleted
 * under the import's one deletion group, each row locked in id order first
 * (decision 173), an open review round withdrawn as any delete withdraws it
 * (ADR 0009 §14). Their sub-items are the undo's to decide, not deleted here.
 */
export async function softDeleteImportedItemsInTx(db: PrismaTx, ctx: RequestContext, ids: readonly string[], deletionId: string): Promise<number> {
    const locked = await WorkItemRepository.lockForWrite(db, ctx, ids);
    if (locked.length === 0) return 0;
    await endOpenRoundsOnClose(db, ctx, [...locked], 'ITEM_DELETED');
    return WorkItemRepository.softDelete(db, ctx, locked, deletionId, new Date());
}

/**
 * A later import of the source restores what an undo deleted, instead of
 * creating it again (5.5a, decision 733): these rows of the undo's group,
 * under the project's sequence row (the order across kinds), each placed
 * again where it was (issue #110's rekey). The caller waits in the project's
 * queue.
 */
export async function restoreImportedItemsInTx(
    db: PrismaTx,
    ctx: RequestContext,
    projectId: string,
    deletionId: string,
    rows: ReadonlyArray<{ id: string; sortKey: string }>,
): Promise<number> {
    if (rows.length === 0) return 0;
    await ProjectRepository.lockSequences(db, ctx, [projectId]);
    const locked = await WorkItemRepository.lockForWrite(db, ctx, rows.map((r) => r.id));
    await rekeyRestoredRows(db, ctx, projectId, rows.filter((r) => locked.includes(r.id)), locked);
    return WorkItemRepository.restoreDeletion(db, ctx, deletionId, locked);
}

/**
 * New keys for the restored rows a live row now shares a key with (issue
 * #110), each placed where it was: between the live rows around its old
 * `(sortKey, id)` (`planRestoredSortKeys`). The caller holds the project's
 * sequence row, which every placement takes, and the group's rows. A
 * `sortKey` write does not bump the version. Returns how many changed.
 */
async function rekeyRestoredRows(
    db: PrismaTx,
    ctx: RequestContext,
    projectId: string,
    rows: readonly RestoredSortKeyRow[],
    locked: LockedWorkItemIds,
): Promise<number> {
    const live = await WorkItemRepository.liveSortKeysAmong(db, ctx, projectId, rows.map((r) => r.sortKey));
    const colliding = collidingRestoredRows(rows, live);
    if (colliding.size === 0) return 0;
    const neighbours = new Map<string, LiveSortKeyNeighbours>();
    for (const row of rows.filter((r) => colliding.has(r.id))) {
        const anchor = { sortKey: row.sortKey, id: row.id };
        // guardrail-allow: n+1 — two reads per colliding row (a key a placement minted again while it was deleted; one in practice).
        const prev = await WorkItemRepository.prevSortKeyBefore(db, ctx, projectId, anchor);
        // guardrail-allow: n+1 — as above.
        let next = await WorkItemRepository.nextSortKeyAfter(db, ctx, projectId, anchor);
        // Live rows that share a key (written before this fix) leave no room
        // between them: the row goes after the last of them.
        for (let step = 0; prev && next && next.sortKey === prev.sortKey && step < 100; step++) {
            // guardrail-allow: n+1 — steps past live rows sharing one key, at most 100.
            next = await WorkItemRepository.nextSortKeyAfter(db, ctx, projectId, next);
        }
        neighbours.set(row.id, { prev: prev?.sortKey ?? null, next: next?.sortKey ?? null });
    }
    const planned = planRestoredSortKeys(rows, colliding, neighbours);
    for (const [id, sortKey] of planned) {
        // guardrail-allow: n+1 — one row per colliding restored row, each locked by the caller.
        await WorkItemRepository.rewriteSortKey(db, ctx, locked, id, sortKey);
    }
    return planned.size;
}

/** The project of a deleted item the caller may restore, read before the restore queues; `null` lets the restore's own transaction answer. */
async function projectOfDeletedItem(ctx: RequestContext, id: string): Promise<string | null> {
    return runInTenantContext(ctx, async (db) => (await WorkItemRepository.findDeletedForRestore(db, ctx, await visibleProjects(ctx, db), id))?.projectId ?? null);
}

/**
 * Restore every row deleted together with this item. Refused while the
 * project is deleted (restore the project), while it is archived, and while
 * a parent of the group is deleted under another deletion (restore the
 * parent first). Numbers never collide: they are never reused. A restored
 * row comes back in its place in the order: the rebalance keeps deleted rows
 * in order with the rest, and a row whose kept key a placement minted again
 * while it was deleted gets a new one between its old neighbours, under the
 * project's sequence row, so the restore waits its turn in the project's
 * queue (decision 174) and takes the sequence row before the item rows
 * (issue #110).
 */
export async function restoreWorkItem(ctx: RequestContext, id: string) {
    assertCanDeleteWorkItems(ctx);
    const projectId = await projectOfDeletedItem(ctx, id);
    const restore = () => runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const item = await WorkItemRepository.findDeletedForRestore(db, ctx, v, id);
        if (!item || !item.deletionId) throw notFound('Deleted work item not found');
        if (item.project.deletedAt) {
            throw new ConflictError('The project is deleted; restore the project first.', { reason: 'PROJECT_DELETED' });
        }
        assertProjectWritable(item.project);
        // The project's sequence row first (the order across kinds), then the
        // whole deletion group in id order before it is checked and restored
        // (decision 173), then read again under the lock.
        await ProjectRepository.lockSequences(db, ctx, [item.projectId]);
        const locked = await WorkItemRepository.lockForWrite(db, ctx, (await WorkItemRepository.idsOfDeletion(db, ctx, item.deletionId)).map((r) => r.id));
        const group = await WorkItemRepository.idsOfDeletion(db, ctx, item.deletionId);
        const inGroup = new Set(group.map((r) => r.id));
        const outsideParents = [...new Set(group.map((r) => r.parentId).filter((p): p is string => !!p && !inGroup.has(p)))];
        const blocked = await WorkItemRepository.deletedOutside(db, ctx, outsideParents, item.deletionId);
        if (blocked.length > 0) {
            throw new ConflictError('A parent of this work item is deleted; restore the parent first.', { reason: 'PARENT_DELETED' });
        }
        // A deletion is one subtree, and a subtree lies in one project.
        const placed = group.filter((r) => r.projectId === item.projectId);
        const rekeyed = await rekeyRestoredRows(db, ctx, item.projectId, placed, lockedSubset(locked, placed.map((r) => r.id)));
        const count = await WorkItemRepository.restoreDeletion(db, ctx, item.deletionId, lockedSubset(locked, [...inGroup]));
        await logEvent(db, ctx, {
            action: 'WORK_ITEM_RESTORED',
            entityType: 'WorkItem',
            entityId: id,
            details: `Restored work item ${keyOf(item)}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'restored' },
            metadata: { deletionId: item.deletionId, restoredCount: count, sortKeysReplaced: rekeyed },
        });
        await emitWorkItemEvent(ctx, 'WORK_ITEM_RESTORED', item, item.version, { deletionId: item.deletionId }, db, `${item.id}:restored:${item.deletionId}`);
        return { restored: true, count };
    });
    const out = await (projectId ? inProjectSequenceQueue(ctx.tenantId, projectId, restore) : restore());
    await enqueueCalendarSyncForItems(ctx, [id]);
    return out;
}

// ─── Bulk verbs ───────────────────────────────────────────────────────────

/** Assign many items to one member (or clear them): one mail for everything newly handed over. */
export async function bulkAssignWorkItems(ctx: RequestContext, input: { workItemIds: readonly string[]; assigneeId: string | null }) {
    assertCanAssignWorkItems(ctx);
    const ids = uniqueIds(input.workItemIds);
    const outcome = await runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        // Locked in id order, then read: the plan and the audit "from" are
        // the rows as they are now (decision 173).
        const locked = await WorkItemRepository.lockForWrite(db, ctx, ids);
        const items = await WorkItemRepository.listByIds(db, ctx, v, locked);
        for (const item of items) assertProjectWritable(item.project);
        if (input.assigneeId) await assertActiveMember(db, ctx, input.assigneeId);
        const changed = items.filter((i) => i.assigneeId !== input.assigneeId);
        await assertBulkFieldWrite(db, ctx, changed, { assigneeId: input.assigneeId });
        await WorkItemRepository.bulkUpdate(db, ctx, v, lockedSubset(locked, changed.map((i) => i.id)), { assigneeId: input.assigneeId });
        for (const item of changed) {
            await logEvent(db, ctx, {
                action: 'WORK_ITEM_ASSIGNED',
                entityType: 'WorkItem',
                entityId: item.id,
                details: `Assigned work item ${keyOf(item)}`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: ['assigneeId'] },
                metadata: { fromAssigneeId: item.assigneeId, toAssigneeId: input.assigneeId, bulk: true },
            });
            await emitWorkItemEvent(ctx, 'WORK_ITEM_ASSIGNED', item, item.version + 1, { fromAssigneeId: item.assigneeId, toAssigneeId: input.assigneeId }, db);
        }
        // A person never reviews their own work (decision 158): their pending rows go.
        const reviewNotices = await withdrawNewAssigneeRows(db, ctx, v, changed, input.assigneeId);
        const newly = changed.map((i) => ({ id: i.id, title: i.title, key: keyOf(i), typeName: i.type.name }));
        if (input.assigneeId) await enqueueAssignedEmail(db, ctx, input.assigneeId, newly);
        return { items, newly, reviewNotices };
    });

    if (input.assigneeId && outcome.newly.length > 0) {
        await emitAssignedBells(ctx, input.assigneeId, outcome.newly);
    }
    await emitWatcherActivity(
        ctx,
        outcome.newly.map((i) => ({
            workItemId: i.id,
            kind: 'assigned' as const,
            discriminator: input.assigneeId ?? 'unassigned',
            detail: input.assigneeId ? 'assignee changed' : 'assignee cleared',
        })),
    );
    await emitReviewNotices(ctx, outcome.reviewNotices);
    await enqueueCalendarSync(ctx, { userIds: [input.assigneeId, ...outcome.items.map((i) => i.assigneeId)] });
    return bulkResults(ids, new Set(outcome.items.map((i) => i.id)));
}

/**
 * Set the state of many items: a `stateId` (every item must be of that
 * state's team) or a `stateCategory`, mapped per team to that team's default
 * state of the category. All or nothing: one refusal names its item and
 * refuses the action. No-ops are skipped.
 */
export async function bulkSetWorkItemState(
    ctx: RequestContext,
    input: { workItemIds: readonly string[]; stateId?: string; stateCategory?: WorkflowStateCategory },
) {
    assertCanEditWorkItems(ctx);
    if (!input.stateId === !input.stateCategory) throw badRequest('Give either stateId or stateCategory.');
    const ids = uniqueIds(input.workItemIds);
    const changes = await runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        // Locked in id order, then read (decision 173): each audit entry's
        // "from" state is the state the item leaves.
        const locked = await WorkItemRepository.lockForWrite(db, ctx, ids);
        const items = await WorkItemRepository.listByIds(db, ctx, v, locked);
        for (const item of items) assertProjectWritable(item.project);
        const teamIds = [...new Set(items.map((i) => i.teamId))];
        const states = await TeamRepository.liveStatesOfTeams(db, ctx, teamIds);
        const byId = new Map(states.map((s) => [s.id, s]));
        let fixedTarget: (typeof states)[number] | undefined;
        if (input.stateId) {
            fixedTarget = byId.get(input.stateId) ?? (await TeamRepository.getState(db, ctx, input.stateId)) ?? undefined;
            if (!fixedTarget) throw notFound('Workflow state not found');
        }
        const planned: Array<{ item: (typeof items)[number]; from: (typeof states)[number]; to: (typeof states)[number] }> = [];
        for (const item of items) {
            // guardrail-allow: n+1 — only an item in an ARCHIVED state misses the batch read of live states.
            const from = byId.get(item.stateId) ?? (await TeamRepository.getState(db, ctx, item.stateId));
            let to = fixedTarget;
            if (!to) {
                const ofCategory = states.filter((s) => s.teamId === item.teamId && s.category === input.stateCategory);
                to = ofCategory.find((s) => s.isDefault) ?? ofCategory[0];
                if (!to) throw badRequest(`${bulkStateRefusalPrefix(item)}its team has no live ${input.stateCategory} state.`);
            }
            const err = checkWorkflowStateTransition(toStateRef(from!), toStateRef(to));
            if (err?.kind === 'no_op') continue;
            if (err) throw badRequest(bulkStateRefusalPrefix(item) + formatStateTransitionError(err), { reason: err.kind, workItemId: item.id });
            planned.push({ item, from: from!, to });
        }
        // The type may require its review to finish before Done (2.8c, decision 149): all or nothing.
        await assertReviewAllowsDone(db, ctx, planned.map((p) => ({ item: p.item, fromCategory: p.from.category, toCategory: p.to.category })));
        const now = new Date();
        for (const p of planned) {
            const effects = stateTransitionEffects(p.from.category, p.to.category, p.item, now);
            await WorkItemRepository.bulkUpdate(db, ctx, v, lockedSubset(locked, [p.item.id]), { stateId: p.to.id, stateCategory: p.to.category, ...effects });
            await applyStateAudit(db, ctx, p.item, p.from, p.to);
        }
        // A close withdraws an open review round (decision 149).
        await endOpenRoundsOnClose(db, ctx, planned.filter((p) => isClosedCategory(p.to.category)).map((p) => p.item.id), 'ITEM_CLOSED', now);
        return { items, planned };
    });

    await afterStateCommit(ctx, changes.planned);
    return bulkResults(ids, new Set(changes.items.map((i) => i.id)));
}

export async function bulkSetWorkItemDueDate(ctx: RequestContext, input: { workItemIds: readonly string[]; dueDate: string | null }) {
    assertCanEditWorkItems(ctx);
    const ids = uniqueIds(input.workItemIds);
    const dueDate = parseDateOnly(input.dueDate);
    const outcome = await runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const locked = await WorkItemRepository.lockForWrite(db, ctx, ids);
        const items = await WorkItemRepository.listByIds(db, ctx, v, locked);
        for (const item of items) assertProjectWritable(item.project);
        await assertBulkFieldWrite(db, ctx, items, { dueDate: input.dueDate });
        const reversed = dueDate ? items.filter((i) => i.startDate && i.startDate.getTime() > dueDate.getTime()) : [];
        if (reversed.length > 0) assertStartNotAfterDue(reversed[0]!.startDate, dueDate, reversed.map((i) => i.id));
        await WorkItemRepository.bulkUpdate(db, ctx, v, lockedSubset(locked, items.map((i) => i.id)), { dueDate });
        for (const item of items) {
            await logEvent(db, ctx, {
                action: 'WORK_ITEM_UPDATED',
                entityType: 'WorkItem',
                entityId: item.id,
                details: `Changed the due date of ${keyOf(item)}`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: ['dueDate'] },
                metadata: { changedFields: ['dueDate'], bulk: true },
            });
        }
        return items;
    });
    await emitWatcherActivity(
        ctx,
        outcome.map((i) => ({
            workItemId: i.id,
            kind: 'updated' as const,
            discriminator: `due:${input.dueDate ?? 'none'}`,
            detail: input.dueDate ? `due date ${input.dueDate}` : 'due date cleared',
        })),
    );
    for (const i of outcome) {
        await emitDueBell(ctx, {
            id: i.id,
            title: i.title,
            key: keyOf(i),
            dueDate,
            assigneeId: i.assigneeId,
            waitingOnUserId: i.waitingOnUserId,
            stateCategory: i.stateCategory,
        });
    }
    await enqueueCalendarSyncForItems(ctx, outcome.map((i) => i.id));
    return bulkResults(ids, new Set(outcome.map((i) => i.id)));
}

// ─── A change of dates from the timeline (3.1c) ───────────────────────────

/** One item's dates in {@link rescheduleWorkItems}: the version the caller read, and both dates as they are to be stored. */
export interface RescheduleDates {
    id: string;
    version: number;
    startDate: string | null;
    dueDate: string | null;
}

/** The dragged item and the items it pushes later (decision 194). */
export interface RescheduleInput {
    dragged: RescheduleDates;
    pushed: readonly RescheduleDates[];
}

/**
 * "Also move the N items it pushes later" (roadmap 3.1c; ADR 0010 §6; owner
 * decision 194): the dragged item's new dates and those of the items
 * downstream of it, all or nothing, in one transaction:
 *
 *   1. the workspace's graph lock FIRST (the relations the downstream check
 *      reads cannot change under it), then every item's row in id order
 *      (decision 173), then the rows read;
 *   2. each item's version equals the one sent, or 409 `VERSION_CONFLICT`
 *      naming the stale items, nothing written;
 *   3. each pushed item is reached from the dragged one through BLOCKS
 *      relations between live items (400 `NOT_DOWNSTREAM`: this is not a
 *      general bulk-date tool), and its dates only move later: a date it has
 *      moves to the same day or later, at least one strictly, and no date is
 *      added or cleared (400 `PUSH_NOT_LATER`);
 *   4. every item open (409 `ITEM_CLOSED`), in a writable project (409
 *      `PROJECT_ARCHIVED`), its field set showing the dates written (400
 *      `FIELD_HIDDEN`; the dragged item's required dates not cleared, 400
 *      `FIELD_SET_UNMET`) and its start not after its due date (400
 *      `START_AFTER_DUE`);
 *   5. one versioned write per item (each version increases once; `sortKey`
 *      untouched), one `WORK_ITEM_UPDATED` per item naming both dates with
 *      their old and new values, the change's `rescheduleId` and, on a pushed
 *      item, `pushedBy`; one `WORK_ITEMS_RESCHEDULED` on the dragged item.
 *
 * After the commit: each item's due bell for today's window and one watcher
 * entry per item, as the bulk due-date change does. A person's act only:
 * agents propose schedule changes (ADR 0003, roadmap 7.5), never this.
 */
export async function rescheduleWorkItems(ctx: RequestContext, input: RescheduleInput) {
    assertCanEditWorkItems(ctx);
    const changes = [input.dragged, ...input.pushed];
    const ids = changes.map((c) => c.id);
    if (new Set(ids).size !== ids.length) throw badRequest('Each work item may appear once.');
    const rescheduleId = randomUUID();
    // The workspace's graph turn before the transaction (decision 254).
    const outcome = await inWorkItemGraphQueue(ctx.tenantId, () => runInTenantContext(ctx, async (db) => {
        // FIRST: the graph lock, then the rows in id order (decision 173).
        await lockWorkItemGraph(db, ctx.tenantId);
        const v = await visibleProjects(ctx, db);
        const locked = await WorkItemRepository.lockForWrite(db, ctx, ids);
        const items = await WorkItemRepository.listByIds(db, ctx, v, locked);
        const byId = new Map(items.map((i) => [i.id, i]));
        if (changes.some((c) => !byId.has(c.id))) throw notFound('Work item not found');

        const stale = changes.filter((c) => byId.get(c.id)!.version !== c.version);
        if (stale.length > 0) {
            throw new ConflictError('Some of these work items changed since you read them; nothing was moved.', {
                reason: 'VERSION_CONFLICT',
                workItemIds: stale.map((c) => c.id),
                versions: Object.fromEntries(stale.map((c) => [c.id, byId.get(c.id)!.version])),
            });
        }

        const reached = await WorkItemRelationRepository.liveBlocksReach(db, ctx, input.dragged.id, input.pushed.map((p) => p.id));
        const notDownstream = input.pushed.filter((p) => !reached.has(p.id));
        if (notDownstream.length > 0) {
            throw badRequest(`${keyOf(byId.get(notDownstream[0]!.id)!)} is not downstream of ${keyOf(byId.get(input.dragged.id)!)}.`, {
                reason: 'NOT_DOWNSTREAM',
                workItemIds: notDownstream.map((p) => p.id),
            });
        }
        const notLater = input.pushed.filter((p) => !movesLaterOnly(byId.get(p.id)!, p));
        if (notLater.length > 0) {
            throw badRequest(`${keyOf(byId.get(notLater[0]!.id)!)} may only move later, keeping the dates it has.`, {
                reason: 'PUSH_NOT_LATER',
                workItemIds: notLater.map((p) => p.id),
            });
        }

        const closed = changes.filter((c) => isClosedCategory(byId.get(c.id)!.stateCategory));
        if (closed.length > 0) {
            throw new ConflictError(`${keyOf(byId.get(closed[0]!.id)!)} is closed; its dates are history.`, {
                reason: 'ITEM_CLOSED',
                workItemIds: closed.map((c) => c.id),
            });
        }
        for (const c of changes) assertProjectWritable(byId.get(c.id)!.project);

        // The field set of each item's type (2.4b-b): the dates it writes.
        const byProject = new Map<string, RescheduleDates[]>();
        for (const c of changes) {
            const projectId = byId.get(c.id)!.projectId;
            byProject.set(projectId, [...(byProject.get(projectId) ?? []), c]);
        }
        for (const [projectId, group] of byProject) {
            // guardrail-allow: n+1 — one field-set read per project of the change (at most BULK_MAX items).
            const sets = await loadFieldSets(db, ctx, group.map((c) => byId.get(c.id)!.typeId), projectId);
            for (const c of group) {
                const item = byId.get(c.id)!;
                const named: FieldValues = {};
                if (c.startDate !== dateOnly(item.startDate)) named.startDate = parseDateOnly(c.startDate);
                if (c.dueDate !== dateOnly(item.dueDate)) named.dueDate = parseDateOnly(c.dueDate);
                checkWrite(sets.get(item.typeId)!, named, { open: true, subject: keyOf(item) });
            }
        }
        for (const c of changes) assertStartNotAfterDue(c.startDate, c.dueDate, [c.id]);

        const count = await WorkItemRepository.setDatesOfLocked(
            db,
            ctx,
            v,
            lockedSubset(locked, ids),
            changes.map((c) => ({ id: c.id, version: c.version, startDate: parseDateOnly(c.startDate), dueDate: parseDateOnly(c.dueDate) })),
        );
        if (count !== changes.length) await throwWriteConflict(db, ctx, v, changes.find((c) => byId.has(c.id))!.id);

        for (const c of changes) {
            const item = byId.get(c.id)!;
            const from = { startDate: dateOnly(item.startDate), dueDate: dateOnly(item.dueDate) };
            const changedFields = (['startDate', 'dueDate'] as const).filter((f) => from[f] !== c[f]);
            const pushed = c.id !== input.dragged.id;
            await logEvent(db, ctx, {
                action: 'WORK_ITEM_UPDATED',
                entityType: 'WorkItem',
                entityId: c.id,
                details: pushed
                    ? `Moved the dates of ${keyOf(item)}, pushed later by ${keyOf(byId.get(input.dragged.id)!)}`
                    : `Changed the dates of ${keyOf(item)}`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: [...changedFields] },
                metadata: {
                    changedFields: [...changedFields],
                    startDate: { from: from.startDate, to: c.startDate },
                    dueDate: { from: from.dueDate, to: c.dueDate },
                    rescheduleId,
                    ...(pushed ? { pushedBy: input.dragged.id } : {}),
                },
            });
        }
        await logEvent(db, ctx, {
            action: 'WORK_ITEMS_RESCHEDULED',
            entityType: 'WorkItem',
            entityId: input.dragged.id,
            details: `Changed the dates of ${keyOf(byId.get(input.dragged.id)!)} and moved ${input.pushed.length} items it pushes later`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: ['startDate', 'dueDate'] },
            metadata: { rescheduleId, pushedIds: input.pushed.map((p) => p.id), pushedCount: input.pushed.length },
        });
        return changes.map((c) => ({ change: c, item: byId.get(c.id)! }));
    }));

    await emitWatcherActivity(
        ctx,
        outcome.map(({ change }) => ({
            workItemId: change.id,
            kind: 'updated' as const,
            discriminator: rescheduleId,
            detail: [change.startDate ? `start date ${change.startDate}` : null, change.dueDate ? `due date ${change.dueDate}` : null].filter(Boolean).join(', ') || 'dates cleared',
        })),
    );
    for (const { change, item } of outcome) {
        await emitDueBell(ctx, {
            id: item.id,
            title: item.title,
            key: keyOf(item),
            dueDate: parseDateOnly(change.dueDate),
            assigneeId: item.assigneeId,
            waitingOnUserId: item.waitingOnUserId,
            stateCategory: item.stateCategory,
        });
    }
    await enqueueCalendarSyncForItems(ctx, outcome.map(({ change }) => change.id));
    return { rescheduleId, items: outcome.map(({ change }) => ({ id: change.id, version: change.version + 1, startDate: change.startDate, dueDate: change.dueDate })) };
}

/**
 * A pushed item only moves later (decision 194): each date it has moves to
 * the same day or later, at least one of them strictly, and it gains or loses
 * no date (dates are moved, never cleared, so no required date can empty).
 */
function movesLaterOnly(item: { startDate: Date | null; dueDate: Date | null }, to: RescheduleDates): boolean {
    const was = { startDate: dateOnly(item.startDate), dueDate: dateOnly(item.dueDate) };
    let later = false;
    for (const f of ['startDate', 'dueDate'] as const) {
        const a = was[f];
        const b = to[f];
        if ((a === null) !== (b === null)) return false;
        if (a !== null && b !== null) {
            if (b < a) return false;
            if (b > a) later = true;
        }
    }
    return later;
}

// ─── Metrics, activity, sub-items ─────────────────────────────────────────

/**
 * Counts by category, overdue (a due date before today in the reminder zone
 * on an open item) and unassigned open items, over visible projects only:
 * deleted projects never, archived ones only when asked.
 */
export async function getWorkItemMetrics(ctx: RequestContext, filters: WorkItemFilters = {}) {
    assertCanReadWorkItems(ctx);
    return runInTenantContext(ctx, async (db) =>
        WorkItemRepository.metrics(db, ctx, await visibleProjects(ctx, db), filters, todayInTz(todayClock(notificationsTz()), notificationsTz())),
    );
}

export interface ActivityEntry {
    kind: 'change' | 'comment';
    id: string;
    createdAt: Date;
    actorUserId: string | null;
    action?: string;
    detailsJson?: unknown;
    /** A comment's item-text document (4.1g); its mentions are not read here, so a mention shows as a name, never a chip. */
    comment?: { id: string; body: ItemTextDocument | null; editedAt: Date | null };
    /** An automation's write (5.1b): "Automation: <rule name>", linked to the rule only for a reader of rules. */
    automation?: { ruleId: string; name: string | null; linkable: boolean };
}

/** The rule an automation's change entry names (`withAutomationStamp`), or null. */
function automationRuleOf(detailsJson: unknown): string | null {
    if (!detailsJson || typeof detailsJson !== 'object') return null;
    const d = detailsJson as Record<string, unknown>;
    return d.via === 'automation' && typeof d.ruleId === 'string' ? d.ruleId : null;
}

/**
 * An item's Activity: its audit entries (`WORK_ITEM_*`) and its live
 * comments, merged newest first, one keyset page over `(createdAt, id)`.
 * The item is checked first, so an unknown, deleted or invisible id is a 404
 * rather than an empty list.
 */
export async function getWorkItemActivity(ctx: RequestContext, id: string, query: { limit?: number; cursor?: string } = {}) {
    assertCanReadWorkItems(ctx);
    const limit = clampLimit(query.limit);
    const cursor = cursorOf(query.cursor, ACTIVITY_ORDER);
    return runInTenantContext(ctx, async (db) => {
        await loadVisibleItem(db, ctx, await visibleProjects(ctx, db), id);
        const [changes, comments] = await Promise.all([
            ActivityRepository.listForWorkItem(db, ctx, id, { limit, cursor }),
            CommentRepository.list(db, ctx, id, { limit, cursor }),
        ]);
        const merged: ActivityEntry[] = [
            ...changes.map((c) => ({
                kind: 'change' as const,
                id: c.id,
                createdAt: c.createdAt,
                actorUserId: c.userId,
                action: c.action,
                detailsJson: c.detailsJson,
            })),
            ...comments.map((c) => ({
                kind: 'comment' as const,
                id: c.id,
                createdAt: c.createdAt,
                actorUserId: c.authorUserId,
                comment: { id: c.id, body: itemTextFromStored(c.body, c.bodyJson), editedAt: c.editedAt },
            })),
        ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
        const page = computeKeysetPage(merged, limit, ACTIVITY_ORDER);
        // 5.1b: name the rule behind each automation's write; two reads, only when the page holds one.
        const ruleOf = new Map<string, string>();
        for (const e of page.items) {
            const r = e.kind === 'change' ? automationRuleOf(e.detailsJson) : null;
            if (r) ruleOf.set(e.id, r);
        }
        const automatedComments = page.items.filter((e) => e.kind === 'comment' && isTenantSystemUserId(e.actorUserId)).map((e) => e.id);
        if (automatedComments.length > 0) {
            for (const row of await ActivityRepository.commentAdditions(db, ctx, automatedComments)) {
                const r = automationRuleOf(row.detailsJson);
                if (r && row.entityId) ruleOf.set(row.entityId, r);
            }
        }
        if (ruleOf.size === 0) return page;
        const names = new Map((await AutomationRuleRepository.namesByIds(db, ctx.tenantId, [...new Set(ruleOf.values())])).map((r) => [r.id, r.name]));
        const linkable = mayReadAutomations(ctx);
        return {
            ...page,
            items: page.items.map((e) => {
                const ruleId = ruleOf.get(e.id);
                return ruleId ? { ...e, automation: { ruleId, name: names.get(ruleId) ?? null, linkable } } : e;
            }),
        };
    });
}

/** A page of an item's live sub-items in manual order; `progress` adds done/total per sub-item. */
export async function listSubItems(ctx: RequestContext, parentId: string, query: { limit?: number; cursor?: string; progress?: boolean } = {}) {
    assertCanReadWorkItems(ctx);
    const limit = clampLimit(query.limit);
    const cursor = cursorOf(query.cursor, LIST_ORDERS.manual);
    return runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        await loadVisibleItem(db, ctx, v, parentId);
        const rows = await WorkItemRepository.listSubItems(db, ctx, v, parentId, { limit, cursor });
        const page = computeKeysetPage(rows, limit, LIST_ORDERS.manual);
        const progress = query.progress ? await WorkItemRepository.subItemProgress(db, ctx, page.items.map((i) => i.id)) : null;
        return {
            items: page.items.map((r) => ({
                ...toWorkItemDto(r),
                ...(progress ? { progress: progress.get(r.id) ?? { total: 0, done: 0 } } : {}),
            })),
            pageInfo: page.pageInfo,
        };
    });
}
