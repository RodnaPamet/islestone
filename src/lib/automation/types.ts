/**
 * What the Automations page reads (sub-phase 5.1b; docs/porting/maps/5.1.md,
 * "The UI"): the shapes the rules, executions, analytics and test routes
 * answer, and the paths they answer at. Client-safe: the usecases' answers
 * are these types (`AutomationRuleDto` is `AutomationRuleData`), so the page
 * and the routes cannot drift apart.
 *
 * Written fresh for Islestone.
 */
import type { PermissionKey } from '@/lib/security/permission-key';
import type { AutomationActionTypeName } from '@/lib/automation/action-config';
import type { ScheduleConfig } from '@/lib/automation/schedule';

export type AutomationRuleStatusName = 'DRAFT' | 'ENABLED' | 'DISABLED' | 'ARCHIVED';
export type AutomationExecutionStatusName = 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'SKIPPED' | 'CANCELLED' | 'TIMED_OUT';

/** A rule as the API answers it (its configuration decrypted for a reader of automations). */
export interface AutomationRuleData {
    id: string;
    projectId: string | null;
    name: string;
    description: string | null;
    status: AutomationRuleStatusName;
    held: { at: string; reason: string } | null;
    triggerEvent: string;
    triggerFilter: unknown;
    conditions: unknown;
    /** 5.1d: a date trigger's offset or a recurring schedule; null for an event trigger. */
    scheduleConfig: ScheduleConfig | null;
    /** 5.1d: an On recurring rule's next fire (ISO), else null. */
    nextFireAt: string | null;
    actionType: AutomationActionTypeName;
    actionConfig: unknown;
    nextRuleId: string | null;
    elseRuleId: string | null;
    nextRuleDelayMinutes: number;
    timeoutMinutes: number | null;
    priority: number;
    consecutiveFailures: number;
    version: number;
    lastExecutedAt: string | null;
    createdByUserId: string;
    updatedByUserId: string;
    createdAt: string;
    updatedAt: string;
}

/** One execution as the log answers it: ids, enums and codes, never content. */
export interface AutomationExecutionData {
    id: string;
    ruleId: string;
    ruleVersion: number;
    triggerEvent: string;
    entityType: string;
    entityId: string;
    rootExecutionId: string | null;
    sourceExecutionId: string | null;
    depth: number;
    triggeredBy: string;
    triggeredByUserId: string | null;
    status: AutomationExecutionStatusName;
    failureReason: string | null;
    failureDetail: string | null;
    outcome: unknown;
    payload: unknown;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
}

export interface AutomationExecutionPage {
    items: AutomationExecutionData[];
    nextCursor: string | null;
}

/** The Analytics tab (the source's analytics read, on Islestone's executions). */
export interface AutomationAnalyticsData {
    windowDays: number;
    totalRules: number;
    enabledRules: number;
    heldRules: number;
    /** One row per day (UTC) that had executions, oldest first. */
    executions: Array<{ date: string; succeeded: number; failed: number; skipped: number; other: number }>;
    /** The rules run most in the window, at most ten. */
    topRules: Array<{ ruleId: string; name: string | null; count: number; failed: number; successRate: number | null }>;
    /** The rules whose finished executions took longest on average, at most five. */
    slowestRules: Array<{ ruleId: string; name: string | null; averageMs: number; finished: number }>;
    /** The commonest refusal and failure codes in the window, at most ten. */
    reasons: Array<{ code: string; count: number }>;
    totalExecutions: number;
    /** Succeeded and Failed: the rates' one denominator. */
    finishedExecutions: number;
    /** Percentages over finished executions only; `null` when none finished. */
    successRate: number | null;
    failureRate: number | null;
    /** More executions than the read takes: every figure counts the newest only. */
    truncated: boolean;
}

/** "Test" (5.1b): what the rule would do, writing nothing. */
export interface AutomationDryRunData {
    /** The trigger's filter over the sample event: `null` without a sample. */
    trigger: { sample: 'execution' | 'none'; executionId: string | null; matches: boolean | null };
    /** The item tested, when the rule's trigger is about one and one was named or sampled. */
    item: { id: string; key: string; title: string } | null;
    /** The item conditions: `null` when the rule has none, or no item was tested. */
    conditions: { met: boolean } | null;
    /** A project rule, and an item of another project. */
    outOfScope: boolean;
    /** Whether the rule would act, from the verdicts above and its switch. */
    wouldAct: boolean;
    /** Why it would not, when it would not: one code. */
    reason: 'OFF' | 'HELD' | 'FILTER_NOT_MATCHED' | 'CONDITIONS_NOT_MET' | 'OUT_OF_SCOPE' | 'ITEM_NOT_FOUND' | null;
}

/** What the Automations page offers its viewer, asked on the server (`automationPageAffordances`). */
export interface AutomationPageAffordances {
    view: boolean;
    manage: boolean;
    /** The keys an action may need that the viewer holds (decision 617): the builder offers an action only when its keys are here. */
    heldKeys: PermissionKey[];
}

// ─── Paths (tenant-relative) ─────────────────────────────────────────

export const AUTOMATION_PATHS = {
    rules: '/automation-rules',
    rule: (id: string) => `/automation-rules/${encodeURIComponent(id)}`,
    ruleExecutions: (id: string, limit = 20) => `/automation-rules/${encodeURIComponent(id)}/executions?limit=${limit}`,
    dryRun: (id: string) => `/automation-rules/${encodeURIComponent(id)}/dry-run`,
    reTrigger: (id: string) => `/automation-rules/${encodeURIComponent(id)}/re-trigger`,
    executions: '/automation-executions',
    execution: (id: string) => `/automation-executions/${encodeURIComponent(id)}`,
    executionsOfRoot: (rootId: string) => `/automation-executions?rootExecutionId=${encodeURIComponent(rootId)}&limit=100`,
    analytics: (days: number) => `/automation-analytics?days=${days}`,
    settings: '/automation-settings',
} as const;

/** The Automations area's pages, relative to `/t/<slug>`. */
export const AUTOMATION_PAGES = {
    rules: '/automations',
    rule: (id: string) => `/automations?rule=${encodeURIComponent(id)}`,
    executions: '/automations/executions',
    execution: (id: string) => `/automations/executions?execution=${encodeURIComponent(id)}`,
    analytics: '/automations/analytics',
} as const;

/** The windows the Analytics tab offers, in days. */
export const AUTOMATION_ANALYTICS_WINDOWS = [7, 30, 90] as const;
