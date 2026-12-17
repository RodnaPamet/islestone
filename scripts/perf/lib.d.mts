// Types for scripts/perf/lib.mjs, so TypeScript tests can import it (tsconfig
// has allowJs off). This file declares the module's exports and nothing
// else; the behaviour lives in the .mjs and tests/unit/perf/harness.test.ts.

export interface Summary {
    count: number;
    p50: number | null;
    p95: number | null;
    p99: number | null;
    min: number | null;
    max: number | null;
    mean: number | null;
}

export interface ShapeBudget {
    p50?: number;
    p95: number;
}

export interface ScenarioBudget {
    label: string;
    budgets: Record<string, ShapeBudget>;
    samples?: number;
    warmup?: number;
    enforced?: boolean;
    reportedBecause?: string;
    write?: boolean;
    knownFinding?: KnownFinding;
    answerKB?: AnswerSizeBudget;
}

/** An answer size budget in KB of 1,024 bytes (the timeline's: 3.1's raw, decision 420's gzipped). */
export interface AnswerSizeBudget {
    raw: number;
    gzip: number;
    why: string;
}

export interface AnswerSize {
    bytes: number;
    gzipBytes: number | null;
}

export interface KnownFinding {
    id: string;
    shapes: string[];
    why: string;
}

export interface Budgets {
    tolerance: number;
    reruns: number;
    samples: number;
    warmup: number;
    scenarios: Record<string, ScenarioBudget>;
    ratios?: Array<{ scenario: string; metric: 'p50' | 'p95'; max: number; why?: string }>;
    browser: { runs: number; scenarios: Record<string, { label: string; p95: number }> };
}

export interface Check {
    metric: 'p50' | 'p95' | 'answerKB.raw' | 'answerKB.gzip';
    measured: number | null;
    budget: number;
    limit: number;
    within: boolean;
    withinBudget: boolean;
}

export interface Verdict {
    checks: Check[];
    missed: boolean;
    blocking: boolean;
}

export interface Attempt {
    samples: number;
    warmup?: number;
    ok: number;
    statuses: Record<string, number>;
    problems?: string[];
    summary: Summary;
    verdict: Verdict | null;
    extra?: string;
    size?: AnswerSize | null;
}

export interface ScenarioResult {
    label: string;
    reportedBecause?: string;
    knownFinding?: KnownFinding;
    attempts: Attempt[];
}

export interface RatioResult {
    scenario: string;
    metric: 'p50' | 'p95';
    max: number;
    judged: boolean;
    now: number | null;
    then: number | null;
    ratio: number | null;
    limit: number;
    within: boolean;
}

export interface RunVerdict {
    failed: boolean;
    refused: Array<{ id: string; reasons: string[] }>;
    missed: Array<{ id: string; checks: Check[] }>;
    reported: Array<{ id: string; checks: Check[]; finding?: string }>;
    ratioMisses: RatioResult[];
    staleFindings: Array<{ id: string; finding: string }>;
}

export declare const SHAPES: readonly string[];
export declare function summarise(samples: number[]): Summary;
export interface Sample {
    ok: boolean;
    status: number | string;
    ms: number;
    problem: string | null;
    /** End the scenario here: a cause every later sample would wait on too. */
    stop?: boolean;
}
export interface ExecutionRow {
    id: string;
    ruleId: string;
    entityId: string;
    status: string;
    failureReason?: string | null;
}
export declare function automationSampleDone(rows: ExecutionRow[], scope: { itemId: string; ruleIds: string[]; seen: Set<string> }): { done: ExecutionRow[] | null; finished: number };
export declare const JOB_QUEUE_NAME: string;
export declare const AUTOMATION_JOB_NAMES: readonly string[];
export interface JobQueueLike {
    pause(): Promise<void>;
    resume(): Promise<void>;
    getActiveCount(): Promise<number>;
    getJobs(types: string[], start: number, end: number, asc: boolean): Promise<Array<{ name: string; remove(): Promise<void> } | undefined>>;
}
export declare function pauseJobQueue(queue: JobQueueLike, options: { sleep: (ms: number) => Promise<void>; now: () => number; waitMs?: number }): Promise<{ settled: boolean; active: number }>;
export declare function releaseJobQueue(queue: JobQueueLike, options?: { pageSize?: number }): Promise<{ removed: number }>;
export declare function takeSamples(
    runner: (run: number) => Promise<Sample>,
    counts: { samples: number; warmup: number },
): Promise<{ samples: number; warmup: number; ok: number; statuses: Record<string, number>; problems: string[]; times: number[]; stopped: boolean }>;
export declare function budgetProblems(budgets: unknown): string[];
export declare function refusalsOf(result: Pick<Attempt, 'ok' | 'samples' | 'statuses' | 'summary' | 'problems'>): string[];
export declare function knownFindingAt(scenario: ScenarioBudget, shape: string): KnownFinding | null;
export declare function judge(summary: Summary, scenario: ScenarioBudget, shape: string, tolerance: number, size?: AnswerSize | null): Verdict;
export declare function judgeRatios(
    current: Record<string, { summary?: Summary }>,
    baseline: Record<string, { summary?: Summary }>,
    ratios: NonNullable<Budgets['ratios']>,
    tolerance: number,
): RatioResult[];
export declare function verdictOf(input: { scenarios: Record<string, ScenarioResult>; ratios?: RatioResult[]; enforce: boolean }): RunVerdict;
export declare function renderMarkdown(summary: Record<string, unknown>): string;
export declare const TIMELINE_WIRE_FORMAT: string;
export declare function timelineAnswerCounts(answer: unknown): { problem: string } | { problem: null; rows: number; contextRows: number; edges: number };
