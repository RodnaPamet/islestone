/**
 * A rule's configuration in words (sub-phase 5.1b; the map's "The rule's
 * sheet"): the trigger, its filter, the conditions and the action, as a
 * person reads them. Pure: the translator and the names come in, so a unit
 * test reads every sentence.
 *
 * Written fresh for Islestone.
 */
import { parseActionConfig } from '@/lib/automation/action-config';
import { AUTOMATION_EVENTS } from '@/app-layer/automation/events';

import type { AutomationRuleData } from '@/lib/automation/types';

export type Translate = (key: string, values?: Record<string, string | number>) => string;

/** Names by id, for whatever the rule names; an unknown id reads `unknown`. */
export interface RuleNames {
    project: (id: string) => string | undefined;
    state: (id: string) => string | undefined;
    label: (id: string) => string | undefined;
    type: (id: string) => string | undefined;
    cycle: (id: string) => string | undefined;
    milestone: (id: string) => string | undefined;
    goal: (id: string) => string | undefined;
    person: (id: string) => string | undefined;
    list: (id: string) => string | undefined;
    rule: (id: string) => string | undefined;
    /** 5.1d: a webhook's name, for a reader who may read webhooks; otherwise none. */
    webhook: (id: string) => string | undefined;
    /** 5.4b: a chat channel's name, for a reader who may read the channels; otherwise none. */
    chatChannel: (id: string) => string | undefined;
}

function named(t: Translate, name: string | undefined): string {
    return name ?? t('words.unknown');
}

/** The trigger's label ("When a work item's state changes"). */
export function triggerWords(t: Translate, event: string): string {
    return event in AUTOMATION_EVENTS ? t(`events.${event}`) : event;
}

/** The trigger filter's conditions, one sentence each ("toCategory is DONE"); an OR or nested group is named as such. */
export function filterWords(t: Translate, filter: unknown): string[] {
    if (filter === null || filter === undefined) return [];
    if (!filter || typeof filter !== 'object') return [t('words.filterUnreadable')];
    const f = filter as { logic?: unknown; conditions?: unknown };
    if (!Array.isArray(f.conditions)) return [t('words.filterUnreadable')];
    if (f.logic !== 'AND' || f.conditions.some((c) => c && typeof c === 'object' && 'logic' in c)) return [t('words.filterGroup', { count: f.conditions.length })];
    return f.conditions.map((c) => {
        const cond = c as { field: string; operator: string; value: unknown };
        const value = Array.isArray(cond.value) ? cond.value.join(', ') : String(cond.value);
        return t('words.filterCondition', { field: cond.field, operator: t(`operators.${cond.operator}`), value });
    });
}

/** How many conditions on the item the rule has. */
export function conditionCount(conditions: unknown): number {
    if (!conditions || typeof conditions !== 'object') return 0;
    return Object.values(conditions as Record<string, unknown>).filter((v) => Array.isArray(v) && v.length > 0).length;
}

/** The action in one sentence ("Notify the assignee and 2 people"). */
export function actionWords(t: Translate, rule: Pick<AutomationRuleData, 'actionType' | 'actionConfig'>, names: RuleNames): string {
    const action = parseActionConfig(rule.actionType, rule.actionConfig);
    if (!action) return t('words.actionUnreadable');
    switch (action.actionType) {
        case 'NOTIFY': {
            const c = action.config;
            const who = [
                ...c.roles.map((r) => t(`roles.${r}`)),
                ...c.userIds.map((id) => named(t, names.person(id))),
                ...c.recipientListIds.map((id) => named(t, names.list(id))),
            ];
            // 5.4b: the chat channels it posts to, by name for a reader of them.
            const channels = c.chatChannelIds.map((id) => {
                const name = names.chatChannel(id);
                return name ? `#${name}` : t('words.aChatChannel');
            });
            if (channels.length === 0) return t('words.notify', { who: who.join(', ') });
            return who.length > 0 ? t('words.notifyChannels', { who: who.join(', '), channels: channels.join(', ') }) : t('words.postToChannels', { channels: channels.join(', ') });
        }
        case 'CREATE_WORK_ITEM': {
            const c = action.config;
            return c.templateId
                ? t('words.createFromTemplate', { project: named(t, names.project(c.projectId)) })
                : t('words.createItem', { title: c.title ?? '', project: named(t, names.project(c.projectId)) });
        }
        case 'SET_FIELD': {
            const c = action.config;
            switch (c.field) {
                case 'state':
                    return t('words.setState', { name: named(t, names.state(c.stateId)) });
                case 'priority':
                    return t('words.setPriority', { name: t(`priorities.${c.priority}`) });
                case 'startDate':
                case 'dueDate': {
                    const field = t(`setFields.${c.field}`);
                    if (c.value.offsetDays !== undefined) return t('words.setDateOffset', { field, days: c.value.offsetDays });
                    return c.value.date ? t('words.setDate', { field, date: c.value.date }) : t('words.clearField', { field });
                }
                case 'labels':
                    return t('words.setLabels', {
                        add: c.add.map((id) => named(t, names.label(id))).join(', ') || '—',
                        remove: c.remove.map((id) => named(t, names.label(id))).join(', ') || '—',
                    });
                case 'cycle':
                    return c.cycleId ? t('words.setTo', { field: t('setFields.cycle'), name: named(t, names.cycle(c.cycleId)) }) : t('words.clearField', { field: t('setFields.cycle') });
                case 'milestone':
                    return c.milestoneId
                        ? t('words.setTo', { field: t('setFields.milestone'), name: named(t, names.milestone(c.milestoneId)) })
                        : t('words.clearField', { field: t('setFields.milestone') });
                case 'goal':
                    return c.goalId ? t('words.setTo', { field: t('setFields.goal'), name: named(t, names.goal(c.goalId)) }) : t('words.clearField', { field: t('setFields.goal') });
                case 'waitingOn':
                    return c.userId ? t('words.setTo', { field: t('setFields.waitingOn'), name: named(t, names.person(c.userId)) }) : t('words.clearField', { field: t('setFields.waitingOn') });
                case 'customField':
                    return t('words.setCustomField');
            }
            return t('words.actionUnreadable');
        }
        case 'ASSIGN': {
            const a = action.config.assignee;
            if (a.kind === 'member') return t('words.assignTo', { name: named(t, names.person(a.userId)) });
            return a.kind === 'creator' ? t('words.assignCreator') : t('words.unassign');
        }
        case 'ADD_COMMENT':
            return t('words.addComment');
        case 'ADD_REVIEW_STEP': {
            const c = action.config;
            const who = [...c.memberIds.map((id) => named(t, names.person(id))), ...c.recipientListIds.map((id) => named(t, names.list(id)))];
            return t('words.addReviewStep', { name: c.name, who: who.join(', '), days: c.dueInWorkingDays });
        }
        case 'WEBHOOK':
            return t('words.callWebhook', { name: names.webhook(action.config.webhookId) ?? t('words.aWebhook') });
    }
}

/**
 * The rule's schedule in one sentence (5.1d): "3 days before", "on the day",
 * "every working day at 09:00", "on Monday and Friday at 08:30", "on day 1 of
 * the month at 09:00"; `null` for an event trigger.
 */
export function scheduleWords(t: Translate, rule: Pick<AutomationRuleData, 'scheduleConfig'>): string | null {
    const s = rule.scheduleConfig;
    if (!s) return null;
    if (s.kind === 'DATE') {
        if (s.offsetDays === 0) return t('schedule.words.onTheDay');
        return s.offsetDays < 0 ? t('schedule.words.daysBefore', { days: -s.offsetDays }) : t('schedule.words.daysAfter', { days: s.offsetDays });
    }
    switch (s.frequency) {
        case 'DAILY':
            return t('schedule.words.daily', { time: s.time });
        case 'WORKING_DAYS':
            return t('schedule.words.workingDays', { time: s.time });
        case 'WEEKLY':
            return t('schedule.words.weekly', { days: (s.weekdays ?? []).map((d) => t(`schedule.weekdays.${d}`)).join(', '), time: s.time });
        case 'MONTHLY':
            return s.dayOfMonth === 'LAST' ? t('schedule.words.monthlyLast', { time: s.time }) : t('schedule.words.monthly', { day: s.dayOfMonth ?? 1, time: s.time });
    }
}

/** The status a person reads: On hold wins over On (a held rule runs nothing). */
export function statusKey(rule: Pick<AutomationRuleData, 'status' | 'held'>): 'held' | 'DRAFT' | 'ENABLED' | 'DISABLED' | 'ARCHIVED' {
    return rule.held ? 'held' : rule.status;
}
