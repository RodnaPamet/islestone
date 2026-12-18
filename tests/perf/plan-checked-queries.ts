/**
 * PLAN_CHECKED_QUERIES (Hardening H2a; docs/porting/maps/H2.md part 1.2;
 * docs/performance.md): every named query whose plan the `perf` project
 * checks on the seeded database, and the repository methods each one runs.
 *
 * A repository method that reads `WorkItem`, `Comment`, `SearchVector`,
 * (3.4b) `TimeEntry`, (3.6a) `WorkItemTransition`, (4.1a) `Page` or (4.5b) `CheckResult` is
 * either named by a query here or carries a reason in `PLAN_CHECK_EXEMPT`
 * (`tests/guards/plan-checked-queries-coverage.test.ts`): a new list query
 * cannot avoid the check. `tests/perf/plans.test.ts` holds one runner per
 * name, and fails on a name without a runner or a runner without a name.
 *
 * Pure data (no imports), so the guard reads it without a database.
 *
 * `indexes`: each entry must be used by at least one of the query's
 * statements; `a|b` accepts either. `maxBuffers`: the shared buffers (hit
 * plus read) all its statements may touch on the 10k seed, so a plan that
 * uses the index but walks most of it is caught. Each budget is about twice
 * what H2a measured, closer where the count is fixed by the data (the locks
 * take every row they name) or held by a known finding; the search and
 * rebuild budgets are about twice what the fixes of findings F1 and F2
 * measured (decision 245, issues #78 and #79); a budget only goes down
 * (docs/performance.md, "Plan checks"). A search function's own statement is
 * captured too (`auto_explain.log_nested_statements`), so its index and the
 * operator in its condition are checked, and its buffers are counted once,
 * in the function scan that ran it. `maxBuffers100k` is the same budget on
 * the 100k seed, judged by the nightly run (H2b, .github/workflows/perf.yml):
 * about twice what H2b measured there and never below the 10k budget
 * (docs/performance.md, "The 100k budgets"); the two content reads' 100k
 * budgets are about twice what the fix of finding F3 measured (decision 250,
 * issue #89). At another shape the buffers are reported, not judged.
 */

export interface PlanCheckedQuery {
    name: string;
    /** `Class.method` of every repository method the query runs. */
    methods: readonly string[];
    indexes: readonly string[];
    maxBuffers: number;
    /** The same at 100k (H2b), judged by the nightly run: about twice what H2b measured on the 100k seed, never below `maxBuffers`. */
    maxBuffers100k: number;
    /** Why no index is required, when `indexes` is empty (a reason, never "too hard"). */
    noIndexBecause?: string;
    /** Indexes that must be searched on their searched column (`IndexCondition` in plan-capture.ts). */
    conditions?: ReadonlyArray<{ index: string; operator: string }>;
    /**
     * A finding reported and not yet fixed (docs/performance.md, "Findings"):
     * the named check is held as FAILING (`it.failing`), so the fix turns the
     * suite red until this marker is removed and the check holds for good.
     */
    knownFinding?: { id: string; fails: 'conditions' | 'seqScans' };
}

export const PLAN_CHECKED_QUERIES: readonly PlanCheckedQuery[] = [
    // ── The list, in each sort the API offers (one project) ───────────────
    { name: 'list: project, manual order', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_projectId_sortKey_id_idx'], maxBuffers: 700, maxBuffers100k: 800 },
    { name: 'list: project, by updated', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_projectId_updatedAt_id_idx'], maxBuffers: 500, maxBuffers100k: 500 },
    { name: 'list: project, by created', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_projectId_createdAt_id_idx'], maxBuffers: 500, maxBuffers100k: 500 },
    { name: 'list: project, by due date', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_projectId_dueDate_id_idx'], maxBuffers: 850, maxBuffers100k: 950 },
    { name: 'list: project, by priority', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_projectId_priorityRank_id_idx'], maxBuffers: 750, maxBuffers100k: 900 },
    { name: 'list: project, by key', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_projectId_number_key'], maxBuffers: 1000, maxBuffers100k: 2100 },
    { name: 'list: project, second page (keyset)', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_projectId_sortKey_id_idx'], maxBuffers: 1500, maxBuffers100k: 1500 },
    // ── The Work items page: workspace-wide, two filters, by due date ─────
    { name: 'list: workspace, manual order', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_sortKey_id_idx'], maxBuffers: 850, maxBuffers100k: 950 },
    { name: 'list: workspace, two filters, by due date', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_dueDate_id_idx'], maxBuffers: 2600, maxBuffers100k: 2600 },
    { name: 'list: project, label filter', methods: ['WorkItemRepository.list'], indexes: ['WorkItemLabel_tenantId_labelId_workItemId_idx'], maxBuffers: 1100, maxBuffers100k: 2800 },
    { name: 'list: project, custom-field filter', methods: ['WorkItemRepository.list'], indexes: ['CustomFieldValue_tenantId_fieldId_optionId_idx'], maxBuffers: 2100, maxBuffers100k: 7400 },
    { name: 'list: project, sorted by a custom field', methods: ['WorkItemRepository.listByCustomField'], indexes: ['CustomFieldValue_tenantId_fieldId_optionId_idx'], maxBuffers: 5500, maxBuffers100k: 25000 },
    { name: 'list: q (titles, stemmed titles, contents)', methods: ['WorkItemRepository.titleFullTextIds', 'SearchVectorRepository.matchItems', 'WorkItemRepository.titleSubstringIds', 'WorkItemRepository.list'], indexes: ['WorkItem_search_title_fts', 'WorkItem_search_title_trgm', 'SearchVector_search_lexemes', 'SearchVector_search_recent'], maxBuffers: 7000, maxBuffers100k: 86000, conditions: [{ index: 'WorkItem_search_title_fts', operator: '@@' }, { index: 'SearchVector_search_lexemes', operator: '@@' }, { index: 'WorkItem_search_title_trgm', operator: '~~*' }] },
    { name: 'list: the Deleted view', methods: ['WorkItemRepository.listDeleted'], indexes: ['WorkItem_tenantId_deletionId_idx|WorkItem_deletedAt_idx'], maxBuffers: 1800, maxBuffers100k: 4100 },
    // ── The board: one column of the large project ────────────────────────
    { name: 'board: one column (by state)', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_projectId_stateId_sortKey_idx'], maxBuffers: 800, maxBuffers100k: 850 },
    // ── My Work's six sections ─────────────────────────────────────────────
    {
        name: 'my work: to review',
        methods: ['WorkItemRepository.list'],
        indexes: [],
        noIndexBecause: 'the seed holds review rounds only in the 1 % sample (about twenty steps per workspace), so the planner rightly reads the reviewer tables whole; the shape gains bulk reviews with 2.8\'s volume (docs/performance.md, "What the seed leaves out")',
        maxBuffers: 200, maxBuffers100k: 16000,
    },
    { name: 'my work: assigned', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_assigneeId_sortKey_id_idx'], maxBuffers: 1000, maxBuffers100k: 1200 },
    { name: 'my work: waiting on me', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_waitingOnUserId_stateCategory_dueDate_idx'], maxBuffers: 200, maxBuffers100k: 550 },
    { name: 'my work: created', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_createdByUserId_createdAt_idx'], maxBuffers: 1400, maxBuffers100k: 2000 },
    { name: 'my work: watching', methods: ['WorkItemRepository.list'], indexes: ['WorkItemWatcher_tenantId_userId_idx'], maxBuffers: 1600, maxBuffers100k: 3500 },
    { name: 'my work: due soon', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_assigneeId_stateCategory_dueDate_idx|WorkItem_tenantId_assigneeId_sortKey_id_idx'], maxBuffers: 1600, maxBuffers100k: 1800 },
    // ── The detail and what the sheet loads beside it ──────────────────────
    { name: 'detail: the item', methods: ['WorkItemRepository.getById'], indexes: ['WorkItem_pkey|WorkItem_id_tenantId_key|WorkItem_id_projectId_tenantId_key'], maxBuffers: 100, maxBuffers100k: 100 },
    { name: 'detail: comments', methods: ['CommentRepository.list'], indexes: ['Comment_tenantId_workItemId_createdAt_idx'], maxBuffers: 100, maxBuffers100k: 100 },
    { name: 'detail: sub-items and their progress', methods: ['WorkItemRepository.listSubItems', 'WorkItemRepository.subItemProgress'], indexes: ['WorkItem_tenantId_parentId_sortKey_idx'], maxBuffers: 100, maxBuffers100k: 100 },
    { name: 'detail: the subtree and ancestors', methods: ['WorkItemRepository.liveSubtree', 'WorkItemRepository.subtreeHeight', 'WorkItemRepository.ancestors'], indexes: ['WorkItem_tenantId_parentId_sortKey_idx'], maxBuffers: 150, maxBuffers100k: 150 },
    // ── Live updates (4.3a, decision 430): the rows read and the list's `ids` filter, 100 changed items. Measured on the
    // 10k seed: 73 and 68 buffers on a fresh seed, whose newest rows sit together on the last pages it wrote, and 851
    // and 560 once the latency harness's writes had spread the 100 newest over the table (100 lookups by key, a heap
    // page each, and the rows' labels and field values), which is what a live batch looks like. The 10k budget is
    // twice the spread measurement; 100 lookups by key grow with the depth of the index, not the workspace, so the
    // 100k budget adds one index level a lookup (100 buffers) to it, rounded up. At 100k the planner probes each id on
    // `WorkItem_search_live_ids`, the partial `(tenantId, id) INCLUDE (projectId)` index of live items, instead of a
    // primary key (every nightly from 2026-12-05, issue #166): the same probe by key, a smaller index, so either is
    // accepted (owner decision 548): 118 and 100 buffers on a fresh 100k seed, 112 and 97 on its restored dump. ──
    { name: 'live: the rows read (100 ids)', methods: ['WorkItemRepository.rowsByIds'], indexes: ['WorkItem_pkey|WorkItem_id_tenantId_key|WorkItem_id_projectId_tenantId_key|WorkItem_search_live_ids'], maxBuffers: 1700, maxBuffers100k: 1900 },
    { name: "live: the list's ids filter (100 ids)", methods: ['WorkItemRepository.list'], indexes: ['WorkItem_pkey|WorkItem_id_tenantId_key|WorkItem_id_projectId_tenantId_key|WorkItem_search_live_ids'], maxBuffers: 1700, maxBuffers100k: 1900 },
    // ── Counts: metrics, cycles, milestones ────────────────────────────────
    { name: 'counts: list metrics (one project)', methods: ['WorkItemRepository.metrics'], indexes: ['WorkItem_tenantId_projectId_sortKey_id_idx|WorkItem_tenantId_projectId_stateId_sortKey_idx|WorkItem_tenantId_projectId_dueDate_id_idx'], maxBuffers: 1400, maxBuffers100k: 5300 },
    { name: 'counts: cycles', methods: ['WorkItemRepository.countsByCycle', 'WorkItemRepository.cycleIdsInUse'], indexes: ['WorkItem_tenantId_cycleId_stateCategory_idx'], maxBuffers: 1100, maxBuffers100k: 1800 },
    { name: 'counts: milestones', methods: ['WorkItemRepository.countsByMilestone'], indexes: ['WorkItem_tenantId_milestoneId_stateCategory_idx'], maxBuffers: 250, maxBuffers100k: 950 },
    // ── Goals and initiatives (3.2a, decisions 211 and 220) ───────────────
    { name: 'list: goal filter (project path or own goal)', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_sortKey_id_idx|WorkItem_tenantId_projectId_sortKey_id_idx'], maxBuffers: 1700, maxBuffers100k: 3000 },
    { name: 'list: initiative filter', methods: ['WorkItemRepository.list'], indexes: ['WorkItem_tenantId_projectId_sortKey_id_idx|WorkItem_tenantId_sortKey_id_idx'], maxBuffers: 700, maxBuffers100k: 750 },
    { name: 'detail: the ancestry (one statement)', methods: ['WorkItemRepository.ancestry'], indexes: ['WorkItem_pkey|WorkItem_id_tenantId_key|WorkItem_id_projectId_tenantId_key'], maxBuffers: 50, maxBuffers100k: 50 },
    { name: "job: the goal purge's unlinked items", methods: ['WorkItemRepository.lockItemsNamingGoals'], indexes: ['WorkItem_tenantId_goalId_stateCategory_idx'], maxBuffers: 10, maxBuffers100k: 50 },
    // ── Progress (3.2b, decisions 211 and 212) ────────────────────────────
    { name: 'counts: progress, the project path', methods: ['WorkItemRepository.countsByProjects'], indexes: ['WorkItem_progress_project_path'], maxBuffers: 10, maxBuffers100k: 100 },
    { name: 'counts: progress, the direct goal path', methods: ['WorkItemRepository.countsByGoals'], indexes: ['WorkItem_tenantId_goalId_stateCategory_idx'], maxBuffers: 10, maxBuffers100k: 50 },
    // ── The roadmap (3.2c, decision 215): one aggregate for every bar and count ──
    // 10k: 1,007 buffers measured (budget 2,000). 100k: NOT MEASURED (3.2c could not seed 100k): 20,000 is
    // ten times the 10k budget, as the read scales with the items of the projects shown; replace it with
    // about twice the nightly's first 100k measurement.
    { name: 'roadmap: the aggregate (every project, both paths)', methods: ['WorkItemRepository.roadmapAggregate'], indexes: ['WorkItem_progress_project_path', 'WorkItem_tenantId_goalId_stateCategory_idx'], maxBuffers: 2000, maxBuffers100k: 20000 },
    { name: 'counts: items in a state', methods: ['TeamRepository.countItemsInState', 'ReviewRepository.itemsInStateRequiringReview', 'WorkItemRepository.lockInState'], indexes: ['WorkItem_tenantId_stateId_idx'], maxBuffers: 6500, maxBuffers100k: 21000 },
    // ── Search: the palette's raw reads ────────────────────────────────────
    { name: 'search: titles (trigram and full text)', methods: ['WorkItemRepository.searchTitleIds'], indexes: ['WorkItem_search_title_fts', 'WorkItem_search_title_trgm'], maxBuffers: 1800, maxBuffers100k: 14000, conditions: [{ index: 'WorkItem_search_title_trgm', operator: '~~*' }, { index: 'WorkItem_search_title_fts', operator: '@@' }] },
    { name: 'search: contents and snippets', methods: ['SearchVectorRepository.matchItems', 'WorkItemRepository.findSearchRows', 'WorkItemRepository.searchSnippetSources'], indexes: ['SearchVector_search_lexemes', 'SearchVector_search_recent', 'WorkItem_search_live_ids', 'Comment_search_live_ids'], maxBuffers: 5000, maxBuffers100k: 73000, conditions: [{ index: 'SearchVector_search_lexemes', operator: '@@' }] },
    // ── The timeline (3.1b) and the calendars it reads (3.1a) ──────────────
    { name: 'timeline: scope, count and relations', methods: ['WorkItemRepository.listForTimeline', 'WorkItemRepository.countForTimeline', 'WorkItemRepository.timelineContextRows'], indexes: ['WorkItem_tenantId_projectId_sortKey_id_idx'], maxBuffers: 2000, maxBuffers100k: 6300 },
    // ── The calendar (3.3a): a month grid's 42 days, its count and the undated items ──
    // 10k: 2,576 buffers measured for the workspace (the window read per visible project on the
    // project-leading due-date index, about 730 items; the undated count a tenant bitmap), 466 for a
    // project. 100k: NOT MEASURED (3.3a could not seed 100k for lack of disk): a workspace month there holds
    // about 7,300 items, over the 2,000 limit, so the read becomes the refusal (2,001 rows, the window's
    // count and the undated count over about 40,000 items): about 20,000 buffers estimated, budget twice
    // that; a project month about ten times the 10k figure. Replace both with about twice the nightly's
    // first 100k measurement.
    { name: 'calendar: workspace, a month grid', methods: ['WorkItemRepository.listForCalendar', 'WorkItemRepository.countForCalendar', 'WorkItemRepository.countWithoutDueDate'], indexes: ['WorkItem_tenantId_dueDate_id_idx|WorkItem_tenantId_projectId_dueDate_id_idx'], maxBuffers: 5200, maxBuffers100k: 40000 },
    { name: 'calendar: project, a month grid', methods: ['WorkItemRepository.listForCalendar', 'WorkItemRepository.countWithoutDueDate'], indexes: ['WorkItem_tenantId_projectId_dueDate_id_idx'], maxBuffers: 1000, maxBuffers100k: 10000 },
    // ── Calendar sync (3.3b): a member's open assigned items in the push window, their count, their projects ──
    // 10k: 3,718 buffers measured for the heavy member (the window's items on the assignee index, the
    // count, and every open assigned item grouped by project). 100k: NOT MEASURED (no disk for the seed
    // here): about ten times, budgeted as such; replace with about twice the nightly's first measurement.
    {
        name: "calendar sync: a member's items and projects",
        methods: ['WorkItemRepository.listAssignedForCalendarSync', 'WorkItemRepository.countAssignedForCalendarSync', 'WorkItemRepository.projectsWithOpenAssigned'],
        indexes: ['WorkItem_tenantId_assigneeId_stateCategory_dueDate_idx'],
        maxBuffers: 7500,
        maxBuffers100k: 75000,
    },
    {
        name: 'timeline: working calendars',
        methods: [],
        indexes: [],
        noIndexBecause: 'a workspace holds one calendar per team and its holidays (at most 500 each): a sequential scan of a few pages is the cheapest plan at every workspace size; the budget holds it small',
        maxBuffers: 100, maxBuffers100k: 100,
    },
    // ── Time entries (3.4b): a person's week, a day's total and the timer, an item's time ──
    // 10k (about 29,000 entries a workspace): 121 to 142 buffers measured for the heavy member's week (its rows and
    // the index pages, heap-fetched), 21 for a day's total and the timer, 17 for the item with the most time.
    // 100k: NOT MEASURED (no disk for the 100k seed here; issue #93's extrapolation): the heavy member's week holds
    // more rows there (Zipf over 200 writers, bounded by 24 hours a day), about three times the 10k read, and an
    // item's entries do not grow with the workspace; each budget about twice that. Replace with about twice the
    // nightly's first 100k measurement.
    { name: "time: a person's week", methods: ['TimeEntryRepository.listForPerson'], indexes: ['TimeEntry_tenantId_userId_workDate_idx'], maxBuffers: 300, maxBuffers100k: 900 },
    {
        // Since decision 547's covering index (issue #166) the day's total may read the workspace's day on
        // `TimeEntry_tenantId_workDate_covering`, index only, the person a filter (8 buffers on a fresh 10k seed,
        // 2026-12-10, the two statements together): one day of the workspace, never its history, so either is accepted.
        name: "time: a day's total and the running timer",
        methods: ['TimeEntryRepository.dayTotal', 'TimeEntryRepository.running'],
        indexes: ['TimeEntry_tenantId_userId_workDate_idx|TimeEntry_tenantId_workDate_covering', 'TimeEntry_one_timer_per_person|TimeEntry_tenantId_userId_workDate_idx'],
        maxBuffers: 50,
        maxBuffers100k: 150,
    },
    { name: "time: an item's total and first page", methods: ['TimeEntryRepository.itemTotals', 'TimeEntryRepository.itemPage'], indexes: ['TimeEntry_tenantId_workItemId_workDate_idx'], maxBuffers: 50, maxBuffers100k: 100 },
    // Sub-phase 3.4c: a week's sums (submit, a decision, the status line) and the Timesheets page's sums of a
    // page of weeks (each week a lateral read on the person's index). 10k measured: 119 and 2,973 (the heavy
    // member's last 50 weeks); the 100k budgets extrapolated (a week holds as many entries at either shape).
    { name: "timesheets: a week's sums", methods: ['TimeEntryRepository.weekSums'], indexes: ['TimeEntry_tenantId_userId_workDate_idx'], maxBuffers: 250, maxBuffers100k: 750 },
    { name: "timesheets: a page of weeks' sums", methods: ['TimeEntryRepository.sumsForWeeks'], indexes: ['TimeEntry_tenantId_userId_workDate_idx'], maxBuffers: 6000, maxBuffers100k: 9000 },
    // Sub-phase 3.4d: Time totals over a quarter (by person and by project, and the group count a refusal names:
    // three statements), the quarter's priced lines for a rates holder, and the export's month of entries, each on
    // the project index with the window as its range. 10k measured: 2,937 buffers (about 980 a statement: the
    // workspace's entries are read through the index, their heap pages spread by date), 979 and 976. 100k: NOT
    // MEASURED (issue #93's extrapolation): the window's entries grow with the workspace, ten times.
    // Issue #166, owner decision 547: the nightly measured the quarter at 158,694 buffers on the restored 100k dump
    // (176,259 with two sequential scans on a fresh seed) against its 37,000, the entries' heap pages read through the
    // project index. Migration 20270115120000_time_entry_covering_index adds `TimeEntry_tenantId_workDate_covering`,
    // `("tenantId", "workDate") INCLUDE ("projectId", "userId", "workItemId", "minutes", "billable")`, and the quarter
    // reads it index only: 846 buffers on a fresh 10k seed (2026-12-10; 2,937 before) and 807 on its restored dump, so
    // the 10k budget is about twice that; at 100k 7,531 on a fresh seed and 7,820 on its restored dump (2026-12-10, the
    // development machine), so the 100k budget is about twice the larger, 16,000 (docs/performance.md, "The nightly's
    // first 100k measurements").
    // The export's month may read the same index (its descriptions still on the heap): 1,013 against 976, and so may
    // the priced lines (their frozen rates on the heap; 979 on the project index), so either is accepted for both.
    {
        name: 'time totals: a quarter by person and by project',
        methods: ['TimeEntryRepository.totals', 'TimeEntryRepository.countTotalsGroups'],
        indexes: ['TimeEntry_tenantId_workDate_covering'],
        maxBuffers: 1700,
        maxBuffers100k: 16000,
    },
    {
        name: "time totals: a quarter's priced lines",
        methods: ['TimeEntryRepository.amountLines'],
        indexes: ['TimeEntry_tenantId_projectId_workDate_idx|TimeEntry_tenantId_userId_workDate_idx|TimeEntry_tenantId_workItemId_workDate_idx|TimeEntry_tenantId_workDate_covering'],
        maxBuffers: 1250,
        maxBuffers100k: 12500,
    },
    {
        name: "time export: a month's entries",
        methods: ['TimeEntryRepository.forExport'],
        indexes: ['TimeEntry_tenantId_projectId_workDate_idx|TimeEntry_tenantId_userId_workDate_idx|TimeEntry_tenantId_workItemId_workDate_idx|TimeEntry_tenantId_workDate_covering'],
        maxBuffers: 1250,
        maxBuffers100k: 12500,
    },
    // ── Workload (3.5b): every member's counted work over 12 weeks, one person's two weeks (My Work's line), the
    // time recorded on the counted items, and the people's time-off dates in the window (3.5a's deferred check).
    // 10k measured: 2,675 buffers for every member (the counts beside the hours one aggregate on the partial
    // `WorkItem_progress_project_path`, joined to each item's team for its unit; the hours teams' live items reached
    // through their projects on the projects' number key), 3,770 for the heavy member (1,004 open items on the
    // assignee index, each a heap fetch), 3,139 for the time on the 2,717 counted items, 37 for the default, the
    // capacity rows and the members' time-off dates in one statement. 100k: NOT MEASURED (no disk for the 100k seed
    // here): the hours teams hold about half of 100,000 items, so about ten times the workspace reads and two to three
    // times the heavy member's; each budget about twice that. Replace with about twice the nightly's first 100k
    // measurement. Measured by the nightly 100k run (issue #166): the heavy member's two weeks 26,961 buffers on its
    // first night (job 145651856953, 2026-12-05, a fresh seed), then 26,899 (job 146053320537, 2026-12-06, fresh)
    // and 26,908 on the restored dump every night since (jobs 146617813835 to 148418281854, 2026-12-07 to 12-09),
    // so its 100k budget is about twice the first, 54,000. Every member's twelve weeks has not been reported yet
    // (it passed within its estimate).
    // 3.5c: an over-capacity cell's ways to rebalance read every member's counted work through this same read.
    {
        name: 'workload: open assigned items of every member over 12 weeks',
        methods: ['WorkItemRepository.listForWorkload', 'WorkItemRepository.workloadUnplacedCounts'],
        indexes: ['WorkItem_tenantId_projectId_number_key|WorkItem_tenantId_teamId_stateCategory_sortKey_idx|WorkItem_tenantId_assigneeId_stateCategory_dueDate_idx'],
        maxBuffers: 4200,
        maxBuffers100k: 42000,
    },
    {
        name: 'workload: one person, two weeks',
        methods: ['WorkItemRepository.listForWorkload', 'WorkItemRepository.workloadUnplacedCounts'],
        indexes: ['WorkItem_tenantId_assigneeId_stateCategory_dueDate_idx'],
        maxBuffers: 7600,
        maxBuffers100k: 54000,
    },
    { name: 'time: totals for a set of items', methods: ['TimeEntryRepository.totalsForItems'], indexes: ['TimeEntry_tenantId_workItemId_workDate_idx'], maxBuffers: 5100, maxBuffers100k: 51000 },
    // `TimeOff` is not a guarded table, so the check names no method (the registry's methods are the guarded readers);
    // its runner reads `WorkloadRepository.capacityInputs`, the workload read's one statement for capacity.
    { name: 'workload: time-off dates in a window', methods: [], indexes: ['TimeOff_tenantId_userId_day_key'], maxBuffers: 100, maxBuffers100k: 500 },
    // ── Writes' reads: placement, moves, a member's removal ────────────────
    { name: 'placement: sort keys around a position', methods: ['WorkItemRepository.lastSortKey', 'WorkItemRepository.nextSortKeyAfter', 'WorkItemRepository.prevSortKeyBefore', 'WorkItemRepository.liveSortKeysAmong'], indexes: ['WorkItem_tenantId_projectId_sortKey_id_idx'], maxBuffers: 100, maxBuffers100k: 100 },
    { name: 'removal: a member\'s items', methods: ['WorkItemRepository.lockItemsOfPerson'], indexes: ['WorkItem_tenantId_assigneeId_stateCategory_dueDate_idx|WorkItem_tenantId_assigneeId_sortKey_id_idx', 'WorkItem_tenantId_waitingOnUserId_stateCategory_dueDate_idx', 'CustomFieldValue_tenantId_userId_idx|CustomFieldValue_tenantId_fieldId_userId_idx'], maxBuffers: 7500, maxBuffers100k: 88000 },
    { name: 'deletion: a deletion group', methods: ['WorkItemRepository.idsOfDeletion'], indexes: ['WorkItem_tenantId_deletionId_idx'], maxBuffers: 100, maxBuffers100k: 100 },
    { name: 'cycle and milestone deletes: their items', methods: ['WorkItemRepository.idsInCycleIncludingDeleted', 'WorkItemRepository.idsInMilestoneIncludingDeleted', 'WorkItemRepository.rolloverCandidates'], indexes: ['WorkItem_tenantId_cycleId_stateCategory_idx', 'WorkItem_tenantId_milestoneId_stateCategory_idx'], maxBuffers: 2400, maxBuffers100k: 4400 },
    { name: 'templates: open items of a project', methods: ['WorkItemRepository.openItemsForTemplate'], indexes: ['WorkItem_tenantId_parentId_sortKey_idx|WorkItem_tenantId_projectId_sortKey_id_idx'], maxBuffers: 1700, maxBuffers100k: 3400 },
    // ── Jobs: reminders, the digest, the purge, the rebalance, the rebuild ─
    { name: 'job: due reminders', methods: ['WorkItemRepository.dueCandidates'], indexes: ['WorkItem_tenantId_stateCategory_dueDate_idx|WorkItem_tenantId_projectId_dueDate_id_idx|WorkItem_tenantId_dueDate_id_idx'], maxBuffers: 150, maxBuffers100k: 1300 },
    // 5.1d's date sweep: one page of the items due on its two days (yesterday's catch-up and today); 38 buffers measured on a fresh 10k seed.
    { name: 'job: the automation date sweep', methods: ['WorkItemRepository.dueForAutomation'], indexes: ['WorkItem_tenantId_stateCategory_dueDate_idx|WorkItem_tenantId_projectId_dueDate_id_idx|WorkItem_tenantId_dueDate_id_idx'], maxBuffers: 60, maxBuffers100k: 800 },
    { name: 'job: the daily digest', methods: ['WorkItemRepository.digestDueItems'], indexes: ['WorkItem_tenantId_assigneeId_stateCategory_dueDate_idx|WorkItem_tenantId_dueDate_id_idx'], maxBuffers: 1100, maxBuffers100k: 5400 },
    { name: 'job: the purge sweep', methods: ['WorkItemRepository.purgeableIds'], indexes: ['WorkItem_deletedAt_idx'], maxBuffers: 150, maxBuffers100k: 1500 },
    // Any index leading with (tenantId, projectId) serves both reads, and the planner picks among them by its
    // sampled statistics: a CI run on PR #135 chose the updatedAt one, and one on PR #177 the priorityRank one,
    // each within the same buffer budget. So every such index on WorkItem is listed: the check is that one of
    // them is used, never a sequential scan, and the budget holds.
    { name: 'job: a purged project', methods: ['WorkItemRepository.countLiveInProject', 'WorkItemRepository.projectItemIds'], indexes: ['WorkItem_tenantId_projectId_sortKey_id_idx|WorkItem_tenantId_projectId_number_key|WorkItem_tenantId_projectId_createdAt_id_idx|WorkItem_tenantId_projectId_updatedAt_id_idx|WorkItem_tenantId_projectId_dueDate_id_idx|WorkItem_tenantId_projectId_priorityRank_id_idx|WorkItem_tenantId_projectId_stateId_sortKey_idx'], maxBuffers: 400, maxBuffers100k: 1600 },
    { name: 'job: the sort-key rebalance', methods: ['WorkItemRepository.projectsNeedingRebalance', 'WorkItemRepository.orderedPageIncludingDeleted'], indexes: ['WorkItem_tenantId_projectId_sortKey_id_idx'], maxBuffers: 500, maxBuffers100k: 3100 },
    // Sub-phase 3.4c: the Monday reminder's members who recorded time last week (a probe per member). 10k
    // measured 162; the 100k budget extrapolated with its ten times the members. Since decision 547's covering index
    // (issue #166) the planner may read last week's entries of the whole workspace on it instead, index only: 27
    // buffers on a fresh 10k seed (2026-12-10); either is accepted.
    { name: 'job: the timesheet reminder', methods: ['TimeEntryRepository.activeMembersWithTimeIn'], indexes: ['TimeEntry_tenantId_userId_workDate_idx|TimeEntry_tenantId_workDate_covering'], maxBuffers: 350, maxBuffers100k: 3500 },
    { name: 'job: the search-index rebuild', methods: ['SearchVectorRepository.staleDescriptionPage', 'SearchVectorRepository.staleCommentPage'], indexes: ['SearchVector_one_per_description', 'SearchVector_one_per_comment', 'Comment_search_live_ids'], maxBuffers: 10000, maxBuffers100k: 10000 },
    // ── Analytics (3.6a, decision 331): reads over the transition record, twelve weeks ──
    // 10k measured on the seed's back-dated record (about 44,000 rows a workspace, history.ts): the workspace's
    // completions and counts 49,947 buffers (every completion of the window probed twice on the item's record:
    // its later rows and its latest row; the creations through WorkItemTransition_creations), one project's
    // 1,494, their first starts 2,747, the largest project's flow 5,264, the age of its started items 947, the
    // counts now and a label filter 1,205 (since 4.1g, decision 499: below), the current cycle's burn-up 2,118;
    // each budget about twice that.
    // 100k: NOT MEASURED (no disk for the 100k seed here): ten times the workspace's rows, twenty times the
    // largest project's (20,000 items against the 10k seed's 1,000), each budgeted at about twice that
    // multiple; replace with about twice the nightly's first 100k measurement.
    // Issue #146: the later-rows probe was a NOT EXISTS, which the planner pulled up into an anti-join and, on a
    // seed the latency harness had written to (its estimate of the window's completions past about 1,050), ran
    // as a hash anti-join over a sequential scan of the workspace's record. It is a correlated LIMIT 1 subquery
    // now (completionsCte), never pulled up: every completion probes its item's rows on the index, on a fresh
    // seed (50,022 buffers) and on a written-to one (51,063; CI checks both, the second after the harness).
    { name: 'analytics: completions in a window, workspace', methods: ['WorkItemTransitionRepository.completionsPerDay', 'WorkItemTransitionRepository.windowCounts'], indexes: ['WorkItemTransition_completions', 'WorkItemTransition_creations', 'WorkItemTransition_tenantId_workItemId_at_idx'], maxBuffers: 100000, maxBuffers100k: 1000000 },
    { name: 'analytics: completions in a window, one project', methods: ['WorkItemTransitionRepository.completionsPerDay'], indexes: ['WorkItemTransition_completions'], maxBuffers: 3000, maxBuffers100k: 60000 },
    { name: 'analytics: the first start of completed items', methods: ['WorkItemTransitionRepository.completionDurations'], indexes: ['WorkItemTransition_completions', 'WorkItemTransition_tenantId_workItemId_at_idx'], maxBuffers: 5500, maxBuffers100k: 110000 },
    // Issue #166: the flow's rows were read with the items' ids bound as one array (`= ANY($n)`). At 100k the planner saw
    // the largest project's 20,000 ids and read the record with a sequential scan (every nightly from 2026-12-05); at
    // 10k it took a bitmap over the whole workspace's `WorkItemTransition_tenantId_cycleId_workItemId_idx` (5,648
    // buffers, a cost that grows with the workspace). The ids are now a sub-select's array, as `waitSpans` reads
    // them, so every item's rows are probed on `WorkItemTransition_tenantId_workItemId_at_idx` alone: 7,830
    // buffers on a fresh 10k seed (2026-12-10; the items 4,954 of them, unchanged), and the cycle index is no
    // longer accepted here. At 100k (2026-12-10, the development machine) the fixed plan reads 134,704 buffers on a
    // fresh seed and 127,360 on its restored dump, no sequential scan; the budget stays the estimate (210,000).
    { name: 'analytics: flow over a project', methods: ['WorkItemTransitionRepository.flowItemIds', 'WorkItemTransitionRepository.flowDeltas'], indexes: ['WorkItemTransition_tenantId_projectId_at_idx', 'WorkItemTransition_tenantId_workItemId_at_idx'], maxBuffers: 10500, maxBuffers100k: 210000 },
    { name: 'analytics: the age of started items', methods: ['WorkItemTransitionRepository.startedItemsByFirstStart'], indexes: ['WorkItemTransition_tenantId_workItemId_at_idx'], maxBuffers: 2000, maxBuffers100k: 40000 },
    // Decision 499 (4.1g): the item-text document doubled a work item's row, and the label filter's 1,280
    // primary-key lookups read 3,840 buffers (the check 4,098 to 4,115 against 2,500). The filter now merges the
    // label index against the covering WorkItem_tenantId_id_covering in id order, index only: 476 buffers on a
    // fresh 10k seed, 420 on its restored dump; the 10k budget about twice that. The 100k budget stays the
    // estimate until the nightly's first 100k measurement, then is set once at about twice it, as decision 496
    // set the page checks'. Measured by the nightly 100k run (issue #166): 64,510 buffers on its first night
    // (job 145651856953, 2026-12-05, a fresh seed), 28,037 on the next fresh seed (job 146053320537, 2026-12-06)
    // and 30,840 on the restored dump every night since (jobs 146617813835 to 148418281854, 2026-12-07 to 12-09).
    // The budget is 62,000, about twice the restored dump's steady figure, the seed the nightly runs on while the
    // seed's inputs are unchanged (owner decision 546: the steady figure, not the first night's 64,510).
    { name: 'analytics: counts now and a filter on current values', methods: ['WorkItemRepository.countsByCategory', 'WorkItemRepository.idsMatchingCurrentValues'], indexes: ['WorkItemLabel_tenantId_labelId_workItemId_idx', 'WorkItem_tenantId_id_covering'], maxBuffers: 950, maxBuffers100k: 62000 },
    { name: "cycles: the burn-up's items and rows", methods: ['WorkItemTransitionRepository.itemIdsEverInCycle', 'WorkItemTransitionRepository.transitionsOf'], indexes: ['WorkItemTransition_tenantId_cycleId_workItemId_idx', 'WorkItemTransition_tenantId_workItemId_at_idx|WorkItemTransition_tenantId_cycleId_workItemId_idx'], maxBuffers: 4500, maxBuffers100k: 45000 },
    // ── end of the 3.6a analytics block ──
    // ── Time waiting (3.6b, decision 331): the largest project's twelve weeks: the workspace's review spans in the window
    // (the review rows' own seam), then in one statement the items followed, their rows with each one's position and
    // next instant, and the key and title of each item that may be waiting now (by primary key) ──
    // 10k measured on a fresh seed: 13,198 buffers since decision 336 (15,557 before, with Backlog rows read as open):
    // the project's rows on its index for the items, then every row of its 1,277 items by item, and the waiting-now
    // items' keys by primary key; the budget about twice that. 100k: NOT MEASURED, twenty times the 10k (the largest
    // project's twenty times the items), about twice that, as the flow's.
    { name: 'analytics: waits over a project', methods: ['WorkItemTransitionRepository.waitSpans'], indexes: ['WorkItemTransition_tenantId_projectId_at_idx', 'WorkItemTransition_tenantId_workItemId_at_idx'], maxBuffers: 27000, maxBuffers100k: 540000 },
    // ── end of the 3.6b time-waiting block ──
    // ── Forecasting (3.6c, decision 331): the forecast read's own reads ──
    // The first recorded row per project of the workspace (one probe each), the open items per project of the
    // largest project, and the record's completions of the largest project over 64 weeks (52 and the window) with
    // their rows. 10k measured on a fresh seed: 32, 165 and 2,333 buffers; each budget about twice that. 100k: NOT
    // MEASURED (no disk for the 100k seed here): ten times the projects' probes, twenty times the largest project's
    // items, each at about twice that multiple.
    { name: "forecast: the history's first recorded row, the workspace", methods: ['WorkItemTransitionRepository.firstRecordedAt'], indexes: ['WorkItemTransition_tenantId_projectId_at_idx'], maxBuffers: 100, maxBuffers100k: 1000 },
    // Issue #166, owner decision 549 (measure first, then decide): at 100k the open items per project read 4,308
    // buffers on `WorkItem_tenantId_projectId_number_key` on a fresh seed, and 25,506 on its restored dump, where the
    // planner took `WorkItem_tenantId_teamId_stateCategory_sortKey_idx` (2026-12-10, the development machine; the
    // nightly's restored nights took the same index). Owner decision 557: the read probes each project of the
    // scope through a LATERAL sub-select on `"projectId" = p."id"`, answered by the partial
    // `WorkItem_progress_project_path` (tenantId, projectId, stateCategory), whatever the statistics; the 100k
    // budget stays 7,000.
    { name: 'forecast: the open items per project', methods: ['WorkItemRepository.openCountsByProject'], indexes: ['WorkItem_progress_project_path'], maxBuffers: 350, maxBuffers100k: 7000 },
    { name: "forecast: the record's completions of a project", methods: ['WorkItemTransitionRepository.completionSpanRows'], indexes: ['WorkItemTransition_completions', 'WorkItemTransition_tenantId_workItemId_at_idx'], maxBuffers: 5000, maxBuffers100k: 100000 },
    // ── end of the 3.6c forecasting block ──
    // ── Dashboards (3.6d): a person's list, the caller's own and every shared one ──
    // A small table outside the guarded ones, listed for its read (the map's "dashboards: a person's list"). The
    // seed writes no dashboards, so the planner reads the few pages whole, as it should at any realistic size (a
    // person keeps at most 50); the budget holds the read small.
    {
        name: "dashboards: a person's list",
        // `DashboardRepository.list` reads no guarded table, so the coverage guard does not list it here; its runner calls it.
        methods: [],
        indexes: [],
        noIndexBecause: "a workspace's dashboards are a few pages (at most 50 a person, DASHBOARD_LIMITS.perPerson; the seed writes a handful): a sequential scan is the cheapest plan, and Dashboard is not a guarded table; the budget holds it small",
        maxBuffers: 50,
        maxBuffers100k: 50,
    },
    // ── Automations (5.1d; docs/performance.md, "Automations (5.1d)") ───────
    // `AutomationRule` and `AutomationExecution` are not guarded tables, so the coverage guard lists none of these
    // methods; each runner calls its repository method. The seed holds 200 rules and 100,000 executions per 10k
    // workspace (`scripts/seed-scale/automations.ts`), 1,000,000 at 100k. Measured on a fresh 10k seed (2026-12-17): the
    // dispatcher's read 16 buffers, the log's first page 72, a rule's executions 55; each budget about one and a half
    // times that, the same at 100k (each reads one bounded page on its index, whatever the table's size).
    {
        name: "automations: the dispatcher's rules for an event",
        // `AutomationRuleRepository.listForEvent`: every event of the workspace reads it (decision 616).
        methods: [],
        indexes: ['AutomationRule_tenantId_triggerEvent_status_idx'],
        maxBuffers: 30,
        maxBuffers100k: 30,
    },
    {
        name: 'automations: the execution log, newest first',
        // `AutomationExecutionRepository.listPage` with no filter: the Execution log tab's first page.
        methods: [],
        indexes: ['AutomationExecution_tenantId_createdAt_idx'],
        maxBuffers: 110,
        maxBuffers100k: 110,
    },
    {
        name: "automations: a rule's executions",
        // `AutomationExecutionRepository.listPage` for one rule: the rule's sheet and the log's rule filter.
        methods: [],
        indexes: ['AutomationExecution_tenantId_ruleId_createdAt_idx'],
        maxBuffers: 85,
        maxBuffers100k: 85,
    },
    // ── Pages and the tree (4.1a; decisions 341 to 344, 347's titles) ──────
    // 10k measured (issue #134, H3's fresh 10k seed, about 1,100 pages a workspace: 100 per 1,000-item project, 100
    // in the workspace's tree, up to five deep): a project's top level 14 buffers, a page's subpages 18, the
    // workspace's top level 16, the breadcrumb 15, a subtree 49, the Deleted list 23, the title search 146. Each
    // budget is about twice its measurement. 100k: NOT MEASURED (no disk for the seed here); each keeps the ratio
    // to its 10k budget that 4.1a's estimate assumed (the tree reads about three to four times, the breadcrumb
    // flat, a subtree and the Deleted list ten times, the title search as estimated); replace them with about
    // twice the nightly's first 100k measurement (docs/performance.md, "Plan checks"). Measured by the nightly 100k
    // run (issue #166): a project's top level 145 buffers on the first night it was reported (job 146053320537,
    // 2026-12-06, a fresh seed; 2026-12-05's run passed within 120 and printed nothing), then 140 and 141 on the
    // restored dump (jobs 146617813835 to 148418281854, 2026-12-07 to 12-09), so its 100k budget is 290. The
    // others passed within their estimates and are set when a run reports them.
    // Either index for a project tree's children (4.2d, on the restored 10k dump): the partial `Page_live_project_tree`
    // and the plain `Page_tenantId_projectId_parentId_sortKey_idx` (with `deletedAt IS NULL` as a filter) cost exactly
    // the same for one parent's range (15.44 at 10k, a few deleted leaves), so the planner keeps the one with the higher
    // OID: a fresh seed creates the partial one last and uses it, `pg_restore --jobs=4` in no fixed order. Both are one
    // index range on the parent's key, never a scan (docs/performance.md, "Either index for a tree's children").
    { name: "pages: a tree's top level (a project)", methods: ['PageRepository.children', 'PageRepository.childCounts'], indexes: ['Page_live_project_tree|Page_tenantId_projectId_parentId_sortKey_idx'], maxBuffers: 30, maxBuffers100k: 290 },
    { name: "pages: a page's subpages", methods: ['PageRepository.children', 'PageRepository.childCounts'], indexes: ['Page_live_project_tree|Page_tenantId_projectId_parentId_sortKey_idx'], maxBuffers: 40, maxBuffers100k: 120 },
    { name: "pages: the workspace's tree, top level", methods: ['PageRepository.children', 'PageRepository.childCounts'], indexes: ['Page_live_workspace_tree'], maxBuffers: 35, maxBuffers100k: 105 },
    { name: 'pages: the breadcrumb (one statement)', methods: ['PageRepository.chainUp'], indexes: ['Page_pkey|Page_id_tenantId_key|Page_id_projectId_tenantId_key'], maxBuffers: 30, maxBuffers100k: 30 },
    { name: 'pages: a subtree (delete, move)', methods: ['PageRepository.subtree'], indexes: ['Page_tenantId_parentId_idx'], maxBuffers: 100, maxBuffers100k: 1000 },
    { name: "pages: a tree's Deleted list", methods: ['PageRepository.listDeletedRoots'], indexes: ['Page_tenantId_projectId_parentId_sortKey_idx'], maxBuffers: 50, maxBuffers100k: 500 },
    {
        name: 'pages: titles (trigram and full text)',
        methods: ['PageRepository.searchTitleIds', 'PageRepository.findSearchRows'],
        indexes: ['Page_search_title_fts', 'Page_search_title_trgm'],
        maxBuffers: 300,
        maxBuffers100k: 2000,
        conditions: [{ index: 'Page_search_title_trgm', operator: '~~*' }, { index: 'Page_search_title_fts', operator: '@@' }],
    },
    // ── end of the 4.1a pages block ──
    // ── 4.1f search over pages ──
    // The palette's Pages group (`searchPages`): page bodies and page comments through `search_page_contents`
    // (decision 250's bound, as the items'), the matched pages' rows by id, and the comment snippets' bodies
    // by id. The rebuild's page walks: one keyset page of stored projections and of live page comments, each
    // source's vector probed by its own key. Measured on a fresh 10k seed (2026-12-04): 571 to 583 and 3,006 buffers;
    // each 10k budget is about twice that. 100k: NOT MEASURED (no disk for the seed here); the content search
    // keeps the items' 10k-to-100k ratio (about 10), the rebuild reads its own rows only and keeps its 10k
    // budget, as the items' does. Decision 496: both 100k budgets are set ONCE from the nightly 100k run's
    // first measurement (about twice it), even if that is above these estimates, recorded with its figures;
    // after that they only go down. (PageContent's (tenantId, pageId) index the rebuild walks: decision 495.)
    // ── 4.4b attachments and the search over file names (decision 452) ──
    // The palette's and the list's file-name matches (`searchAttachmentNames`, the list's `q`): listed attachments'
    // names through `search_attachment_names` (decision 250's bound, as the items' contents), then the items' rows
    // by id. The detail's attachments read (`listWorkItemAttachments`) and its comments' (`commentAttachmentsInTx`):
    // one read each on (tenantId, workItemId, createdAt) and (tenantId, commentId). The rebuild's attachment walk:
    // one keyset page of a workspace's listed attachments on (tenantId, id), their vectors joined (by the unique key,
    // or the workspace's vectors hashed), and the page's names. Budgets: about twice the first measurement on a fresh
    // 10k seed (2026-12-05; docs/performance.md, "Attachments (4.4b)"): 1,713 to 1,842 buffers for the names' search
    // (4,118 when run alone, the function's first plan in a cold session), 44 for the attachments read, 12,713 for the
    // purge (its walk reads the workspace's stored files: the seed's are all attached), 1,644 for the rebuild page.
    // The 100k budgets are estimates (the 10k figure times the volume) until the nightly 100k run measures them.
    {
        name: 'search: attachment names',
        methods: ['SearchVectorRepository.matchAttachmentNames', 'WorkItemRepository.findSearchRows'],
        indexes: ['AttachmentSearchVector_search_lexemes', 'WorkItem_search_live_ids'],
        maxBuffers: 3700,
        maxBuffers100k: 37000,
        conditions: [{ index: 'AttachmentSearchVector_search_lexemes', operator: '@@' }],
    },
    {
        // The list's paperclip (owner decision 517): the first page of a project's list, then one grouped
        // count of its items' own live, listed files by `workItemId IN`, read after the page on the
        // item's attachment index; never a `_count` in the list's own read.
        name: "list: the page's paperclip counts",
        methods: ['FileRepository.countListedByItems'],
        indexes: ['Attachment_tenantId_workItemId_createdAt_idx'],
        maxBuffers: 600,
        maxBuffers100k: 900,
    },
    {
        name: "attachments: an item's and its comments'",
        methods: ['FileRepository.listItemAttachments', 'FileRepository.listCommentAttachments'],
        indexes: ['Attachment_tenantId_workItemId_createdAt_idx', 'Attachment_tenantId_commentId_idx|Attachment_tenantId_workItemId_createdAt_idx'],
        maxBuffers: 100,
        maxBuffers100k: 100,
    },
    // Pages' files (4.4c). The palette's page hits by a file's name: `search_page_attachment_names` (decision 245's
    // pattern, decision 250's bound, the page tree's visibility), then the pages' rows by id. A page's own
    // attachments read: the listed and the embedded of the page on (tenantId, pageId, placement), its comments'
    // on (tenantId, commentId), the embedded ids the store path reads, and the cap's count.
    {
        name: 'search: page attachment names',
        methods: ['SearchVectorRepository.matchPageAttachmentNames', 'PageRepository.findSearchRows'],
        indexes: ['AttachmentSearchVector_search_lexemes'],
        maxBuffers: 2600,
        maxBuffers100k: 26000,
        conditions: [{ index: 'AttachmentSearchVector_search_lexemes', operator: '@@' }],
    },
    {
        name: "attachments: a page's and its comments'",
        // 4.6g's `pagePackFiles` is `listPageFiles`' LISTED half (the same predicate and order, one row more), read for the pack's datasheets.
        methods: ['FileRepository.listPageFiles', 'FileRepository.listPageCommentAttachments', 'FileRepository.embeddedIdsOfPage', 'FileRepository.countPageAttachments', 'FileRepository.pagePackFiles'],
        indexes: ['Attachment_tenantId_pageId_placement_idx'],
        maxBuffers: 200,
        // Owner decision 555 (issue #166): set from its first 100k measurement, 250 buffers (the nightly of
        // 2026-12-10 and the development machine's fresh seed; 254 on its restored dump), about twice that by
        // decision 524's rule.
        maxBuffers100k: 500,
    },
    {
        // The nightly attachment purge (4.4a): one page of attachments removed before the window on
        // Attachment_tenantId_deletedAt_idx, then one page of stored files no attachment names. Since decision 550
        // the second finds its page on the indexes alone (a merge anti join of StoredFile_id_tenantId_key against
        // Attachment_tenantId_storedFileId_idx, both index only), then reads and locks only the page's rows: 4.4a's
        // walk read every attached file's row and probed it, 14,077 buffers on the 10k seed (15,246 once 4.5b's
        // evidence went back to a tenth of the results). Measured on a fresh 10k seed (2026-12-10): 210, budget 500.
        // The 100k budget is the 10k figure times the volume, with the same margin, until the nightly measures it.
        name: 'job: the attachment purge',
        methods: ['FileRepository.purgeDeletedAttachmentsPage', 'FileRepository.lockUnattachedFilesPage'],
        indexes: ['Attachment_tenantId_deletedAt_idx', 'Attachment_tenantId_storedFileId_idx', 'StoredFile_id_tenantId_key'],
        maxBuffers: 500,
        maxBuffers100k: 5000,
    },
    {
        name: 'job: the search-index rebuild (attachment names)',
        methods: ['SearchVectorRepository.staleAttachmentPage', 'SearchVectorRepository.attachmentNameTexts'],
        indexes: ['Attachment_tenantId_id_idx', 'AttachmentSearchVector_attachmentId_key|AttachmentSearchVector_tenantId_revision_idx'],
        maxBuffers: 3300,
        maxBuffers100k: 6000,
    },
    // ── 4.5b records (decision 528; docs/performance.md, "Checklist records (4.5b)") ──
    // `CheckResult` is a guarded table since 4.5b. The records list (a project's by status, every visible
    // project's, one checklist's) reads `ChecklistRecord`, which is not guarded (a workspace holds hundreds, and
    // the planner may read a small one whole), then its counts: one grouped read of the page's results on
    // (tenantId, recordId) and one of their versions' checks. A record's view reads its results by
    // `recordId` and its evidence summary by `checkResultId = ANY` an array of the same results (issue #219). An item's section reads the
    // records against it and the one result it was opened from, by `workItemId`. A result's evidence list, the
    // per-result count and the file check's follow-up read one result's or one file's attachments.
    // Measured on a fresh 10k seed (2026-12-10, after the rebase onto 4.4c, with evidence on 3 % of results):
    // 252, 316, 9 and 13 buffers; each budget about twice that (the two small ones with room for an index level).
    // With the seed's evidence back to a tenth of the results (decision 550): 263, 630, 9 and 13; the results
    // and evidence check keeps its 700 (budgets only go down), a tenth of margin. The 100k budgets are estimates (a record's own rows do not grow
    // with the workspace) until the nightly 100k run measures them.
    {
        name: 'checklist records: the list and its counts',
        methods: ['ChecklistRecordRepository.countsFor'],
        indexes: ['CheckResult_tenantId_recordId_idx|CheckResult_recordId_checkId_key'],
        maxBuffers: 550,
        maxBuffers100k: 700,
    },
    {
        name: 'checklist record: its results and evidence (300 checks)',
        methods: ['ChecklistRecordRepository.results', 'ChecklistRecordRepository.evidenceOf'],
        indexes: ['CheckResult_tenantId_recordId_idx|CheckResult_recordId_checkId_key', 'Attachment_tenantId_checkResultId_idx'],
        conditions: [{ index: 'Attachment_tenantId_checkResultId_idx', operator: '"checkResultId" = ' }],
        // Issue #219: the evidence summary's `IN (SELECT …)` walked `Attachment_tenantId_checkResultId_idx` by its
        // `tenantId` prefix over the workspace's evidence and merge-joined, as the PDF's read did (626 buffers on a
        // fresh 10k seed, 2026-12-17). It takes the results' ids as an array first (`= ANY (ARRAY(…))`), so the
        // index is probed by `checkResultId`, which the condition holds: 137 buffers on the same seed, twice
        // (92 of them the evidence statement), the budget about twice that. The 100k budget stays until the
        // nightly run measures the new read.
        maxBuffers: 300,
        // Owner decision 556 (issue #166): set from its first 100k measurement, 5,298 buffers on a fresh 100k seed
        // (5,281 on its restored dump; 2026-12-10, the development machine), about twice that.
        maxBuffers100k: 10600,
    },
    {
        name: 'checklist records: against an item, and "Opened from"',
        methods: ['ChecklistRecordRepository.resultsNamingItem'],
        indexes: ['CheckResult_tenantId_workItemId_idx'],
        maxBuffers: 40,
        maxBuffers100k: 60,
    },
    // 4.5c: the PDF job's read of a record's evidence files with their stored files (names, byte counts,
    // hashes, checks), every live one of every result, at most RECORD_RESULTS_TAKE × 20. The record's result
    // ids by `recordId`, then their attachments by those ids, then the stored files.
    // Measured on a fresh 10k seed (2026-12-10, evidence on a tenth of the results): 563 buffers, budget 1,150;
    // the nightly 100k run then read 5,207 against 1,500 (issue #219): a relation filter let the planner walk
    // `Attachment_tenantId_checkResultId_idx` by its `tenantId` prefix over every result's attachment in the
    // workspace and merge-join. The condition holds the fix: the attachments are probed by `checkResultId`.
    // After it, 72 buffers on a fresh 10k seed in the full suite (2026-12-17, twice; 561 before it on the same
    // seed), 84 run alone; the 10k budget with room for an index level. The 100k budget stays until the
    // nightly run measures the new read.
    {
        name: 'checklist record PDF: its evidence files (300 checks)',
        methods: ['ChecklistRecordRepository.evidenceFilesOf'],
        indexes: ['CheckResult_tenantId_recordId_idx|CheckResult_recordId_checkId_key', 'Attachment_tenantId_checkResultId_idx'],
        conditions: [{ index: 'Attachment_tenantId_checkResultId_idx', operator: '"checkResultId" = ' }],
        maxBuffers: 200,
        maxBuffers100k: 1500,
    },
    {
        name: "evidence: one result's files",
        methods: ['FileRepository.listCheckResultAttachments', 'ChecklistRecordRepository.countEvidence', 'FileRepository.checkResultsOfFile'],
        indexes: ['Attachment_tenantId_checkResultId_idx', 'Attachment_tenantId_storedFileId_idx'],
        maxBuffers: 40,
        maxBuffers100k: 60,
    },
    {
        name: 'search: page contents and snippets',
        methods: ['PageSearchVectorRepository.matchPages', 'PageRepository.findSearchRows', 'PageCommentRepository.searchSnippetBodies'],
        indexes: ['PageSearchVector_search_lexemes', 'PageSearchVector_search_recent', 'Page_search_live_ids'],
        maxBuffers: 1200,
        maxBuffers100k: 12000,
        conditions: [{ index: 'PageSearchVector_search_lexemes', operator: '@@' }],
    },
    // A body's probe takes either (tenantId, pageId) index: the partial unique `PageSearchVector_one_per_body`
    // or the plain `PageSearchVector_tenantId_pageId_idx` with `commentId IS NULL` as a filter. On the 10k seed
    // the two cost exactly the same (0.28..8.31 a probe; 23 pages for 2,160 bodies against 24 deduplicated
    // pages for all 2,809 vectors), so the planner keeps the index it considers first, the one with the higher
    // OID: a fresh seed creates the unique one last and uses it, while `pg_restore --jobs=4` creates them in no
    // fixed order (CI's restored dump on PR #152 used the plain one). Measured 2026-12-04: fresh, the unique
    // index, 500 probes, 1,500 buffers, 3,006 for the check; restored with the plain index made last, the plain
    // index, 500 probes, 1,514 buffers, 3,017 for the check. Either is one probe of the page's own key (a body
    // and that page's comments' vectors at most), never a scan (issue #79's rule), so either is accepted.
    // From 4.2b to 4.2d the walk read text pages only, probing each content row's page for its kind by a
    // correlated scalar subquery (PR #157's perf job: Prisma's join had flipped the plan to a hash join over every
    // page and a sequential scan of the content). Since 4.2d a canvas's body is indexed too (decision 396), so
    // the walk (`PageContentRepository.storedBodyPage`) reads the content rows alone on
    // `PageContent_tenantId_pageId_idx` and never the page: its 500 probes of the page are gone, and so is the method
    // from `methods` (it reads no guarded table); the runner still runs it, so its plan is still judged.
    {
        name: 'job: the search-index rebuild (pages)',
        methods: ['PageSearchVectorRepository.staleBodies', 'PageSearchVectorRepository.staleCommentPage'],
        indexes: [
            'PageContent_tenantId_pageId_idx',
            'PageSearchVector_one_per_body|PageSearchVector_tenantId_pageId_idx',
            'Comment_page_search_live_ids',
            'PageSearchVector_one_per_comment',
        ],
        maxBuffers: 6000,
        maxBuffers100k: 6000,
    },
    // ── end of the 4.1f block ──
    // ── 4.1g rich text in work items ──
    // The conversion's walk (decision 373) reads the pending rows on their partial indexes, which a converted
    // row leaves: on the seed, whose texts are written as documents, the walk of a converted workspace reads
    // (almost) nothing, which is the property the check holds. Budgets are a page's worst case, not the seed's.
    {
        name: 'job: the rich-text conversion',
        methods: ['ItemTextConversionRepository.pendingDescriptionPage', 'ItemTextConversionRepository.pendingCommentPage'],
        indexes: ['WorkItem_rich_text_pending', 'Comment_rich_text_pending'],
        maxBuffers: 100,
        maxBuffers100k: 100,
    },
    // ── end of the 4.1g block ──
    // ── issue #137: page references at scale (decisions 447 and 512) ──
    // The seed holds page references since issue #137 (`scripts/seed-scale/references.ts`): about 30 % of the
    // live text pages name one to four items, and 50 canvases per 10,000 items name 20 each, every canvas naming
    // the workspace's "hot" item, so "Mentioned in pages and canvases" is checked on the item the most pages name.
    // The refs reads take 100 ids, the chips' batch (decision 353); the comments panel the project's most
    // commented page, which the seed makes the panel's worst case (decision 525: 1,020 live comments, past
    // PAGE_COMMENTS_MAX, so the read takes its whole bound plus one). Measured on a fresh 10k seed (160, 131, 60
    // and 186 buffers), the 10k budgets about twice that. The 100k budgets are estimates (decision 524): the first
    // nightly 100k run measures them, and each is then set to about twice its measurement, as decision 496 did,
    // and only goes down (docs/performance.md, "Page references and canvases (issue #137)").
    {
        name: 'pages: "Mentioned in pages and canvases" (the most named item)',
        methods: ['PageItemMentionRepository.pagesNaming'],
        indexes: ['PageItemMention_tenantId_workItemId_idx'],
        maxBuffers: 350,
        maxBuffers100k: 2000,
    },
    {
        // At 100k each id is probed on `WorkItem_search_live_ids` (the partial index of live items, the same probe by
        // key) instead of a primary key, so either is accepted (owner decision 548, issue #166). Its first 100k
        // measurement, on that index: 143 buffers on a fresh seed and 139 on its restored dump (2026-12-10, the
        // development machine), so its 100k budget is about twice that, 290 (decision 524's rule).
        name: 'refs: work items (100 ids)',
        methods: ['WorkItemRepository.refsByIds'],
        indexes: ['WorkItem_pkey|WorkItem_id_tenantId_key|WorkItem_search_live_ids'],
        maxBuffers: 300,
        maxBuffers100k: 290,
    },
    {
        name: 'refs: pages (100 ids) and the digest re-check',
        methods: ['PageRepository.refsByIds', 'PageRepository.liveForDigest'],
        indexes: ['Page_pkey|Page_id_tenantId_key|Page_id_projectId_tenantId_key'],
        maxBuffers: 150,
        maxBuffers100k: 200,
    },
    {
        name: "pages: a page's comments",
        methods: ['PageCommentRepository.listForPage'],
        indexes: ['Comment_tenantId_pageId_createdAt_idx'],
        maxBuffers: 400,
        maxBuffers100k: 450,
    },
    // ── end of the issue #137 block ──
    // ── 5.4d comment by email (decision 758; docs/porting/maps/5.4.md, "Performance") ──
    // `InboundCommentEmail` joins the guarded tables: the seed holds three received replies per live item over 31
    // days (30,000 per 10k workspace) and ten comment addresses per live item (100,000; `EmailCommentAddress` is
    // a small, keyed table outside the guarded set, so its two reads name no method here and their runners call
    // them). The webhook resolves an address by its token's hash before it knows the workspace (one probe of the
    // global unique); the throttles count a reply's address's last hour and the workspace's last day; the sweep
    // reads the pending replies older than fifteen minutes on the partial `InboundCommentEmail_pending`; the purge
    // reads a page of settled replies older than 30 days and a page of expired addresses. Budgets: about twice
    // what a fresh 10k seed measured (docs/performance.md, "Comment by email (5.4d)"); the 100k budgets are
    // estimates (a reply's or an address's rows grow tenfold, the probes do not) until the nightly run measures
    // them, then about twice that, and only go down.
    {
        name: 'email comments: an address by token hash',
        // `CommentEmailRepository.addressByTokenHash` reads no guarded table, so the coverage guard does not list it here; its runner calls it.
        methods: [],
        indexes: ['EmailCommentAddress_tokenHash_key'],
        maxBuffers: 15,
        maxBuffers100k: 20,
    },
    {
        name: "email comments: the throttles' counts",
        methods: ['CommentEmailRepository.countInboundSince'],
        indexes: ['InboundCommentEmail_tenantId_addressId_receivedAt_idx', 'InboundCommentEmail_tenantId_receivedAt_idx'],
        maxBuffers: 20,
        maxBuffers100k: 100,
    },
    {
        name: 'email comments: due and stale replies',
        methods: ['CommentEmailRepository.stalePending'],
        indexes: ['InboundCommentEmail_pending'],
        maxBuffers: 400,
        maxBuffers100k: 500,
    },
    {
        name: 'email comments: the purge page',
        methods: ['CommentEmailRepository.purgeableInboundPage'],
        indexes: ['InboundCommentEmail_tenantId_receivedAt_idx'],
        maxBuffers: 2100,
        maxBuffers100k: 2500,
    },
    {
        name: 'email comments: expired addresses',
        // `CommentEmailRepository.expiredAddressPage` reads no guarded table; its runner calls it.
        methods: [],
        indexes: ['EmailCommentAddress_tenantId_expiresAt_idx'],
        maxBuffers: 2100,
        maxBuffers100k: 2500,
    },
    // ── end of the 5.4d block ──
    // ── 5.5a imports (decision 776; docs/porting/maps/5.5.md, "Performance") ──
    // The seed's imports (scripts/seed-scale/imports.ts): five a workspace, about 6,000 imported entities, 9,000
    // imported changes and 2,000 staged rows. `WorkImport`, `ImportedEntity`, `ImportStagedEntity` and
    // `ImportedChange` are not guarded tables (the map's "Performance"), so these name no repository method of theirs;
    // the coverage guard holds the two `WorkItem` reads of the undo's walk. Budgets: about twice what a 10k seed
    // measured (docs/performance.md, "Imports (5.5a)"); the 100k budgets are estimates (the seeded imports are a
    // project's items each, 4,211 at 100k against 1,000 at 10k, so a page reads the same rows on a deeper index, while
    // the dry run's counts read about four times as many) until the nightly run
    // measures them, then about twice that, and only go down.
    {
        name: "imports: the workspace's imports",
        // `WorkImportRepository.list` reads no guarded table; its runner calls it.
        methods: [],
        indexes: [],
        noIndexBecause: 'a workspace holds a few imports at any size (five in the seed), so the planner rightly reads them whole; the list takes the newest 50 by WorkImport_tenantId_createdAt_idx once a workspace holds more',
        maxBuffers: 35,
        maxBuffers100k: 35,
    },
    {
        name: "imports: a chunk's records by source id",
        // `ImportedEntityRepository.findMany` reads no guarded table; its runner calls it (100 items, then their comments).
        // Finding F4, fixed by decision 803 (docs/performance.md, "Findings"): `sourceKind` and `entityKind` are enums,
        // whose `=` is not LEAKPROOF, so under row-level security the unique key was searched on `tenantId` alone and
        // every imported entity of the workspace read. The text-only index is searched on the source ids.
        methods: [],
        indexes: ['ImportedEntity_tenantId_sourceWorkspaceId_sourceEntityId_idx'],
        conditions: [{ index: 'ImportedEntity_tenantId_sourceWorkspaceId_sourceEntityId_idx', operator: '"sourceEntityId"' }],
        maxBuffers: 160,
        maxBuffers100k: 200,
    },
    {
        name: "imports: a chunk's parents by name",
        // `ImportedEntityRepository.itemsOfImportByName` reads no guarded table; its runner calls it.
        // Since decision 840's index the planner ORs the keys on `ImportedEntity_tenantId_sourceKey_idx`
        // with the ids on the source-id index (22 buffers on the 10k seed, 82 on the import's own index before).
        methods: [],
        indexes: ['ImportedEntity_tenantId_sourceKey_idx'],
        maxBuffers: 165,
        maxBuffers100k: 200,
    },
    {
        name: 'imports: the staged walk',
        // `ImportStagedRepository.page` reads no guarded table; its runner calls it.
        methods: [],
        indexes: ['ImportStagedEntity_tenantId_workImportId_ordinal_key'],
        maxBuffers: 440,
        maxBuffers100k: 440,
    },
    {
        name: 'imports: staged rows by outcome',
        // `ImportStagedRepository.byOutcome` reads no guarded table; its runner calls it.
        methods: [],
        indexes: ['ImportStagedEntity_tenantId_workImportId_outcome_ordinal_idx'],
        maxBuffers: 200,
        maxBuffers100k: 250,
    },
    {
        name: "imports: the dry run's codes",
        // `ImportStagedRepository.codeCounts` reads no guarded table; its runner calls it.
        methods: [],
        indexes: [],
        noIndexBecause:
            "the count reads every staged row of one import, and on the seed the staged table holds four imports' copies (the recent and the stopped import of each workspace, 4,040 rows in 202 pages at 10k), so reading it whole and reading the import's quarter through ImportStagedEntity_tenantId_workImportId_ordinal_key cost about the same: of four fresh 10k seeds of the same code, one read it whole (202 buffers) and three took the index (69); a table of many imports' copies takes the index",
        maxBuffers: 400,
        maxBuffers100k: 1700,
    },
    {
        name: "imports: an item's imported changes",
        // `ImportedChangeRepository.forItem` and `ImportedEntityRepository.sourceOfItem` read no guarded table; its runner calls them.
        methods: [],
        indexes: ['ImportedChange_tenantId_workItemId_occurredAt_idx', 'ImportedEntity_tenantId_islestoneId_idx'],
        maxBuffers: 25,
        maxBuffers100k: 25,
    },
    {
        name: "imports: the palette's lookup by a source key",
        // `ImportedEntityRepository.itemIdBySourceKey` reads no guarded table; its runner calls it (decision 840).
        // On the text-only index of decision 803's kind, the kind and the undo filters on the rows it finds. Budgets
        // estimated (a key names a row or two at any size) until CI measures them, then they only go down.
        methods: [],
        indexes: ['ImportedEntity_tenantId_sourceKey_idx'],
        conditions: [{ index: 'ImportedEntity_tenantId_sourceKey_idx', operator: '"sourceKey"' }],
        maxBuffers: 20,
        maxBuffers100k: 20,
    },
    {
        name: "imports: the undo's walk",
        // `ImportedEntityRepository.firstWrittenBy` reads no guarded table; the items' states and their live children do.
        // The newest completed import's first page, the one an undo most often walks. Finding F4, fixed by decision
        // 803: with `entityKind` a filter, the import's index could not give its rows in id order, so the planner
        // walked the whole table's primary key (every workspace's rows, filtered). The text-only index gives the
        // import's rows in id order.
        methods: ['WorkItemRepository.importStates', 'WorkItemRepository.liveChildrenOf'],
        indexes: ['ImportedEntity_tenantId_firstImportId_id_idx', 'WorkItem_pkey|WorkItem_id_tenantId_key|WorkItem_tenantId_id_covering', 'WorkItem_tenantId_parentId_sortKey_idx'],
        conditions: [{ index: 'ImportedEntity_tenantId_firstImportId_id_idx', operator: '"firstImportId"' }],
        maxBuffers: 870,
        maxBuffers100k: 900,
    },
    // ── end of the 5.5a block ──
];

/**
 * Repository methods that read a guarded table and are not plan-checked,
 * each with its reason. A reason is a fact about the query's shape, never
 * "too hard to set up".
 */
export const PLAN_CHECK_EXEMPT: Readonly<Record<string, string>> = {
    'CommentEmailRepository.findInbound': 'one received reply by its unique svix-id or email id (the webhook\'s repeat check, 5.4d)',
    'CommentEmailRepository.getInbound': 'one received reply by primary key (the fetch job, 5.4d)',
    'CommentEmailRepository.processedByDedupeHash': "one received reply by the unique (tenantId, sourceDedupeHash), the message's hash (the job's one message, one comment, 5.4d)",
    'ChecklistRecordRepository.resultOf': 'one result by its unique key (a record and a check; the result write, 4.5b)',
    'ChecklistRecordRepository.resultById': 'one result by primary key (the evidence routes, 4.5b)',
    'ChecklistRecordRepository.evidenceProjectOf': 'one result by primary key, joined to its record and project (the evidence gate, 4.5b)',
    'ChecklistRecordRepository.lockEvidenceTarget': 'one result by primary key, then its record locked and its section read by primary keys (4.5b)',
    'FileRepository.workItemIsLive': 'one item by primary key (the file check\'s claim, 4.4a)',
    'FileRepository.pageIsLive': 'one page by primary key (the file check\'s claim, 4.4a)',
    'PageCommentRepository.isLive': "one comment by primary key, narrowed to its page (a read of one of a page comment's files, 4.4c)",
    'FileRepository.commentIsLive': 'one comment by primary key (the file check\'s claim, 4.4a)',
    'CalendarSyncRepository.connectedOfAssignees': 'the named items by primary key (at most 500, after a change to them), joined to their assignees\' calendar connections (3.3b)',
    'WorkItemRepository.findVisible': 'one item by primary key (the write gate)',
    'WorkItemRepository.findDeletedForRestore': 'one item by primary key',
    'WorkItemRepository.automationSnapshot': "one item by primary key with its project's key prefix and its state's name (the automation engine's snapshot, read once a rule, 5.1d)",
    'WorkItemRepository.namesForDeliveryIncludingDeleted': "one item by primary key, deleted or not, with its state's name and project's key prefix (a webhook delivery's names, read once per event, 5.2c)",
    'WorkItemRepository.lockForWrite': 'the given ids by primary key, locked in id order (decision 173)',
    'WorkItemRepository.lockParentForKeyShare': 'one row by primary key, read FOR KEY SHARE before a create names a person (issue #113)',
    'WorkItemRelationRepository.liveBlocksReach': 'a recursive walk of BLOCKS edges from one item, bounded by the reschedule cap (at most 100 items, decision 194) and read through the relation endpoint indexes (3.1c)',
    'WorkItemRepository.lockPurgeBatch': 'a purge batch\'s ids by primary key and the rows naming them as parent',
    'WorkItemRepository.listByIds': 'the given ids by primary key (a bounded bulk selection)',
    'WorkItemRepository.sortKeysOf': 'the given ids by primary key',
    'WorkItemRepository.deletedOutside': 'the given ids by primary key',
    'WorkItemRepository.recurrenceSource': 'one item by primary key',
    'WorkItemRepository.occurrenceExists': 'one row by the partial unique (recurrenceId, occurrenceOn)',
    'WorkItemRepository.listForFanOut': 'the given ids by primary key',
    'WorkItemRepository.findByNumber': 'one item by the unique (tenantId, projectId, number)',
    'WorkItemRepository.liveForDigest': 'the given ids by primary key',
    'WorkItemRelationRepository.visibleIds': 'the given ids by primary key',
    'CommentRepository.get': 'one comment by primary key',
    'CommentRepository.getWithBody': 'one comment by primary key',
    'ReviewRepository.lockItem': 'one item by primary key, locked',
    'ReviewRepository.lockItems': 'the given ids by primary key, locked in id order',
    'SearchVectorRepository.descriptionTexts': 'one rebuild page of ids by primary key',
    'SearchVectorRepository.commentTexts': 'one rebuild page of ids by primary key',
    'TimeEntryRepository.get': 'one time entry by primary key (the write gate of a change or a delete, 3.4b)',
    'WorkItemRepository.keyTitlesByIds': 'the given ids by primary key, as a sub-select\'s array so each is probed by its key: the analytics points\' keys and titles (at most 2,000, 3.6a) and the time export\'s items (at most 50,000, issue #166; the time export\'s check reads the entries, and the statements suite counts this read once)',
    'TimeEntryRepository.anyInProject': "an existence probe, one row, on TimeEntry_tenantId_projectId_workDate_idx (the purge's choice of a tombstone, issue #117)",
    // ── Pages (4.1a) ──
    'PageRepository.getAny': 'one page by primary key (the gate of every page read and write)',
    'PageContentRepository.canvasKindOf': "one page by primary key: a canvas's kind, read by the store path before it projects (4.6a)",
    'PageRepository.lockForWrite': 'the given ids by primary key, locked in id order (decision 173)',
    'PageRepository.siblingKeys': 'at most two named siblings by primary key (a placement)',
    'PageRepository.neighbourKey': 'one row: the nearest live sibling key of one parent, on Page_live_project_tree or Page_live_workspace_tree',
    'PageRepository.keyTaken': 'an existence probe, one row, among one parent\'s live children (a restore\'s placement)',
    'PageRepository.ofDeletion': 'one delete group by Page_tenantId_deletionId_idx (a restore), at most PAGE_SUBTREE_CAP',
    'PageRepository.purgeableGroups': "the nightly purge's deleted pages of one workspace past the window, grouped by delete group, at most ten groups",
    'PageRepository.idsOfGroups': "the nightly purge's named delete groups by Page_tenantId_deletionId_idx",
    'PageRepository.siblingGroupsNeedingRebalance': "the nightly rebalance's probe for a key past 64 characters in one workspace's pages (no index serves length()), at most 500 groups",
    'PageRepository.siblingsInOrder': "the nightly rebalance's one sibling group in order, deleted rows included, on Page_tenantId_projectId_parentId_sortKey_idx",
    // ── end of the 4.1a pages exemptions ──
    // ── 4.1b collaboration ──
    'PageRepository.idsInProject': "one project's live page ids after its archive, delete or restore (the collaboration server's scope notices, 4.1b), on Page_live_project_tree, at most NOTICE_BATCH_MAX",
    // ── end of the 4.1b exemptions ──
    // ── 4.1d page comments ──
    'PageCommentRepository.get': 'one comment by primary key, narrowed to its page (a write re-reads the row it changed)',
    'PageCommentRepository.lock': 'one comment by primary key, narrowed to its page, locked FOR UPDATE (a reply locks its root; an edit, delete or resolution the comment)',
    'PageCommentRepository.liveReplyIds': "one root's live replies on Comment_tenantId_parentCommentId_idx, at most PAGE_COMMENT_REPLIES_MAX + 1",
    // ── end of the 4.1d exemptions ──
    // ── 4.1f search over pages ──
    'PageSearchVectorRepository.commentTexts': 'one rebuild page of page comment ids by primary key',
    // ── end of the 4.1f exemptions ──
    // ── 4.1g rich text in work items ──
    'ItemTextConversionRepository.descriptions': "one conversion page's locked items by primary key (at most CONVERSION_PAGE_SIZE), their stored text",
    'ItemTextConversionRepository.lockComments': "one conversion page's comments by primary key (at most CONVERSION_PAGE_SIZE), locked in id order",
    'ItemTextConversionRepository.writeDescriptions': "one conversion page's locked items by primary key, written conditionally on their stored ciphertext",
    'ItemTextConversionRepository.writeComments': "one conversion page's locked comments by primary key, written conditionally on their stored ciphertext",
    // ── end of the 4.1g exemptions ──
    // ── 4.4b attachments (the Attachment table joined the guarded set with 4.4b's list reads) ──
    'ChecklistRecordRepository.generatedPdfsOf': "one record's PDFs on Attachment_tenantId_checklistRecordId_idx: at most two exist, the first and its one re-render, read at most 10 (the PDF job and its send, 4.5c)",
    'FileRepository.recordPdf': "one record's live PDF on the partial unique Attachment_one_live_generated_per_record (a completed record's view, 4.5c)",
    'FileRepository.livePagePdf': "one electrical design canvas's live pack PDF on the partial unique Attachment_one_live_generated_per_page (the panel's read and the filing's replacement, 4.6g)",
    'FileRepository.pageUnderlayFiles': "one electrical design canvas's underlays' files by primary key, narrowed to the page's live EMBEDDED attachments, at most EMBEDDED_PER_PAGE (the pack's render and print view, and the PDF's stale note, 4.6g, owner decision 593)",
    'ChecklistRecordRepository.pdfSweepPage':
        "the PDF sweep across workspaces, outside row-level security (the plan checks run under it): each half on its own partial index (ChecklistRecord_pdf_sweep, Attachment_generated_pdfs) over a day and an hour, at most PDF_SWEEP_PAGE rows each, each probing one record's PDFs on Attachment_tenantId_checklistRecordId_idx (4.5c)",
    'ChecklistRecordRepository.sendWithoutPdfPage':
        "the sweep's sends without the PDF across workspaces, outside row-level security (the plan checks run under it): on the partial ChecklistRecord_pdf_sweep over a week, at most PDF_SWEEP_PAGE rows, each probing one record's PDFs on Attachment_tenantId_checklistRecordId_idx and its send on AuditLog_tenantId_entityId_createdAt_idx (4.5c, owner decision 554)",
    'FileRepository.listRequestAttachments': "one intake request's files on Attachment_tenantId_intakeRequestId_idx, at most ATTACHMENTS_PER_PARENT (the request's Attachments section and the copy on accept or merge, 4.4d; the scale seed holds no intake email, so a plan check would read nothing)",
    'FileRepository.countRequestAttachments': "one intake request's live files on Attachment_tenantId_intakeRequestId_idx (the cap on a request and the copy's room, 4.4d)",
    'FileRepository.attachmentsOfFile': "one stored file's attachments on Attachment_tenantId_storedFileId_idx, at most FILE_SWEEP_PAGE (the check's outcome, 4.4a)",
    'FileRepository.checkFollowUp': "one stored file's live attachments and uploads on their (tenantId, storedFileId) indexes, at most FILE_SWEEP_PAGE each (the held-file bell, 4.4b)",
    'FileRepository.countItemAttachments': "one item's live listed attachments on Attachment_tenantId_workItemId_createdAt_idx and its uploads in flight, counted (at most ATTACHMENTS_PER_PARENT) when an upload starts",
    'FileRepository.deleteAttachmentsOfFile': "one stored file's attachments on Attachment_tenantId_storedFileId_idx (a held file's removal, 4.4a)",
    'FileRepository.deleteAttachmentsOfFiles': "a page of removed stored files' attachments on Attachment_tenantId_storedFileId_idx, returning their items for the change notices (4.4a's removal, 4.4b's notices)",
    'FileRepository.deleteUnattachedFile': 'one stored file by primary key, probed for an attachment on Attachment_tenantId_storedFileId_idx',
    'FileRepository.deleteUnattachedFiles': "one locked purge page's stored files by primary key, each probed on Attachment_tenantId_storedFileId_idx",
    'FileRepository.findAttachment': 'one attachment by primary key (a read, a removal or a download re-reads it)',
    'FileRepository.lockAttachment': 'one attachment by primary key, locked FOR UPDATE (a removal)',
    // ── end of the 4.4b exemptions ──
};

/** A query's buffer budget at a shape: 10k and 100k are judged, any other shape is reported only (`null`). */
export function bufferBudgetAt(q: PlanCheckedQuery, shape: string): number | null {
    if (shape === '10k') return q.maxBuffers;
    if (shape === '100k') return q.maxBuffers100k;
    return null;
}
