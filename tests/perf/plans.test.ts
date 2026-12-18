/**
 * Plan checks on the seeded database (Hardening H2a; docs/porting/maps/H2.md
 * part 1.2; owner decision 168: deterministic, blocking on every pull request
 * at 10k).
 *
 * Every query in PLAN_CHECKED_QUERIES runs its real repository methods with
 * realistic arguments, as the heavy member, inside `runInTenantContext`
 * (`app_user`, row-level security on), with auto_explain capturing each
 * statement's plan as it executes. Each query must:
 *   - read no guarded table (`WorkItem`, `Comment`, `SearchVector`,
 *     `WorkItemTransition`, `AuditLog`) with a sequential scan;
 *   - use the indexes it names;
 *   - stay under its shared-buffer budget.
 * Needs the seeded database (`scripts/seed-scale/`), `DIRECT_DATABASE_URL`,
 * and runs only in the `perf` project (`npm run test:perf`).
 */
import { capturePlans } from './plan-env';

import * as fs from 'node:fs';

import type { PrismaClient } from '@prisma/client';

import { SORT_KEY_REBALANCE_LENGTH } from '@/app-layer/domain/fractional-index';
import { visibleProjects, type ProjectVisibility } from '@/app-layer/policies/project-visibility';
import { ChecklistRepository } from '@/app-layer/repositories/ChecklistRepository';
import { ChecklistRecordRepository } from '@/app-layer/repositories/ChecklistRecordRepository';
import { CommentEmailRepository } from '@/app-layer/repositories/CommentEmailRepository';
import { ImportedChangeRepository, ImportedEntityRepository, ImportStagedRepository, WorkImportRepository } from '@/app-layer/repositories/ImportRepository';
import { ItemTextConversionRepository } from '@/app-layer/repositories/ItemTextConversionRepository';
import { AutomationExecutionRepository } from '@/app-layer/repositories/AutomationExecutionRepository';
import { AutomationRuleRepository } from '@/app-layer/repositories/AutomationRuleRepository';
import { DashboardRepository } from '@/app-layer/repositories/DashboardRepository';
import { FileRepository } from '@/app-layer/repositories/FileRepository';
import { PAGE_COMMENTS_MAX, PageCommentRepository } from '@/app-layer/repositories/PageCommentRepository';
import { PageContentRepository } from '@/app-layer/repositories/PageContentRepository';
import { PageItemMentionRepository } from '@/app-layer/repositories/PageItemMentionRepository';
import { PageRepository } from '@/app-layer/repositories/PageRepository';
import { PageSearchVectorRepository } from '@/app-layer/repositories/PageSearchVectorRepository';
import { ProjectRepository } from '@/app-layer/repositories/ProjectRepository';
import { ReviewRepository } from '@/app-layer/repositories/ReviewRepository';
import { SearchVectorRepository } from '@/app-layer/repositories/SearchVectorRepository';
import { TeamRepository } from '@/app-layer/repositories/TeamRepository';
import { TimeEntryRepository } from '@/app-layer/repositories/TimeEntryRepository';
import { WorkloadRepository } from '@/app-layer/repositories/WorkloadRepository';
import { WorkItemTransitionRepository, type RecordScope } from '@/app-layer/repositories/WorkItemTransitionRepository';
import { CommentRepository, listSortSpec, WorkItemRepository, type WorkItemFilters } from '@/app-layer/repositories/WorkItemRepository';
import type { RequestContext } from '@/app-layer/types';
import { CSV_ROW_REFUSALS } from '@/app-layer/usecases/import/csv-plan';
import { resolveWorkingCalendars } from '@/app-layer/usecases/working-calendar';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db-context';
import { prisma } from '@/lib/prisma';
import { sortValuesOf, type SortCursor } from '@/lib/pagination';
import type { ListSort } from '@/lib/work-items/list-sorts';
import { IMPORT_LIMITS } from '@/lib/import/counts';
import { MENTIONING_PAGES_MAX } from '@/lib/work-items/refs';

import { conditionMisses, GUARDED_TABLES, judgePlans, type CapturedPlan, type PlanVerdict } from './plan-capture';
import { bufferBudgetAt, PLAN_CHECKED_QUERIES, type PlanCheckedQuery } from './plan-checked-queries';
import { directClient, loadPerfWorld, type PerfWorld } from './perf-world';

type Runner = (w: PerfWorld, db: PrismaTx, ctx: RequestContext, v: ProjectVisibility) => Promise<unknown>;

const DAY = 86_400_000;

/** The 91 days that end with the Sunday of the week starting `monday`: Time totals' quarter (3.4d). */
function quarterTo(monday: string): { from: Date; to: Date } {
    const to = new Date(`${monday}T00:00:00Z`).getTime() + 6 * DAY;
    return { from: new Date(to - 90 * DAY), to: new Date(to) };
}
const today = () => {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
};

const page = (sort: ListSort, extra: { cursor?: SortCursor } = {}) => ({ limit: 50, sort: listSortSpec(sort), today: today(), ...extra });
const list = (filters: WorkItemFilters, sort: ListSort = 'manual'): Runner => (w, db, ctx, v) => WorkItemRepository.list(db, ctx, v, filters, page(sort));

/** The phrase every content search uses: two common Bulgarian words, stemmed. */
const CONTENT_QUERY = 'задачата проекта';
/** A word the seed's file names carry (scripts/seed-scale/attachments.ts). */
const FILE_NAME_QUERY = 'отчет';

/** An analytics read's scope (3.6a): recorded filters as given, no filter on current values. */
const recordScope = (v: ProjectVisibility, over: Partial<RecordScope> = {}): RecordScope => ({ visibility: v, projectIds: null, teamIds: null, cycle: null, milestone: null, itemIds: null, ...over });
/** The Analytics page's default window: the twelve weeks ending today (UTC days), read now. */
const analyticsWindow = () => {
    const end = new Date(today().getTime() + DAY);
    return { from: new Date(end.getTime() - 84 * DAY), to: end, asOf: new Date(Math.min(Date.now(), end.getTime())), tz: 'UTC' };
};

const RUNNERS: Record<string, Runner> = {
    'list: project, manual order': (w, db, ctx, v) => list({ projectId: w.projectId })(w, db, ctx, v),
    'list: project, by updated': (w, db, ctx, v) => list({ projectId: w.projectId }, 'updated')(w, db, ctx, v),
    'list: project, by created': (w, db, ctx, v) => list({ projectId: w.projectId }, 'created')(w, db, ctx, v),
    'list: project, by due date': (w, db, ctx, v) => list({ projectId: w.projectId }, 'due')(w, db, ctx, v),
    'list: project, by priority': (w, db, ctx, v) => list({ projectId: w.projectId }, 'priority')(w, db, ctx, v),
    'list: project, by key': (w, db, ctx, v) => list({ projectId: w.projectId }, 'key')(w, db, ctx, v),
    'list: project, second page (keyset)': async (w, db, ctx, v) => {
        const spec = listSortSpec('manual');
        const first = await WorkItemRepository.list(db, ctx, v, { projectId: w.projectId }, page('manual'));
        const last = first[49]!;
        return WorkItemRepository.list(db, ctx, v, { projectId: w.projectId }, page('manual', { cursor: { v: sortValuesOf(spec, last), id: last.id } }));
    },
    'list: workspace, manual order': (w, db, ctx, v) => list({})(w, db, ctx, v),
    'list: workspace, two filters, by due date': (w, db, ctx, v) => list({ stateCategory: 'BACKLOG,UNSTARTED,STARTED', priority: 'HIGH,URGENT' }, 'due')(w, db, ctx, v),
    'list: project, label filter': (w, db, ctx, v) => list({ projectId: w.projectId, labelId: w.labelId })(w, db, ctx, v),
    'list: project, custom-field filter': (w, db, ctx, v) =>
        list({ projectId: w.projectId, customFields: [{ field: { id: w.selectFieldId, type: 'SELECT' }, condition: { op: 'any', ids: [w.optionId], orEmpty: false } }] })(w, db, ctx, v),
    'list: project, sorted by a custom field': (w, db, ctx, v) =>
        WorkItemRepository.listByCustomField(db, ctx, v, { projectId: w.projectId }, { limit: 50, field: { id: w.selectFieldId, type: 'SELECT' }, direction: 'asc', today: today() }),
    'list: q (titles, stemmed titles, contents)': async (w, db, ctx, v) => {
        // As `listWorkItems` builds it: stemmed titles and contents first, then the list with `q`.
        const titles = await WorkItemRepository.titleFullTextIds(db, ctx, v, CONTENT_QUERY, 1000);
        const contents = (await SearchVectorRepository.matchItems(db, ctx, v, CONTENT_QUERY, 1000)).matches;
        const substring = await WorkItemRepository.titleSubstringIds(db, ctx, v, CONTENT_QUERY, 1000);
        const ids = [...new Set([...titles, ...contents.map((m) => m.workItemId)])];
        const titleSubstringMatchIds = substring.length < 1000 ? substring : undefined;
        return WorkItemRepository.list(db, ctx, v, { q: CONTENT_QUERY, fullTextMatchIds: ids, titleSubstringMatchIds }, page('manual'));
    },
    'list: the Deleted view': (w, db, ctx, v) => WorkItemRepository.listDeleted(db, ctx, v),
    'board: one column (by state)': (w, db, ctx, v) => list({ projectId: w.bigProjectId, stateId: w.stateId })(w, db, ctx, v),
    'my work: to review': (w, db, ctx, v) => list({ reviewerId: 'me' })(w, db, ctx, v),
    'my work: assigned': (w, db, ctx, v) => list({ assigneeId: w.heavyUserId, stateCategory: 'BACKLOG,UNSTARTED,STARTED' })(w, db, ctx, v),
    'my work: waiting on me': (w, db, ctx, v) => list({ waitingOnId: 'me', stateCategory: 'BACKLOG,UNSTARTED,STARTED' })(w, db, ctx, v),
    'my work: created': (w, db, ctx, v) => list({ createdById: w.heavyUserId, stateCategory: 'BACKLOG,UNSTARTED,STARTED' })(w, db, ctx, v),
    'my work: watching': (w, db, ctx, v) => list({ watching: 'me', stateCategory: 'BACKLOG,UNSTARTED,STARTED' })(w, db, ctx, v),
    'my work: due soon': (w, db, ctx, v) => list({ assigneeId: w.heavyUserId, due: 'soon' })(w, db, ctx, v),
    'detail: the item': (w, db, ctx, v) => WorkItemRepository.getById(db, ctx, v, w.itemId),
    'detail: comments': (w, db, ctx) => CommentRepository.list(db, ctx, w.itemId, { limit: 50 }),
    'detail: sub-items and their progress': async (w, db, ctx, v) => {
        const subs = await WorkItemRepository.listSubItems(db, ctx, v, w.itemId, { limit: 50 });
        return WorkItemRepository.subItemProgress(db, ctx, subs.map((s) => s.id));
    },
    'detail: the subtree and ancestors': async (w, db, ctx) => {
        await WorkItemRepository.liveSubtree(db, ctx, [w.itemId]);
        await WorkItemRepository.subtreeHeight(db, ctx, w.itemId);
        return WorkItemRepository.ancestors(db, ctx, w.leafId);
    },
    'live: the rows read (100 ids)': (w, db, ctx, v) => WorkItemRepository.rowsByIds(db, ctx, v, w.changedItemIds),
    "live: the list's ids filter (100 ids)": (w, db, ctx, v) => list({ ids: w.changedItemIds.join(',') })(w, db, ctx, v),
    'counts: list metrics (one project)': (w, db, ctx, v) => WorkItemRepository.metrics(db, ctx, v, { projectId: w.projectId }, today()),
    'counts: cycles': async (w, db, ctx, v) => {
        await WorkItemRepository.countsByCycle(db, ctx, v, [w.currentCycleId]);
        return WorkItemRepository.cycleIdsInUse(db, ctx, [w.currentCycleId]);
    },
    'counts: milestones': (w, db, ctx, v) => WorkItemRepository.countsByMilestone(db, ctx, v, [w.milestoneId]),
    // The seed holds no goals: the resolved scopes name its project and a goal id no item names.
    'list: goal filter (project path or own goal)': (w, db, ctx, v) => list({ goalId: 'g', goalScope: { projectIds: [w.projectId], goalIds: ['no-such-goal'] } })(w, db, ctx, v),
    'list: initiative filter': (w, db, ctx, v) => list({ initiativeId: 'i', initiativeProjectIds: [w.projectId] })(w, db, ctx, v),
    'detail: the ancestry (one statement)': (w, db, ctx, v) => WorkItemRepository.ancestry(db, ctx, v, w.leafId),
    // Pages (4.1a): the project's tree, a parent with subpages, the workspace's tree, the deepest page's
    // breadcrumb, a top-level page's subtree, the project's Deleted list and a title search.
    "pages: a tree's top level (a project)": async (w, db, ctx) => {
        const rows = await PageRepository.children(db, ctx, { projectId: w.projectId, parentId: null }, 201);
        return PageRepository.childCounts(db, ctx, rows.map((r) => r.id));
    },
    "pages: a page's subpages": async (w, db, ctx) => {
        const rows = await PageRepository.children(db, ctx, { projectId: w.projectId, parentId: w.pageParentId }, 201);
        return PageRepository.childCounts(db, ctx, rows.map((r) => r.id));
    },
    "pages: the workspace's tree, top level": async (w, db, ctx) => {
        const rows = await PageRepository.children(db, ctx, { projectId: null, parentId: null }, 201);
        return PageRepository.childCounts(db, ctx, rows.map((r) => r.id));
    },
    'pages: the breadcrumb (one statement)': (w, db, ctx) => PageRepository.chainUp(db, ctx, w.pageLeafId),
    'pages: a subtree (delete, move)': async (w, db, ctx) => {
        const top = (await PageRepository.chainUp(db, ctx, w.pageLeafId)).at(-1)!;
        return PageRepository.subtree(db, ctx, top.id, 2001);
    },
    "pages: a tree's Deleted list": (w, db, ctx) => PageRepository.listDeletedRoots(db, ctx, w.projectId),
    'pages: titles (trigram and full text)': async (w, db, ctx, v) => {
        const hits = await PageRepository.searchTitleIds(db, ctx, v, 'проект', { limit: 100 });
        return PageRepository.findSearchRows(db, ctx, v, hits.map((h) => h.id));
    },
    // Issue #137 (decisions 447 and 512): the seed's page references and canvases.
    'pages: "Mentioned in pages and canvases" (the most named item)': (w, db, ctx, v) => PageItemMentionRepository.pagesNaming(db, ctx, v, w.mentionedItemId, MENTIONING_PAGES_MAX),
    'refs: work items (100 ids)': (w, db, ctx, v) => WorkItemRepository.refsByIds(db, ctx, v, w.namedItemIds),
    'refs: pages (100 ids) and the digest re-check': async (w, db, ctx, v) => {
        await PageRepository.refsByIds(db, ctx, v, w.namingPageIds);
        return PageRepository.liveForDigest(db, ctx.tenantId, w.namingPageIds);
    },
    "pages: a page's comments": (w, db, ctx) => PageCommentRepository.listForPage(db, ctx, w.commentedPageId, PAGE_COMMENTS_MAX + 1),
    "job: the goal purge's unlinked items": (w, db, ctx) => WorkItemRepository.lockItemsNamingGoals(db, ctx, ['no-such-goal']),
    // The project and the big project (initiatives' projects); the seed holds no goals, so the direct path names one no item names.
    'counts: progress, the project path': (w, db, ctx, v) => WorkItemRepository.countsByProjects(db, ctx, v, [w.projectId, w.bigProjectId]),
    'counts: progress, the direct goal path': (w, db, ctx, v) => WorkItemRepository.countsByGoals(db, ctx, v, ['no-such-goal']),
    // The whole roadmap of the seeded workspace: every visible project as `getRoadmap` reads them, and the
    // direct path for a goal no item names (the seed holds no goals).
    'roadmap: the aggregate (every project, both paths)': async (w, db, ctx, v) => {
        const projects = await ProjectRepository.roadmapProjects(db, ctx, v, { initiativeIds: [], unlinked: true, liveInitiativeIds: [] }, 501);
        return WorkItemRepository.roadmapAggregate(db, ctx, v, { projectIds: projects.map((p) => p.id), goalIds: ['no-such-goal'] });
    },
    'counts: items in a state': async (w, db, ctx) => {
        await TeamRepository.countItemsInState(db, ctx, w.stateId);
        await ReviewRepository.itemsInStateRequiringReview(db, ctx, w.stateId);
        return WorkItemRepository.lockInState(db, ctx, w.stateId);
    },
    'search: titles (trigram and full text)': async (w, db, ctx, v) => {
        // As `searchWorkspace` reads them: the candidates, then their rows by id.
        const hits = await WorkItemRepository.searchTitleIds(db, ctx, v, 'проект', { limit: 20 });
        return WorkItemRepository.findSearchRows(db, ctx, v, hits.map((h) => h.id));
    },
    'search: contents and snippets': async (w, db, ctx, v) => {
        const hits = (await SearchVectorRepository.matchItems(db, ctx, v, CONTENT_QUERY, 20)).matches;
        await WorkItemRepository.findSearchRows(db, ctx, v, hits.map((h) => h.workItemId));
        return WorkItemRepository.searchSnippetSources(db, ctx, v, {
            descriptionItemIds: hits.filter((h) => h.commentId === null).slice(0, 5).map((h) => h.workItemId),
            commentIds: hits.flatMap((h) => (h.commentId ? [h.commentId] : [])).slice(0, 5),
        });
    },
    // As `searchAttachmentNames` reads them (4.4b): the names' matches, then the items' rows by id.
    'search: attachment names': async (w, db, ctx, v) => {
        const hits = (await SearchVectorRepository.matchAttachmentNames(db, ctx, v, FILE_NAME_QUERY, 20)).matches;
        return WorkItemRepository.findSearchRows(db, ctx, v, hits.map((h) => h.workItemId));
    },
    // As the detail reads them (4.4b): the item's own, then its first page of comments' attachments.
    // As `listWorkItems` reads them (owner decision 517): the page, then one grouped count of its items' own files.
    "list: the page's paperclip counts": async (w, db, ctx, v) => {
        const rows = await WorkItemRepository.list(db, ctx, v, { projectId: w.projectId }, page('manual'));
        return FileRepository.countListedByItems(db, ctx, [w.attachmentItemId, ...rows.slice(0, 50).map((r) => r.id)]);
    },
    "attachments: an item's and its comments'": async (w, db, ctx) => {
        await FileRepository.listItemAttachments(db, ctx, w.attachmentItemId);
        const comments = await db.comment.findMany({ where: { tenantId: ctx.tenantId, workItemId: w.attachmentItemId, deletedAt: null }, select: { id: true }, take: 50 });
        return FileRepository.listCommentAttachments(db, ctx, w.attachmentItemId, comments.map((c) => c.id));
    },
    // As `searchPageAttachmentNames` reads them (4.4c): the names' matches, then the pages' rows by id.
    'search: page attachment names': async (w, db, ctx, v) => {
        const hits = (await SearchVectorRepository.matchPageAttachmentNames(db, ctx, v, FILE_NAME_QUERY, 20)).matches;
        return PageRepository.findSearchRows(db, ctx, v, hits.map((h) => h.pageId));
    },
    // As a page reads its files (4.4c): its own, its first comments', the ids the store path checks and the cap's count.
    "attachments: a page's and its comments'": async (w, db, ctx) => {
        await FileRepository.listPageFiles(db, ctx, w.attachmentPageId);
        const comments = await db.comment.findMany({ where: { tenantId: ctx.tenantId, pageId: w.attachmentPageId, deletedAt: null }, select: { id: true }, take: 50 });
        await FileRepository.listPageCommentAttachments(db, ctx, w.attachmentPageId, comments.map((c) => c.id));
        await FileRepository.embeddedIdsOfPage(db, ctx, w.attachmentPageId);
        return FileRepository.countPageAttachments(db, ctx, w.attachmentPageId, 'LISTED', new Date());
    },
    // The Records tab (4.5b): a project's Started ones, every visible project's, one checklist's, and the page's counts;
    // the Checklists tab's own list rides along (decision 528; `Checklist` is not a guarded table).
    'checklist records: the list and its counts': async (w, db, ctx, v) => {
        await ChecklistRepository.list(db, ctx, { kind: 'project', projectId: w.projectId });
        const started = await ChecklistRecordRepository.list(db, ctx, v, { projectId: w.projectId, status: 'STARTED' }, 51);
        const all = await ChecklistRecordRepository.list(db, ctx, v, {}, 51);
        await ChecklistRecordRepository.list(db, ctx, v, { checklistId: w.checklistId }, 51);
        await ChecklistRecordRepository.countsFor(db, ctx, started);
        return ChecklistRecordRepository.countsFor(db, ctx, all);
    },
    // As `getChecklistRecord` reads the 300-check record: its version's sections and checks, results, sign-offs and evidence summary.
    'checklist record: its results and evidence (300 checks)': async (w, db, ctx, v) => {
        const header = await ChecklistRecordRepository.header(db, ctx, v, w.recordId);
        await ChecklistRecordRepository.versionSections(db, ctx, header!.versionId);
        await ChecklistRecordRepository.versionChecks(db, ctx, header!.versionId);
        await ChecklistRecordRepository.results(db, ctx, w.recordId);
        await ChecklistRecordRepository.signOffs(db, ctx, w.recordId, { live: true });
        return ChecklistRecordRepository.evidenceOf(db, ctx, w.recordId);
    },
    'checklist records: against an item, and "Opened from"': async (w, db, ctx, v) => {
        await ChecklistRecordRepository.list(db, ctx, v, { workItemId: w.recordItemId }, 51);
        await ChecklistRecordRepository.countForItem(db, ctx, w.recordItemId);
        return ChecklistRecordRepository.resultsNamingItem(db, ctx, w.recordItemId);
    },
    'checklist record PDF: its evidence files (300 checks)': async (w, db, ctx) => ChecklistRecordRepository.evidenceFilesOf(db, ctx, w.recordId),
    "evidence: one result's files": async (w, db, ctx) => {
        await FileRepository.listCheckResultAttachments(db, ctx, w.evidenceResultId, 21);
        await ChecklistRecordRepository.countEvidence(db, ctx, w.evidenceResultId, new Date());
        return FileRepository.checkResultsOfFile(db, ctx, w.evidenceFileId);
    },
    // As `searchPages` reads them (4.1f): the content matches, their rows by id, the comment snippets' bodies.
    'search: page contents and snippets': async (w, db, ctx, v) => {
        const hits = (await PageSearchVectorRepository.matchPages(db, ctx, v, CONTENT_QUERY, 20)).matches;
        await PageRepository.findSearchRows(db, ctx, v, hits.map((h) => h.pageId));
        await PageContentRepository.searchSnippetTexts(db, ctx, v, hits.filter((h) => h.commentId === null).slice(0, 5).map((h) => h.pageId));
        return PageCommentRepository.searchSnippetBodies(db, ctx, v, hits.flatMap((h) => (h.commentId ? [h.commentId] : [])).slice(0, 5));
    },
    'timeline: scope, count and relations': async (w, db, ctx, v) => {
        const rows = await WorkItemRepository.listForTimeline(db, ctx, v, { projectId: w.projectId }, { take: 5001, today: today() });
        await WorkItemRepository.countForTimeline(db, ctx, v, { projectId: w.projectId }, { today: today() });
        return WorkItemRepository.timelineContextRows(db, ctx, v, rows.slice(0, 500).map((r) => r.id), 500);
    },
    // A month grid around today (42 days), as the calendar view first reads it.
    'calendar: workspace, a month grid': async (w, db, ctx, v) => {
        const window = { from: new Date(today().getTime() - 14 * DAY), to: new Date(today().getTime() + 27 * DAY) };
        await WorkItemRepository.listForCalendar(db, ctx, v, {}, { ...window, take: 2001, today: today() });
        await WorkItemRepository.countForCalendar(db, ctx, v, {}, { ...window, today: today() });
        return WorkItemRepository.countWithoutDueDate(db, ctx, v, {}, { today: today() });
    },
    'calendar: project, a month grid': async (w, db, ctx, v) => {
        const window = { from: new Date(today().getTime() - 14 * DAY), to: new Date(today().getTime() + 27 * DAY) };
        await WorkItemRepository.listForCalendar(db, ctx, v, { projectId: w.projectId }, { ...window, take: 2001, today: today() });
        return WorkItemRepository.countWithoutDueDate(db, ctx, v, { projectId: w.projectId }, { today: today() });
    },
    // The push window as the calendar sync job reads it (decision 226): 30 days back, a year ahead.
    "calendar sync: a member's items and projects": async (w, db, ctx, v) => {
        const window = { from: new Date(today().getTime() - 30 * DAY), to: new Date(today().getTime() + 365 * DAY) };
        await WorkItemRepository.listAssignedForCalendarSync(db, ctx, v, w.heavyUserId, { ...window, take: 1001 });
        await WorkItemRepository.countAssignedForCalendarSync(db, ctx, v, w.heavyUserId, window);
        return WorkItemRepository.projectsWithOpenAssigned(db, ctx, v, w.heavyUserId, 1000);
    },
    // Time entries (3.4b): the heavy member's full week, as My time reads it; a day of it and their timer, as
    // every entry write asks; the item with the most time, as its Time panel reads it.
    "time: a person's week": (w, db, ctx) => {
        const from = new Date(`${w.timeWeek}T00:00:00Z`);
        return TimeEntryRepository.listForPerson(db, ctx, w.heavyUserId, from, new Date(from.getTime() + 6 * DAY));
    },
    "time: a day's total and the running timer": async (w, db, ctx) => {
        await TimeEntryRepository.dayTotal(db, ctx, w.heavyUserId, new Date(`${w.timeWeek}T00:00:00Z`));
        return TimeEntryRepository.running(db, ctx, w.heavyUserId);
    },
    "time: an item's total and first page": async (w, db, ctx) => {
        await TimeEntryRepository.itemTotals(db, ctx, w.timeItemId, w.heavyUserId);
        return TimeEntryRepository.itemPage(db, ctx, w.timeItemId, { limit: 50 });
    },
    "timesheets: a week's sums": (w, db, ctx) => {
        const from = new Date(`${w.timeWeek}T00:00:00Z`);
        return TimeEntryRepository.weekSums(db, ctx, w.heavyUserId, from, new Date(from.getTime() + 6 * DAY));
    },
    "timesheets: a page of weeks' sums": (w, db, ctx) => {
        // The heavy member's last 50 weeks: as many weeks as a page shows, each with entries.
        const from = new Date(`${w.timeWeek}T00:00:00Z`).getTime();
        return TimeEntryRepository.sumsForWeeks(db, ctx, Array.from({ length: 50 }, (_, i) => ({ userId: w.heavyUserId, weekStart: new Date(from - i * 7 * DAY) })));
    },
    // Sub-phase 3.4d: a quarter ending with the heavy member's full week, as Time totals asks for it.
    'time totals: a quarter by person and by project': async (w, db, ctx) => {
        const window = quarterTo(w.timeWeek);
        await TimeEntryRepository.totals(db, ctx, window, 'person', 2_001);
        await TimeEntryRepository.countTotalsGroups(db, ctx, window, 'project');
        return TimeEntryRepository.totals(db, ctx, window, 'project', 2_001);
    },
    "time totals: a quarter's priced lines": (w, db, ctx) => TimeEntryRepository.amountLines(db, ctx, quarterTo(w.timeWeek), 'project'),
    "time export: a month's entries": (w, db, ctx) => {
        const to = new Date(`${w.timeWeek}T00:00:00Z`).getTime() + 6 * DAY;
        return TimeEntryRepository.forExport(db, ctx, { from: new Date(to - 29 * DAY), to: new Date(to) }, 50_001);
    },
    // Workload (3.5b): the Workload page's counted work and the counts beside it, for every member over twelve
    // weeks from this week (overdue work included) and for the heavy member alone (My Work's line); the time on the
    // counted items; the members' time-off dates in the window.
    'workload: open assigned items of every member over 12 weeks': async (w, db, ctx, v) => {
        await WorkItemRepository.workloadUnplacedCounts(db, ctx, v, { take: 50_000 });
        return WorkItemRepository.listForWorkload(db, ctx, v, { take: 20_001 });
    },
    'workload: one person, two weeks': async (w, db, ctx, v) => {
        await WorkItemRepository.workloadUnplacedCounts(db, ctx, v, { assigneeIds: [w.heavyUserId], take: 50_000 });
        return WorkItemRepository.listForWorkload(db, ctx, v, { assigneeIds: [w.heavyUserId], take: 20_001 });
    },
    'time: totals for a set of items': async (w, db, ctx, v) => {
        const items = await WorkItemRepository.listForWorkload(db, ctx, v, { take: 20_001 });
        return TimeEntryRepository.totalsForItems(db, ctx, items.map((i) => i.id));
    },
    'workload: time-off dates in a window': async (w, db, ctx) => {
        // The workload read's one statement for capacity (the default, the capacity rows, the time-off window).
        const people = await WorkloadRepository.activePeople(db, ctx, 501);
        const from = today();
        return WorkloadRepository.capacityInputs(db, ctx, {
            userIds: people.map((p) => p.userId),
            from: from.toISOString().slice(0, 10),
            to: new Date(from.getTime() + 83 * DAY).toISOString().slice(0, 10),
            rowsTake: 20_000,
            timeOffTake: 100_000,
        });
    },
    'timeline: working calendars': async (w, db, ctx) => {
        await resolveWorkingCalendars(db, ctx, [w.teamId]);
        return resolveWorkingCalendars(db, ctx);
    },
    'placement: sort keys around a position': async (w, db, ctx, v) => {
        const last = await WorkItemRepository.lastSortKey(db, ctx, w.projectId);
        const [row] = await WorkItemRepository.list(db, ctx, v, { projectId: w.projectId }, { ...page('manual'), limit: 1 });
        await WorkItemRepository.nextSortKeyAfter(db, ctx, w.projectId, { sortKey: row!.sortKey, id: row!.id });
        // A restore's check for a key a live row holds (issue #110).
        await WorkItemRepository.liveSortKeysAmong(db, ctx, w.projectId, [row!.sortKey, last ?? row!.sortKey]);
        return WorkItemRepository.prevSortKeyBefore(db, ctx, w.projectId, { sortKey: last ?? row!.sortKey, id: row!.id });
    },
    "removal: a member's items": (w, db, ctx) => WorkItemRepository.lockItemsOfPerson(db, ctx, w.heavyUserId, []),
    'deletion: a deletion group': (w, db, ctx) => WorkItemRepository.idsOfDeletion(db, ctx, w.deletionId),
    'cycle and milestone deletes: their items': async (w, db, ctx) => {
        await WorkItemRepository.idsInCycleIncludingDeleted(db, ctx, w.currentCycleId, 500);
        await WorkItemRepository.idsInMilestoneIncludingDeleted(db, ctx, w.milestoneId, 500);
        return WorkItemRepository.rolloverCandidates(db, ctx, w.currentCycleId, 500);
    },
    'templates: open items of a project': (w, db, ctx, v) => WorkItemRepository.openItemsForTemplate(db, ctx, v, w.projectId, null, 500),
    'job: the automation date sweep': (w, db) => {
        const t = today().getTime();
        return WorkItemRepository.dueForAutomation(db, w.tenantId, { from: new Date(t - DAY), to: new Date(t) }, null, null, 500);
    },
    'job: due reminders': (w, db) => {
        const t = today().getTime();
        return WorkItemRepository.dueCandidates(db, w.tenantId, [new Date(t), new Date(t + DAY), new Date(t + 7 * DAY)], null, 500);
    },
    'job: the daily digest': (w, db) => WorkItemRepository.digestDueItems(db, w.tenantId, [w.heavyUserId], new Date(today().getTime() + 3 * DAY), 200),
    'job: the purge sweep': (w, db, ctx) => WorkItemRepository.purgeableIds(db, ctx, new Date(today().getTime() - 30 * DAY), 500),
    'job: a purged project': async (w, db, ctx) => {
        await WorkItemRepository.countLiveInProject(db, ctx, w.projectId);
        return WorkItemRepository.projectItemIds(db, ctx, w.projectId, 500);
    },
    'job: the sort-key rebalance': async (w, db, ctx) => {
        await WorkItemRepository.projectsNeedingRebalance(db, ctx, SORT_KEY_REBALANCE_LENGTH);
        return WorkItemRepository.orderedPageIncludingDeleted(db, ctx, w.projectId, undefined, 500);
    },
    'job: the timesheet reminder': (w, db, ctx) => {
        const from = new Date(`${w.timeWeek}T00:00:00Z`);
        return TimeEntryRepository.activeMembersWithTimeIn(db, ctx, from, new Date(from.getTime() + 6 * DAY), 5_000);
    },
    // Analytics (3.6a): the workspace's and a project's twelve weeks, as the page first reads them.
    'analytics: completions in a window, workspace': async (w, db, ctx, v) => {
        await WorkItemTransitionRepository.completionsPerDay(db, ctx, recordScope(v), analyticsWindow());
        return WorkItemTransitionRepository.windowCounts(db, ctx, recordScope(v), analyticsWindow());
    },
    'analytics: completions in a window, one project': (w, db, ctx, v) => WorkItemTransitionRepository.completionsPerDay(db, ctx, recordScope(v, { projectIds: [w.bigProjectId] }), analyticsWindow()),
    'analytics: the first start of completed items': (w, db, ctx, v) => WorkItemTransitionRepository.completionDurations(db, ctx, recordScope(v, { projectIds: [w.bigProjectId] }), analyticsWindow(), 50_001),
    'analytics: flow over a project': async (w, db, ctx, v) => {
        const window = analyticsWindow();
        const scope = recordScope(v, { projectIds: [w.bigProjectId] });
        const ids = await WorkItemTransitionRepository.flowItemIds(db, ctx, scope, window.asOf, 20_001);
        const fromDay = Math.floor(window.from.getTime() / DAY);
        return WorkItemTransitionRepository.flowDeltas(db, ctx, scope, ids, { fromDay, end: window.to, asOf: window.asOf, tz: 'UTC', doneSince: window.from, measure: 'items' });
    },
    'analytics: the age of started items': (w, db, ctx, v) =>
        WorkItemTransitionRepository.startedItemsByFirstStart(db, ctx, { ...recordScope(v, { projectIds: [w.bigProjectId] }), includeArchived: false, initiativeProjectIds: null }, 2_000),
    'analytics: counts now and a filter on current values': async (w, db, ctx, v) => {
        await WorkItemRepository.countsByCategory(db, ctx, v, { projectId: w.bigProjectId }, null, today());
        return WorkItemRepository.idsMatchingCurrentValues(db, ctx, v, { labelId: w.labelId }, { take: 50_001, today: today() });
    },
    // Time waiting (3.6b): the largest project's twelve weeks, as the page first reads it.
    'analytics: waits over a project': async (w, db, ctx, v) => {
        const window = analyticsWindow();
        const spans = await ReviewRepository.reviewSpans(db, ctx, { start: window.from, asOf: window.asOf, itemIds: null, take: 50_001 });
        const reviewItemIds = [...new Set(spans.map((sp) => sp.workItemId))];
        const openReviewItemIds = [...new Set(spans.filter((sp) => sp.end === null).map((sp) => sp.workItemId))];
        return WorkItemTransitionRepository.waitSpans(db, ctx, recordScope(v, { projectIds: [w.bigProjectId] }), { start: window.from, asOf: window.asOf, itemLimit: 20_000, reviewItemIds, openReviewItemIds });
    },
    "cycles: the burn-up's items and rows": async (w, db, ctx) => {
        const ids = await WorkItemTransitionRepository.itemIdsEverInCycle(db, ctx, w.currentCycleId);
        return WorkItemTransitionRepository.transitionsOf(db, ctx, ids.slice(0, 5_000), new Date());
    },
    // Forecasting (3.6c): the workspace's first recorded rows, a project's open items and its record.
    "forecast: the history's first recorded row, the workspace": (w, db, ctx, v) => WorkItemTransitionRepository.firstRecordedAt(db, ctx, { visibility: v, projectIds: null, teamId: null }),
    'forecast: the open items per project': (w, db, ctx, v) => WorkItemRepository.openCountsByProject(db, ctx, v, { projectId: w.bigProjectId }, null, today()),
    "forecast: the record's completions of a project": (w, db, ctx, v) =>
        WorkItemTransitionRepository.completionSpanRows(db, ctx, recordScope(v, { projectIds: [w.bigProjectId] }), { from: new Date(Date.now() - 64 * 7 * DAY), asOf: new Date() }, 20_001),
    // Dashboards (3.6d): the heavy member's list.
    "dashboards: a person's list": (w, db, ctx) => DashboardRepository.list(db, ctx),
    "automations: the dispatcher's rules for an event": (w, db) => AutomationRuleRepository.listForEvent(db, w.tenantId, w.automationEvent, w.projectId, 501),
    'automations: the execution log, newest first': (w, db) => AutomationExecutionRepository.listPage(db, w.tenantId, {}, { limit: 50 }),
    "automations: a rule's executions": (w, db) => AutomationExecutionRepository.listPage(db, w.tenantId, { ruleId: w.automationRuleId }, { limit: 50 }),
    'job: the search-index rebuild': async (w, db, ctx) => {
        // One page of each kind, through the keyset (after 'c', which sorts before every cuid): a page
        // reads its own rows only, so its cost does not grow with the workspace (issue #79).
        await SearchVectorRepository.staleDescriptionPage(db, ctx, 'c', { force: false });
        return SearchVectorRepository.staleCommentPage(db, ctx, 'c', { force: true });
    },
    // Comment by email (5.4d, decision 758): each read as the webhook, the sweep and the purge take it.
    'email comments: an address by token hash': (w, db) => CommentEmailRepository.addressByTokenHash(db, w.commentAddressTokenHash),
    "email comments: the throttles' counts": async (w, db, ctx) => {
        await CommentEmailRepository.countInboundSince(db, ctx, new Date(Date.now() - 3_600_000), w.commentAddressId);
        return CommentEmailRepository.countInboundSince(db, ctx, new Date(Date.now() - DAY));
    },
    'email comments: due and stale replies': (w, db, ctx) => CommentEmailRepository.stalePending(db, ctx, new Date(Date.now() - 15 * 60_000), new Date()),
    // The pages only: the purge deletes them after, which a plan check must not.
    'email comments: the purge page': (w, db, ctx) => CommentEmailRepository.purgeableInboundPage(db, ctx, new Date(Date.now() - 30 * DAY)),
    'email comments: expired addresses': (w, db, ctx) => CommentEmailRepository.expiredAddressPage(db, ctx, new Date()),
    // Imports (5.5a, decision 776): each read as the import's page, its chunks, the dry run and the undo take it.
    "imports: the workspace's imports": (w, db, ctx) => WorkImportRepository.list(db, ctx, 50),
    "imports: a chunk's records by source id": async (w, db, ctx) => {
        const source = { sourceKind: 'CSV' as const, sourceWorkspaceId: w.importSourceWorkspaceId };
        await ImportedEntityRepository.findMany(db, ctx, source, 'WORK_ITEM', w.importItemSourceIds);
        return ImportedEntityRepository.findMany(db, ctx, source, 'COMMENT', w.importCommentSourceIds);
    },
    "imports: a chunk's parents by name": (w, db, ctx) =>
        ImportedEntityRepository.itemsOfImportByName(db, ctx, { sourceKind: 'CSV', sourceWorkspaceId: w.importSourceWorkspaceId }, w.recentImportId, {
            sourceEntityIds: w.importItemSourceIds.slice(0, 50),
            sourceKeys: w.importItemSourceKeys.slice(50),
        }),
    // The chunk's page from the stopped import's cursor, and the dry run's page of 500 from its start.
    'imports: the staged walk': async (w, db, ctx) => {
        await ImportStagedRepository.page(db, ctx, w.stoppedImportId, w.stoppedOrdinal, IMPORT_LIMITS.chunkItems);
        return ImportStagedRepository.page(db, ctx, w.stoppedImportId, 0, 500);
    },
    // The import's page's lists: a completed import's refused rows, and a stopped one's planned refusals past its cursor.
    'imports: staged rows by outcome': async (w, db, ctx) => {
        await ImportStagedRepository.byOutcome(db, ctx, w.recentImportId, 'REFUSED', -1, 101);
        return ImportStagedRepository.byOutcome(db, ctx, w.stoppedImportId, 'PLANNED_REFUSED', -1, 101, CSV_ROW_REFUSALS);
    },
    "imports: the dry run's codes": (w, db, ctx) => ImportStagedRepository.codeCounts(db, ctx, w.stoppedImportId),
    "imports: an item's imported changes": async (w, db, ctx) => {
        await ImportedChangeRepository.forItem(db, ctx, w.importedChangeItemId, null, 101);
        return ImportedEntityRepository.sourceOfItem(db, ctx, w.importedChangeItemId);
    },
    "imports: the palette's lookup by a source key": (w, db, ctx) => ImportedEntityRepository.itemIdBySourceKey(db, ctx, w.importItemSourceKeys[0]!),
    // The undo's page: what the import first wrote, those items' states, and the live children of the page.
    "imports: the undo's walk": async (w, db, ctx, v) => {
        const entities = await ImportedEntityRepository.firstWrittenBy(db, ctx, w.recentImportId, 'WORK_ITEM', null, 100);
        const ids = entities.map((e) => e.islestoneId);
        await WorkItemRepository.importStates(db, ctx, v, ids);
        return WorkItemRepository.liveChildrenOf(db, ctx, v, ids);
    },
    'job: the attachment purge': async (w, db, ctx) => {
        // Both pages as the purge takes them (a removal ninety days back finds none on the seed, and every seeded
        // file is attached: the cost is finding that out on the two indexes, decision 550).
        await FileRepository.purgeDeletedAttachmentsPage(db, ctx, new Date(Date.now() - 90 * DAY));
        return FileRepository.lockUnattachedFilesPage(db, ctx);
    },
    'job: the search-index rebuild (attachment names)': async (w, db, ctx) => {
        // One page through the keyset (4.4b), each vector probed (an unforced page: a forced one never reads the
        // vectors, its staleness folded to true), then a forced page's names: a page reads its own rows only.
        await SearchVectorRepository.staleAttachmentPage(db, ctx, 'c', { force: false });
        const page = await SearchVectorRepository.staleAttachmentPage(db, ctx, 'c', { force: true });
        return SearchVectorRepository.attachmentNameTexts(db, ctx, page.ids);
    },
    'job: the search-index rebuild (pages)': async (w, db, ctx) => {
        // One page of each kind (4.1f): the stored bodies' page ids, checked against their vectors, and the
        // page comments through the keyset; a page reads its own rows only.
        const bodies = await PageContentRepository.storedBodyPage(db, ctx, 'c', 500);
        await PageSearchVectorRepository.staleBodies(db, ctx, bodies.ids, { force: false });
        return PageSearchVectorRepository.staleCommentPage(db, ctx, 'c', { force: false });
    },
    'job: the rich-text conversion': async (w, db, ctx) => {
        // One page of each kind from the start of the walk (4.1g): the pending rows on their partial indexes.
        await ItemTextConversionRepository.pendingDescriptionPage(db, ctx, null);
        return ItemTextConversionRepository.pendingCommentPage(db, ctx, null);
    },
};

describe(`plan checks on the seeded database (PERF_SHAPE=${process.env.PERF_SHAPE || '10k'})`, () => {
    let direct: PrismaClient;
    let world: PerfWorld;
    const verdicts: Array<{ name: string; verdict: PlanVerdict; budget: number | null }> = [];
    const trees: Record<string, CapturedPlan[]> = {};

    beforeAll(async () => {
        direct = directClient();
        world = await loadPerfWorld(direct);
        // Deterministic statistics, so a plan does not flip between runs: the
        // visibility map set (index-only scans fetch no heap pages at random),
        // and ANALYZE sampling every row at 10k (300 x 1,000 rows), where the
        // default target samples 30,000 at random and the same query could
        // take another plan on the next run. INDEX_CLEANUP ON: a plain VACUUM skips the indexes when a table's dead
        // rows sit on under 2 % of its pages, so the rows a suite wrote and deleted before this run (the
        // comment-email suite's replies, the harness's writes) stayed in the indexes after the harness, and the
        // throttles' and the roadmap's checks read them and took another plan (pull request #235).
        await direct.$executeRawUnsafe('VACUUM (INDEX_CLEANUP ON)');
        await direct.$transaction(async (tx) => {
            await tx.$executeRawUnsafe('SET LOCAL default_statistics_target = 1000');
            await tx.$executeRawUnsafe('ANALYZE');
        }, { timeout: 600_000 });
    }, 900_000);

    afterAll(async () => {
        await direct?.$disconnect();
        await prisma.$disconnect();
        const lines = [
            // PERF_PLAN_RUN names a second run on the same job (CI's run after the harness, issue #146).
            `### Plan checks (${world?.shape ?? '?'}${process.env.PERF_PLAN_RUN ? `, ${process.env.PERF_PLAN_RUN}` : ''})`,
            '',
            '| Query | Statements | Buffers / budget | Indexes | Seq scans |',
            '|---|---:|---:|---|---|',
            ...verdicts.map(
                ({ name, verdict, budget }) =>
                    `| ${name} | ${verdict.statements} | ${verdict.buffers} / ${budget} | ${verdict.indexes.join(', ')} | ${verdict.seqScans.join(', ') || 'none'} |`,
            ),
            '',
        ];
        if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
        // The same table in the job's log (issue #166): the summary and the uploaded report can be out of reach, and a
        // check that fails on its index never reaches its buffer assertion, so the log is where a failing night's figures live.
        process.stdout.write(`${lines.join('\n')}\n`);
        if (process.env.PERF_REPORT_DIR) {
            fs.mkdirSync(process.env.PERF_REPORT_DIR, { recursive: true });
            fs.writeFileSync(`${process.env.PERF_REPORT_DIR}/plans.json`, JSON.stringify(verdicts, null, 2));
            // Every statement's full plan, for reading a failure.
            fs.writeFileSync(`${process.env.PERF_REPORT_DIR}/plan-trees.json`, JSON.stringify(trees, null, 2));
        }
    });

    it('every registered query has a runner and every runner a registration', () => {
        expect(Object.keys(RUNNERS).sort()).toEqual(PLAN_CHECKED_QUERIES.map((q) => q.name).sort());
    });

    it('auto_explain captures the plans of the statements a call runs', async () => {
        const plans = await capturePlans(() => runInTenantContext(world.ctx, (db) => WorkItemRepository.getById(db, world.ctx, { kind: 'ALL' }, world.itemId)));
        expect(plans.length).toBeGreaterThan(0);
        expect(plans.some((p) => /"WorkItem"/.test(p.query))).toBe(true);
    });

    it("row-level security holds on the measured connection: the sibling workspace's item reads as nothing", async () => {
        const row = await runInTenantContext(world.ctx, (db) => db.workItem.findFirst({ where: { id: world.siblingItemId }, select: { id: true } }));
        expect(row).toBeNull();
    });

    const captured = new Map<string, Promise<CapturedPlan[]>>();
    /** Each query runs once; its checks read the same captured plans. */
    const plansOf = (q: PlanCheckedQuery): Promise<CapturedPlan[]> => {
        let hit = captured.get(q.name);
        if (!hit) {
            const run = RUNNERS[q.name];
            if (!run) throw new Error(`no runner for ${q.name}`);
            hit = capturePlans(() =>
                runInTenantContext(world.ctx, async (db) => {
                    const v = await visibleProjects(world.ctx, db);
                    return run(world, db, world.ctx, v);
                }),
            ).then((plans) => {
                trees[q.name] = plans;
                verdicts.push({ name: q.name, verdict: judgePlans(plans, q.indexes), budget: bufferBudgetAt(q, world.shape) });
                return plans;
            });
            captured.set(q.name, hit);
        }
        return hit;
    };

    const BUFFERS_REPORTED_ONLY = process.env.PERF_PLAN_BUFFERS === 'report';

    for (const q of PLAN_CHECKED_QUERIES) {
        it(`${q.name}: statements captured, its indexes used, within its buffer budget (${q.maxBuffers} at 10k, ${q.maxBuffers100k} at 100k)`, async () => {
            const verdict = judgePlans(await plansOf(q), q.indexes);
            expect({ name: q.name, statements: verdict.statements > 0 }).toEqual({ name: q.name, statements: true });
            expect({ name: q.name, missingIndexes: verdict.missingIndexes, used: verdict.indexes }).toEqual({ name: q.name, missingIndexes: [], used: verdict.indexes });
            // The 10k budgets block every pull request, the 100k ones the nightly (H2b); another shape is reported only.
            // The budgets are measured on the fresh seed, so CI's second run on the seed the harness wrote to
            // (PERF_PLAN_BUFFERS=report, issue #146) holds the plans' shape there and reports the buffers only.
            const budget = bufferBudgetAt(q, world.shape);
            if (budget !== null && !BUFFERS_REPORTED_ONLY) expect({ name: q.name, buffers: verdict.buffers <= budget, measured: verdict.buffers, budget }).toEqual({ name: q.name, buffers: true, measured: verdict.buffers, budget });
        });

        const seqScans = async () => {
            const verdict = judgePlans(await plansOf(q), q.indexes);
            expect({ name: q.name, seqScans: verdict.seqScans }).toEqual({ name: q.name, seqScans: [] });
        };
        const seqTitle = `${q.name}: no sequential scan on ${GUARDED_TABLES.join(', ')}`;
        if (q.knownFinding?.fails === 'seqScans') it.failing(`${seqTitle} (known finding ${q.knownFinding.id}, docs/performance.md)`, seqScans);
        else it(seqTitle, seqScans);

        if (q.conditions && q.conditions.length > 0) {
            const conditions = async () => {
                expect({ name: q.name, misses: conditionMisses(await plansOf(q), q.conditions!) }).toEqual({ name: q.name, misses: [] });
            };
            const condTitle = `${q.name}: ${q.conditions.map((c) => `${c.index} searched with ${c.operator}`).join('; ')}`;
            if (q.knownFinding?.fails === 'conditions') it.failing(`${condTitle} (known finding ${q.knownFinding.id}, docs/performance.md)`, conditions);
            else it(condTitle, conditions);
        }
    }
});
