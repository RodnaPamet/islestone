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
        ];
        for (const [actionType, actionConfig] of configs) {
            const d = draftFromRule(rule({ actionType, actionConfig }));
            expect([actionType, actionConfigOf(d)]).toEqual([actionType, parseActionConfig(actionType, actionConfig)!.config]);
        }
    });
});

describe("the form's own checks", () => {
    it('asks for a name, a trigger and an action that parses', () => {
        expect(draftProblems(emptyDraft())).toEqual(['name', 'trigger', 'action']);
    });

    it('refuses conditions, item actions and item roles on a trigger with no item', () => {
        const d: RuleDraft = { ...emptyDraft(), name: 'x', triggerEvent: 'CYCLE_COMPLETED', conditions: { priority: ['HIGH'] }, actionType: 'ASSIGN', assign: { kind: 'creator', userId: '' } };
        expect(draftProblems(d)).toEqual(['conditionsNeedItem', 'actionNeedsItem']);
        const notify: RuleDraft = { ...emptyDraft(), name: 'x', triggerEvent: 'CYCLE_COMPLETED', notify: { words: 'Done', userIds: [], recipientListIds: [], roles: ['ASSIGNEE'] } };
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
        const draft = draftFromTemplate(tpl, words!);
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
