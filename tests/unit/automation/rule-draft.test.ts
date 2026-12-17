/**
 * The rule builder's draft (sub-phase 5.1b): a saved rule read into the form
 * and back into the body the 5.1a routes take, unchanged; every action the
 * form makes parses against the server's own schemas; an OR or nested filter
 * is kept as it is; the form's own refusals; the keys a saver lacks; the
 * template library's rules parse and use only emitted triggers.
 */
import { AUTOMATION_EVENTS, RESERVED_AUTOMATION_EVENTS } from '@/app-layer/automation/events';
import { CreateAutomationRuleSchema, parseActionConfig } from '@/app-layer/schemas/automation.schemas';
import {
    actionConfigOf,
    draftFromRule,
    draftKeys,
    draftProblems,
    draftToBody,
    emptyDraft,
    triggerHasItem,
    triggerRunsOnItem,
    type RuleDraft,
} from '@/lib/automation/rule-draft';
import { AUTOMATION_TEMPLATES, draftFromTemplate } from '@/lib/automation/templates';
import type { AutomationRuleData } from '@/lib/automation/types';

import fs from 'node:fs';
import path from 'node:path';

function rule(over: Partial<AutomationRuleData> = {}): AutomationRuleData {
    return {
        id: 'r1',
        projectId: 'p1',
        name: 'Escalate',
        description: 'When it moves to Done',
        status: 'ENABLED',
        held: null,
        triggerEvent: 'WORK_ITEM_STATE_CHANGED',
        triggerFilter: { logic: 'AND', conditions: [{ field: 'toCategory', operator: 'in', value: ['DONE', 'CANCELLED'] }] },
        conditions: { priority: ['HIGH'] },
        scheduleConfig: null,
        nextFireAt: null,
        actionType: 'SET_FIELD',
        actionConfig: { field: 'dueDate', value: { offsetDays: 3 } },
        nextRuleId: 'r2',
        elseRuleId: null,
        nextRuleDelayMinutes: 10,
        timeoutMinutes: 20,
        priority: 5,
        consecutiveFailures: 0,
        version: 4,
        lastExecutedAt: null,
        createdByUserId: 'u1',
        updatedByUserId: 'u1',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        ...over,
    };
}

describe('a saved rule through the form', () => {
    it('comes back as the same body', () => {
        const r = rule();
        const body = draftToBody(draftFromRule(r), { includeProject: true });
        expect(body).toEqual({
            name: 'Escalate',
            description: 'When it moves to Done',
            projectId: 'p1',
            triggerEvent: 'WORK_ITEM_STATE_CHANGED',
            triggerFilter: r.triggerFilter,
            conditions: { priority: ['HIGH'] },
            scheduleConfig: null,
            actionType: 'SET_FIELD',
            actionConfig: { field: 'dueDate', value: { offsetDays: 3 } },
            nextRuleId: 'r2',
            elseRuleId: null,
            nextRuleDelayMinutes: 10,
            timeoutMinutes: 20,
            priority: 5,
            status: 'ENABLED',
        });
        expect(CreateAutomationRuleSchema.safeParse(body).success).toBe(true);
    });

    it('never sends the project when a rule is changed (it cannot move)', () => {
        expect(draftToBody(draftFromRule(rule()), { includeProject: false })).not.toHaveProperty('projectId');
    });

    it('keeps an OR or nested filter it cannot show, unchanged', () => {
        const nested = { logic: 'OR', conditions: [{ field: 'priority', operator: 'eq', value: 'HIGH' }, { logic: 'AND', conditions: [] }] };
        const d = draftFromRule(rule({ triggerFilter: nested }));
        expect(d.filterKept).toEqual(nested);
        expect(d.filterRows).toEqual([]);
        expect(draftToBody(d, { includeProject: false }).triggerFilter).toBe(nested);
    });

    it('reads every action it writes', () => {
        const configs: Array<[AutomationRuleData['actionType'], unknown]> = [
            ['NOTIFY', { words: 'Hi {key}', userIds: ['u1'], recipientListIds: ['l1'], roles: ['ASSIGNEE', 'WATCHERS'] }],
            // 5.4b: a notice posted to chat channels, with or without people.
            ['NOTIFY', { words: 'Done: {key}', userIds: [], recipientListIds: [], roles: [], chatChannelIds: ['c1', 'c2'] }],
            ['CREATE_WORK_ITEM', { projectId: 'p1', typeId: 't1', title: 'Follow up {key}', priority: 'HIGH', labelIds: ['a'], dueInDays: 2, asSubItem: true }],
            ['CREATE_WORK_ITEM', { projectId: 'p1', templateId: 'tpl1' }],
            ['SET_FIELD', { field: 'state', stateId: 's1' }],
            ['SET_FIELD', { field: 'priority', priority: 'URGENT' }],
            ['SET_FIELD', { field: 'startDate', value: { date: '2026-12-24' } }],
            ['SET_FIELD', { field: 'dueDate', value: { date: null } }],
            ['SET_FIELD', { field: 'labels', add: ['a'], remove: ['b'] }],
            ['SET_FIELD', { field: 'cycle', cycleId: null }],
            ['SET_FIELD', { field: 'milestone', milestoneId: 'm1' }],
            ['SET_FIELD', { field: 'goal', goalId: 'g1' }],
            ['SET_FIELD', { field: 'waitingOn', userId: 'u2' }],
            ['SET_FIELD', { field: 'customField', fieldId: 'f1', value: ['o1', 'o2'] }],
            ['ASSIGN', { assignee: { kind: 'member', userId: 'u1' } }],
            ['ASSIGN', { assignee: { kind: 'creator' } }],
            ['ASSIGN', { assignee: { kind: 'nobody' } }],
            ['ADD_COMMENT', { body: 'Returned: {title}' }],
            // 5.1d.
            ['ADD_REVIEW_STEP', { name: 'Security review', mode: 'ANY', dueInWorkingDays: 2, memberIds: ['u1'], recipientListIds: ['l1'] }],
            ['WEBHOOK', { webhookId: 'w1' }],
        ];
        for (const [actionType, actionConfig] of configs) {
            const d = draftFromRule(rule({ actionType, actionConfig }));
            expect([actionType, actionConfigOf(d)]).toEqual([actionType, parseActionConfig(actionType, actionConfig)!.config]);
        }
    });
});

describe('a schedule through the form (5.1d)', () => {
    const schedules: Array<[string, unknown]> = [
        ['WORK_ITEM_DUE', { kind: 'DATE', offsetDays: -3 }],
        ['MILESTONE_DUE', { kind: 'DATE', offsetDays: 0 }],
        ['CYCLE_STARTED', { kind: 'DATE', offsetDays: 2 }],
        ['RULE_SCHEDULE_FIRED', { kind: 'RECURRING', frequency: 'DAILY', time: '09:00' }],
        ['RULE_SCHEDULE_FIRED', { kind: 'RECURRING', frequency: 'WORKING_DAYS', time: '23:45' }],
        ['RULE_SCHEDULE_FIRED', { kind: 'RECURRING', frequency: 'WEEKLY', time: '08:15', weekdays: [1, 3, 5] }],
        ['RULE_SCHEDULE_FIRED', { kind: 'RECURRING', frequency: 'MONTHLY', time: '00:00', dayOfMonth: 28 }],
        ['RULE_SCHEDULE_FIRED', { kind: 'RECURRING', frequency: 'MONTHLY', time: '18:30', dayOfMonth: 'LAST' }],
    ];

    it('comes back as the same schedule, in a body the server takes', () => {
        for (const [triggerEvent, scheduleConfig] of schedules) {
            const saved = rule({ projectId: null, triggerEvent, scheduleConfig: scheduleConfig as AutomationRuleData['scheduleConfig'], actionType: 'NOTIFY', actionConfig: { words: 'x', userIds: ['u1'] } });
            const body = draftToBody(draftFromRule(saved), { includeProject: true });
            expect(body.scheduleConfig).toEqual(scheduleConfig);
            expect(CreateAutomationRuleSchema.safeParse(body).success).toBe(true);
        }
    });

    it('sends no schedule for an event trigger, and asks for one a date trigger lacks', () => {
        expect(draftToBody(draftFromRule(rule()), { includeProject: true }).scheduleConfig).toBeNull();
        const base: RuleDraft = { ...emptyDraft(), name: 'x', triggerEvent: 'WORK_ITEM_DUE', actionType: 'ADD_COMMENT', comment: { body: 'Soon' } };
        expect(draftProblems({ ...base, schedule: { ...base.schedule, when: 'on', days: '' } })).toEqual([]);
        expect(draftProblems({ ...base, schedule: { ...base.schedule, when: 'before', days: '' } })).toEqual(['schedule']);
        expect(draftProblems({ ...base, schedule: { ...base.schedule, when: 'after', days: '0' } })).toEqual(['schedule']);
        expect(draftProblems({ ...base, schedule: { ...base.schedule, when: 'after', days: '366' } })).toEqual(['schedule']);
        expect(draftProblems({ ...base, schedule: { ...base.schedule, when: 'after', days: '365' } })).toEqual([]);
        const weekly: RuleDraft = { ...base, triggerEvent: 'RULE_SCHEDULE_FIRED', actionType: 'NOTIFY', notify: { words: 'x', userIds: ['u1'], recipientListIds: [], roles: [], chatChannelIds: [] } };
        expect(draftProblems({ ...weekly, schedule: { ...weekly.schedule, frequency: 'WEEKLY', weekdays: [] } })).toEqual(['schedule']);
    });

    it('refuses an item action on a recurring rule, which names no item', () => {
        const d: RuleDraft = { ...emptyDraft(), name: 'x', triggerEvent: 'RULE_SCHEDULE_FIRED', actionType: 'ADD_REVIEW_STEP', reviewStep: { name: 'Look', mode: 'ALL', dueInWorkingDays: '3', memberIds: ['u1'], recipientListIds: [] } };
        expect(draftProblems(d)).toEqual(['actionNeedsItem']);
    });

    it('names integrations.manage as a key of saving "Call webhook", never of running it', () => {
        const d = draftFromRule(rule({ actionType: 'WEBHOOK', actionConfig: { webhookId: 'w1' } }));
        expect(draftKeys(d, [])).toEqual({ needs: [], missing: ['integrations.manage'] });
        expect(draftKeys(d, ['integrations.manage']).missing).toEqual([]);
    });
});

describe("the form's own checks", () => {
    it('asks for a name, a trigger and an action that parses', () => {
        expect(draftProblems(emptyDraft())).toEqual(['name', 'trigger', 'action']);
    });

    it('refuses conditions, item actions and item roles on a trigger with no item', () => {
        const d: RuleDraft = { ...emptyDraft(), name: 'x', triggerEvent: 'CYCLE_COMPLETED', conditions: { priority: ['HIGH'] }, actionType: 'ASSIGN', assign: { kind: 'creator', userId: '' } };
        expect(draftProblems(d)).toEqual(['conditionsNeedItem', 'actionNeedsItem']);
        const notify: RuleDraft = { ...emptyDraft(), name: 'x', triggerEvent: 'CYCLE_COMPLETED', notify: { words: 'Done', userIds: [], recipientListIds: [], roles: ['ASSIGNEE'], chatChannelIds: [] } };
        expect(draftProblems(notify)).toEqual(['rolesNeedItem']);
    });

    it("names the keys the action needs that the saver lacks (decision 617)", () => {
        const d = draftFromRule(rule({ actionType: 'SET_FIELD', actionConfig: { field: 'goal', goalId: 'g1' } }));
        expect(draftKeys(d, ['work_items.edit'])).toEqual({ needs: ['work_items.edit', 'goals.view'], missing: ['goals.view'] });
        expect(draftKeys(d, ['work_items.edit', 'goals.view']).missing).toEqual([]);
        const notify = draftFromRule(rule({ actionType: 'NOTIFY', actionConfig: { words: 'x', roles: ['ASSIGNEE'] } }));
        expect(draftKeys(notify, []).needs).toEqual([]);
    });

    it('runs on an item only for a trigger about the item itself, and has an item for a comment or record', () => {
        expect(triggerRunsOnItem('WORK_ITEM_CREATED')).toBe(true);
        expect(triggerRunsOnItem('COMMENT_ADDED')).toBe(false);
        expect(triggerHasItem('COMMENT_ADDED')).toBe(true);
        expect(triggerHasItem('PAGE_EDITED')).toBe(false);
        expect(triggerHasItem('NOT_AN_EVENT')).toBe(false);
    });
});

describe('the template library', () => {
    const en = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../messages/en.json'), 'utf8')) as unknown;
    const items = (en as { automations: { templates: { items: Record<string, { name: string; description: string; text: string }> } } }).automations.templates.items;

    it.each(AUTOMATION_TEMPLATES.map((t) => [t.id, t] as const))('%s makes a rule the server takes, on an emitted trigger', (_id, tpl) => {
        const words = items[tpl.id];
        expect(words).toBeDefined();
        expect(tpl.triggerEvent in AUTOMATION_EVENTS).toBe(true);
        expect(Object.hasOwn(RESERVED_AUTOMATION_EVENTS, tpl.triggerEvent)).toBe(false);
        let draft = draftFromTemplate(tpl, words!);
        if (tpl.action.kind === 'notifyChannel') {
            // 5.4b: a channel template asks for a chat channel, and makes a rule the server takes once one is chosen.
            expect(draftProblems(draft)).toEqual(['action', 'chatChannel']);
            expect(draft.notify.words).toBe(words!.text);
            draft = { ...draft, notify: { ...draft.notify, chatChannelIds: ['channel-1'] } };
            expect(draftKeys(draft, []).missing).toEqual(['integrations.manage']);
        }
        expect(draftProblems(draft)).toEqual([]);
        const body = draftToBody(draft, { includeProject: true });
        expect(CreateAutomationRuleSchema.safeParse(body).success).toBe(true);
        expect(parseActionConfig(body.actionType, body.actionConfig)).not.toBeNull();
        expect(body.status).toBe('DRAFT');
    });

    it('has one set of words per template, and no more', () => {
        expect(Object.keys(items).sort()).toEqual(AUTOMATION_TEMPLATES.map((t) => t.id).sort());
    });
});
