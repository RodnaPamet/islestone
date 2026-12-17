/**
 * The rule builder's draft (sub-phase 5.1b; the map's "The builder"): what
 * the form holds, read from a saved rule and turned back into the body the
 * 5.1a routes take. Pure and client-safe; the server parses the body against
 * the same schemas (`automation.schemas.ts`), so nothing here is trusted.
 *
 * The trigger filter is edited as one AND group of conditions (field,
 * operator, value); a saved filter the form cannot show that way (an OR
 * group, a nested group) is kept as it is and shown as kept, never rewritten.
 *
 * Written fresh for Islestone; the source's `RuleBuilderModal` keeps its
 * draft in component state, this one is a module so it can be tested.
 */
import { actionKeysFor, saveKeysFor } from '@/lib/automation/action-keys';
import type { PermissionKey } from '@/lib/security/permission-key';
import {
    parseActionConfig,
    type AutomationActionConfig,
    type AutomationActionTypeName,
    type NOTIFY_ROLES,
    type WORK_ITEM_PRIORITIES,
} from '@/lib/automation/action-config';
import { AUTOMATION_EVENTS, type AutomationEventName } from '@/app-layer/automation/events';
import type { FilterOperator } from '@/app-layer/automation/filters';
import { RECURRING_FREQUENCIES, parseScheduleConfig, scheduleKindFor, type RecurringFrequency, type ScheduleConfig } from '@/lib/automation/schedule';

import { triggerHasItem } from './trigger-item';
import type { AutomationRuleData } from './types';

export type NotifyRole = (typeof NOTIFY_ROLES)[number];
export type Priority = (typeof WORK_ITEM_PRIORITIES)[number];

export interface FilterRow {
    field: string;
    operator: FilterOperator;
    /** As typed; a list operator takes values separated by commas. */
    value: string;
}

export type SetFieldName = 'state' | 'priority' | 'startDate' | 'dueDate' | 'labels' | 'cycle' | 'milestone' | 'goal' | 'waitingOn' | 'customField';

export interface DateDraft {
    mode: 'date' | 'offset' | 'clear';
    date: string;
    offsetDays: string;
}

/**
 * A rule's schedule as the form holds it (5.1d, decision 620): a date
 * trigger's days before, on or after the entity's date, or a recurring rule's
 * frequency, time, weekdays and day of the month.
 */
export interface ScheduleDraft {
    when: 'before' | 'on' | 'after';
    days: string;
    frequency: RecurringFrequency;
    time: string;
    weekdays: number[];
    dayOfMonth: string;
}

export interface RuleDraft {
    name: string;
    description: string;
    projectId: string | null;
    triggerEvent: AutomationEventName | '';
    filterRows: FilterRow[];
    /** A saved filter the form does not edit (an OR or nested group), sent back unchanged. */
    filterKept: unknown;
    conditions: Record<string, string[]>;
    schedule: ScheduleDraft;
    actionType: AutomationActionTypeName;
    /** 5.4b: `chatChannelIds`, the chat channels the notice is also posted to (C13). */
    notify: { words: string; userIds: string[]; recipientListIds: string[]; roles: NotifyRole[]; chatChannelIds: string[] };
    createItem: {
        projectId: string;
        templateId: string;
        typeId: string;
        title: string;
        stateId: string;
        priority: Priority | '';
        assigneeId: string;
        labelIds: string[];
        dueInDays: string;
        asSubItem: boolean;
    };
    setField: {
        field: SetFieldName;
        stateId: string;
        priority: Priority;
        date: DateDraft;
        add: string[];
        remove: string[];
        /** A cycle, milestone, goal or person; '' clears. */
        targetId: string;
        fieldId: string;
        /** A custom field's value, as the field's control holds it. */
        fieldValue: unknown;
    };
    assign: { kind: 'member' | 'creator' | 'nobody'; userId: string };
    comment: { body: string };
    reviewStep: { name: string; mode: 'ALL' | 'ANY'; dueInWorkingDays: string; memberIds: string[]; recipientListIds: string[] };
    webhook: { webhookId: string };
    /** 5.4b: the draft came from a template that posts to a chat channel, so it asks for one. */
    channelWanted?: boolean;
    nextRuleId: string;
    elseRuleId: string;
    nextRuleDelayMinutes: string;
    timeoutMinutes: string;
    priority: string;
    status: 'DRAFT' | 'ENABLED' | 'DISABLED';
}

const EMPTY_DATE: DateDraft = { mode: 'offset', date: '', offsetDays: '0' };
const EMPTY_SCHEDULE: ScheduleDraft = { when: 'before', days: '1', frequency: 'WEEKLY', time: '09:00', weekdays: [1], dayOfMonth: '1' };

export function emptyDraft(): RuleDraft {
    return {
        name: '',
        description: '',
        projectId: null,
        triggerEvent: '',
        filterRows: [],
        filterKept: null,
        conditions: {},
        schedule: { ...EMPTY_SCHEDULE, weekdays: [...EMPTY_SCHEDULE.weekdays] },
        actionType: 'NOTIFY',
        notify: { words: '', userIds: [], recipientListIds: [], roles: [], chatChannelIds: [] },
        createItem: { projectId: '', templateId: '', typeId: '', title: '', stateId: '', priority: '', assigneeId: '', labelIds: [], dueInDays: '', asSubItem: false },
        setField: { field: 'state', stateId: '', priority: 'MEDIUM', date: EMPTY_DATE, add: [], remove: [], targetId: '', fieldId: '', fieldValue: null },
        assign: { kind: 'member', userId: '' },
        comment: { body: '' },
        reviewStep: { name: '', mode: 'ALL', dueInWorkingDays: '3', memberIds: [], recipientListIds: [] },
        webhook: { webhookId: '' },
        nextRuleId: '',
        elseRuleId: '',
        nextRuleDelayMinutes: '0',
        timeoutMinutes: '',
        priority: '0',
        status: 'DRAFT',
    };
}

function isFlatAnd(filter: unknown): filter is { logic: 'AND'; conditions: Array<{ field: string; operator: FilterOperator; value: unknown }> } {
    if (!filter || typeof filter !== 'object') return false;
    const f = filter as { logic?: unknown; conditions?: unknown };
    return f.logic === 'AND' && Array.isArray(f.conditions) && f.conditions.every((c) => !!c && typeof c === 'object' && 'field' in c && 'operator' in c && !('logic' in c));
}

function valueText(v: unknown): string {
    if (Array.isArray(v)) return v.map(String).join(', ');
    return v === null || v === undefined ? '' : String(v);
}

function dateDraftOf(v: { date?: string | null; offsetDays?: number }): DateDraft {
    if (v.offsetDays !== undefined) return { mode: 'offset', date: '', offsetDays: String(v.offsetDays) };
    if (v.date === null) return { mode: 'clear', date: '', offsetDays: '0' };
    return { mode: 'date', date: v.date ?? '', offsetDays: '0' };
}

/** A saved rule as the form holds it. */
export function draftFromRule(rule: AutomationRuleData): RuleDraft {
    const d = emptyDraft();
    d.name = rule.name;
    d.description = rule.description ?? '';
    d.projectId = rule.projectId;
    d.triggerEvent = (rule.triggerEvent in AUTOMATION_EVENTS ? rule.triggerEvent : '') as AutomationEventName | '';
    if (rule.triggerFilter !== null && rule.triggerFilter !== undefined) {
        if (isFlatAnd(rule.triggerFilter)) d.filterRows = rule.triggerFilter.conditions.map((c) => ({ field: c.field, operator: c.operator, value: valueText(c.value) }));
        else d.filterKept = rule.triggerFilter;
    }
    if (rule.conditions && typeof rule.conditions === 'object') {
        for (const [k, v] of Object.entries(rule.conditions as Record<string, unknown>)) if (Array.isArray(v)) d.conditions[k] = v.map(String);
    }
    if (rule.scheduleConfig) applySchedule(d, rule.scheduleConfig);
    d.actionType = rule.actionType;
    const action = parseActionConfig(rule.actionType, rule.actionConfig);
    if (action) applyAction(d, action);
    d.nextRuleId = rule.nextRuleId ?? '';
    d.elseRuleId = rule.elseRuleId ?? '';
    d.nextRuleDelayMinutes = String(rule.nextRuleDelayMinutes);
    d.timeoutMinutes = rule.timeoutMinutes === null ? '' : String(rule.timeoutMinutes);
    d.priority = String(rule.priority);
    d.status = rule.status === 'ENABLED' ? 'ENABLED' : rule.status === 'DISABLED' ? 'DISABLED' : 'DRAFT';
    return d;
}

function applySchedule(d: RuleDraft, schedule: ScheduleConfig): void {
    if (schedule.kind === 'DATE') {
        const n = schedule.offsetDays;
        d.schedule = { ...d.schedule, when: n < 0 ? 'before' : n === 0 ? 'on' : 'after', days: String(Math.abs(n) || 1) };
        return;
    }
    d.schedule = {
        ...d.schedule,
        frequency: schedule.frequency,
        time: schedule.time,
        weekdays: schedule.weekdays ? [...schedule.weekdays] : d.schedule.weekdays,
        dayOfMonth: schedule.dayOfMonth === undefined ? d.schedule.dayOfMonth : String(schedule.dayOfMonth),
    };
}

/** The schedule the server takes for the draft's trigger: `null` for an event trigger (5.1d). */
export function scheduleConfigOf(d: RuleDraft): ScheduleConfig | null {
    const kind = d.triggerEvent ? scheduleKindFor(d.triggerEvent) : null;
    if (kind === 'DATE') {
        const days = Math.abs(intOr(d.schedule.days, 0));
        return { kind: 'DATE', offsetDays: d.schedule.when === 'on' ? 0 : d.schedule.when === 'before' ? -days : days };
    }
    if (kind === 'RECURRING') {
        const s = d.schedule;
        const frequency = RECURRING_FREQUENCIES.includes(s.frequency) ? s.frequency : 'DAILY';
        return {
            kind: 'RECURRING',
            frequency,
            time: s.time,
            ...(frequency === 'WEEKLY' ? { weekdays: [...new Set(s.weekdays)].sort((a, b) => a - b) } : {}),
            ...(frequency === 'MONTHLY' ? { dayOfMonth: s.dayOfMonth === 'LAST' ? ('LAST' as const) : intOr(s.dayOfMonth, 1) } : {}),
        };
    }
    return null;
}

function applyAction(d: RuleDraft, action: AutomationActionConfig): void {
    switch (action.actionType) {
        case 'NOTIFY':
            d.notify = {
                words: action.config.words,
                userIds: [...action.config.userIds],
                recipientListIds: [...action.config.recipientListIds],
                roles: [...action.config.roles],
                chatChannelIds: [...action.config.chatChannelIds],
            };
            return;
        case 'CREATE_WORK_ITEM': {
            const c = action.config;
            d.createItem = {
                projectId: c.projectId,
                templateId: c.templateId ?? '',
                typeId: c.typeId ?? '',
                title: c.title ?? '',
                stateId: c.stateId ?? '',
                priority: c.priority ?? '',
                assigneeId: c.assigneeId ?? '',
                labelIds: [...(c.labelIds ?? [])],
                dueInDays: c.dueInDays === undefined ? '' : String(c.dueInDays),
                asSubItem: c.asSubItem === true,
            };
            return;
        }
        case 'SET_FIELD': {
            const c = action.config;
            const s = { ...d.setField, field: c.field as SetFieldName };
            if (c.field === 'state') s.stateId = c.stateId;
            else if (c.field === 'priority') s.priority = c.priority;
            else if (c.field === 'startDate' || c.field === 'dueDate') s.date = dateDraftOf(c.value);
            else if (c.field === 'labels') {
                s.add = [...c.add];
                s.remove = [...c.remove];
            } else if (c.field === 'cycle') s.targetId = c.cycleId ?? '';
            else if (c.field === 'milestone') s.targetId = c.milestoneId ?? '';
            else if (c.field === 'goal') s.targetId = c.goalId ?? '';
            else if (c.field === 'waitingOn') s.targetId = c.userId ?? '';
            else if (c.field === 'customField') {
                s.fieldId = c.fieldId;
                s.fieldValue = c.value ?? null;
            }
            d.setField = s;
            return;
        }
        case 'ASSIGN':
            d.assign = action.config.assignee.kind === 'member' ? { kind: 'member', userId: action.config.assignee.userId } : { kind: action.config.assignee.kind, userId: '' };
            return;
        case 'ADD_COMMENT':
            d.comment = { body: action.config.body };
            return;
        case 'ADD_REVIEW_STEP': {
            const c = action.config;
            d.reviewStep = { name: c.name, mode: c.mode, dueInWorkingDays: String(c.dueInWorkingDays), memberIds: [...c.memberIds], recipientListIds: [...c.recipientListIds] };
            return;
        }
        case 'WEBHOOK':
            d.webhook = { webhookId: action.config.webhookId };
            return;
    }
}

const LIST_OPERATORS: readonly FilterOperator[] = ['in', 'not_in'];

function filterValue(row: FilterRow): string | number | boolean | string[] {
    const raw = row.value.trim();
    if (LIST_OPERATORS.includes(row.operator)) return raw.split(',').map((v) => v.trim()).filter((v) => v.length > 0);
    if (row.operator === 'gt' || row.operator === 'lt') {
        const n = Number(raw);
        return Number.isNaN(n) ? raw : n;
    }
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return raw;
}

function intOr(raw: string, fallback: number): number {
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isNaN(n) ? fallback : n;
}

function dateTarget(d: DateDraft): { date?: string | null; offsetDays?: number } {
    if (d.mode === 'clear') return { date: null };
    if (d.mode === 'date') return { date: d.date };
    return { offsetDays: intOr(d.offsetDays, 0) };
}

/** The action's configuration as the server takes it. */
export function actionConfigOf(d: RuleDraft): unknown {
    switch (d.actionType) {
        case 'NOTIFY':
            return {
                words: d.notify.words.trim(),
                userIds: d.notify.userIds,
                recipientListIds: d.notify.recipientListIds,
                roles: d.notify.roles,
                // 5.4b (C13).
                chatChannelIds: d.notify.chatChannelIds,
            };
        case 'CREATE_WORK_ITEM': {
            const c = d.createItem;
            return {
                projectId: c.projectId,
                ...(c.templateId ? { templateId: c.templateId } : {}),
                ...(c.typeId ? { typeId: c.typeId } : {}),
                ...(c.title.trim() ? { title: c.title.trim() } : {}),
                ...(c.stateId ? { stateId: c.stateId } : {}),
                ...(c.priority ? { priority: c.priority } : {}),
                ...(c.assigneeId ? { assigneeId: c.assigneeId } : {}),
                ...(c.labelIds.length > 0 ? { labelIds: c.labelIds } : {}),
                ...(c.dueInDays.trim() ? { dueInDays: intOr(c.dueInDays, 0) } : {}),
                ...(c.asSubItem ? { asSubItem: true } : {}),
            };
        }
        case 'SET_FIELD': {
            const s = d.setField;
            const target = s.targetId || null;
            switch (s.field) {
                case 'state':
                    return { field: 'state', stateId: s.stateId };
                case 'priority':
                    return { field: 'priority', priority: s.priority };
                case 'startDate':
                case 'dueDate':
                    return { field: s.field, value: dateTarget(s.date) };
                case 'labels':
                    return { field: 'labels', add: s.add, remove: s.remove };
                case 'cycle':
                    return { field: 'cycle', cycleId: target };
                case 'milestone':
                    return { field: 'milestone', milestoneId: target };
                case 'goal':
                    return { field: 'goal', goalId: target };
                case 'waitingOn':
                    return { field: 'waitingOn', userId: target };
                case 'customField':
                    return { field: 'customField', fieldId: s.fieldId, value: s.fieldValue ?? null };
            }
            return null;
        }
        case 'ASSIGN':
            return { assignee: d.assign.kind === 'member' ? { kind: 'member', userId: d.assign.userId } : { kind: d.assign.kind } };
        case 'ADD_COMMENT':
            return { body: d.comment.body.trim() };
        case 'ADD_REVIEW_STEP': {
            const r = d.reviewStep;
            return { name: r.name.trim(), mode: r.mode, dueInWorkingDays: intOr(r.dueInWorkingDays, 0), memberIds: r.memberIds, recipientListIds: r.recipientListIds };
        }
        case 'WEBHOOK':
            return { webhookId: d.webhook.webhookId };
    }
}

/** The parsed action, or null while the form does not yet make one. */
export function draftAction(d: RuleDraft): AutomationActionConfig | null {
    return parseActionConfig(d.actionType, actionConfigOf(d));
}

/**
 * The keys the rule's action will act with (decision 617), and those the saver
 * lacks: the action's own, and for "Call webhook" `integrations.manage`, asked
 * of the saver only (5.1d).
 */
export function draftKeys(d: RuleDraft, held: readonly PermissionKey[]): { needs: PermissionKey[]; missing: PermissionKey[] } {
    const action = draftAction(d);
    const needs = action ? actionKeysFor(action) : [];
    const asked = action ? saveKeysFor(action) : [];
    return { needs, missing: asked.filter((k) => !held.includes(k)) };
}

export { triggerHasItem, triggerRunsOnItem } from './trigger-item';

/** The body the create and change routes take. `projectId` is fixed once a rule exists. */
export function draftToBody(d: RuleDraft, opts: { includeProject: boolean }) {
    const rows = d.filterRows.filter((r) => r.field.trim().length > 0);
    const triggerFilter = d.filterKept ?? (rows.length > 0 ? { logic: 'AND' as const, conditions: rows.map((r) => ({ field: r.field.trim(), operator: r.operator, value: filterValue(r) })) } : null);
    const conditions = Object.fromEntries(Object.entries(d.conditions).filter(([, v]) => v.length > 0));
    const timeout = d.timeoutMinutes.trim();
    return {
        name: d.name.trim(),
        description: d.description.trim() ? d.description.trim() : null,
        ...(opts.includeProject ? { projectId: d.projectId } : {}),
        triggerEvent: d.triggerEvent,
        triggerFilter,
        conditions: Object.keys(conditions).length > 0 ? conditions : null,
        scheduleConfig: scheduleConfigOf(d),
        actionType: d.actionType,
        actionConfig: actionConfigOf(d),
        nextRuleId: d.nextRuleId || null,
        elseRuleId: d.elseRuleId || null,
        nextRuleDelayMinutes: intOr(d.nextRuleDelayMinutes, 0),
        timeoutMinutes: timeout ? intOr(timeout, 15) : null,
        priority: intOr(d.priority, 0),
        status: d.status,
    };
}

/** Days before or after a date, left empty or 0: never read as "on the day". */
function missingDays(d: RuleDraft): boolean {
    return scheduleKindFor(d.triggerEvent) === 'DATE' && d.schedule.when !== 'on' && intOr(d.schedule.days, 0) < 1;
}

/** What stops the form from saving, by its message key under `automations.builder.problems`. */
export function draftProblems(d: RuleDraft): string[] {
    const out: string[] = [];
    if (!d.name.trim()) out.push('name');
    if (!d.triggerEvent) out.push('trigger');
    if (!draftAction(d)) out.push('action');
    if (d.triggerEvent && scheduleKindFor(d.triggerEvent) !== null && (!parseScheduleConfig(scheduleConfigOf(d)) || missingDays(d))) out.push('schedule');
    if (!triggerHasItem(d.triggerEvent) && d.triggerEvent) {
        if (Object.values(d.conditions).some((v) => v.length > 0)) out.push('conditionsNeedItem');
        if (d.actionType === 'SET_FIELD' || d.actionType === 'ASSIGN' || d.actionType === 'ADD_COMMENT' || d.actionType === 'ADD_REVIEW_STEP') out.push('actionNeedsItem');
        if (d.actionType === 'NOTIFY' && d.notify.roles.length > 0) out.push('rolesNeedItem');
    }
    // 5.4b: a template that posts to a chat channel starts with none chosen.
    if (d.actionType === 'NOTIFY' && d.notify.chatChannelIds.length === 0 && d.channelWanted) out.push('chatChannel');
    return out;
}
