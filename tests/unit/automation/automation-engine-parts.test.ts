/**
 * The automation engine's pure parts (sub-phase 5.1a; docs/porting/maps/5.1.md):
 * the trigger filter, the action configurations, the keys an execution holds
 * (decision 617), the person predicate and the audit stamp, the cascade mark
 * (decision 621), a refusal's code (decision 623), the placeholders and the
 * save's cycle check. The database paths are `tests/integration/automations.test.ts`.
 */
import { chainMarkFor, stampAutomationEvent } from '@/app-layer/automation/automation-bus';
import { AUTOMATION_ACTION_KEYS, AUTOMATION_READ_KEYS, actionKeysFor, permissionsHolding } from '@/app-layer/automation/automation-context';
import { saveKeysFor } from '@/lib/automation/action-keys';
import { refusalCode, renderPlaceholders } from '@/app-layer/automation/action-executor';
import { eventFromPayload, itemIdOfEvent } from '@/app-layer/automation/engine';
import { AUTOMATION_EVENT_FIELDS } from '@/app-layer/automation/event-fields';
import { AUTOMATION_EVENT_NAMES, RESERVED_AUTOMATION_EVENTS, isKnownAutomationEvent } from '@/app-layer/automation/events';
import { fieldsOfFilter, matchesFilter } from '@/app-layer/automation/filters';
import { withAutomationStamp } from '@/app-layer/events/audit';
import { actsAsPerson } from '@/app-layer/policies/person-only.policies';
import { AUTOMATION_ACTION_TYPES, AutomationSettingsSchema, CreateAutomationRuleSchema, parseActionConfig } from '@/app-layer/schemas/automation.schemas';
import { chainWouldCycle } from '@/app-layer/usecases/automation-rule';
import { AppError, ConflictError, badRequest, forbidden, notFound } from '@/lib/errors/types';

import { makeRequestContext } from '../../helpers/make-context';

const mark = { ruleId: 'r1', executionId: 'e1', rootExecutionId: 'root', depth: 2 };

describe('the trigger filter', () => {
    const data = { toStateId: 's2', added: ['l1', 'l2'], minutes: 30, done: true };

    it('matches every operator, nested groups and no filter at all', () => {
        expect(matchesFilter(data, null)).toBe(true);
        expect(matchesFilter(data, { logic: 'AND', conditions: [{ field: 'toStateId', operator: 'eq', value: 's2' }] })).toBe(true);
        expect(matchesFilter(data, { logic: 'AND', conditions: [{ field: 'toStateId', operator: 'neq', value: 's2' }] })).toBe(false);
        expect(matchesFilter(data, { logic: 'AND', conditions: [{ field: 'toStateId', operator: 'in', value: ['s1', 's2'] }] })).toBe(true);
        expect(matchesFilter(data, { logic: 'AND', conditions: [{ field: 'toStateId', operator: 'not_in', value: ['s2'] }] })).toBe(false);
        expect(matchesFilter(data, { logic: 'AND', conditions: [{ field: 'added', operator: 'contains', value: 'l2' }] })).toBe(true);
        expect(matchesFilter(data, { logic: 'AND', conditions: [{ field: 'minutes', operator: 'gt', value: 29 }] })).toBe(true);
        expect(matchesFilter(data, { logic: 'AND', conditions: [{ field: 'minutes', operator: 'lt', value: '30' }] })).toBe(false);
        expect(matchesFilter(data, { logic: 'AND', conditions: [{ field: 'done', operator: 'eq', value: 'true' }] })).toBe(true);
        expect(
            matchesFilter(data, {
                logic: 'OR',
                conditions: [
                    { field: 'toStateId', operator: 'eq', value: 'nope' },
                    { logic: 'AND', conditions: [{ field: 'added', operator: 'contains', value: 'l1' }, { field: 'done', operator: 'eq', value: true }] },
                ],
            }),
        ).toBe(true);
    });

    it('a field the event does not carry, or a malformed filter, never matches', () => {
        expect(matchesFilter(data, { logic: 'AND', conditions: [{ field: 'title', operator: 'neq', value: 'x' }] })).toBe(false);
        expect(matchesFilter(data, { conditions: [] })).toBe(false);
        expect(fieldsOfFilter({ logic: 'AND', conditions: [{ field: 'a', operator: 'eq', value: 1 }, { logic: 'OR', conditions: [{ field: 'b', operator: 'eq', value: 1 }] }] })).toEqual(['a', 'b']);
    });

    it('every catalogue event names its filterable fields, ids and enums only, never a title or text', () => {
        for (const name of AUTOMATION_EVENT_NAMES) {
            const fields = AUTOMATION_EVENT_FIELDS[name];
            expect(fields.length).toBeGreaterThan(0);
            expect(fields.filter((f) => /title|name|body|description|text|words/i.test(f))).toEqual([]);
        }
        for (const reserved of Object.keys(RESERVED_AUTOMATION_EVENTS)) expect(isKnownAutomationEvent(reserved)).toBe(false);
    });

    it('holds no chat message event: decision 713 removed the reserved name, and no rule fires on a chat message', () => {
        expect(Object.keys(RESERVED_AUTOMATION_EVENTS).sort()).toEqual(['BRANCH_LINKED', 'PULL_REQUEST_MERGED', 'PULL_REQUEST_OPENED']);
        expect(isKnownAutomationEvent('CHAT_MESSAGE_RECEIVED')).toBe(false);
        expect(AUTOMATION_EVENT_NAMES.filter((n) => n.startsWith('CHAT_'))).toEqual([]);
    });
});

describe('the action configurations', () => {
    it('parse strictly, and refuse a configuration of another type', () => {
        expect(parseActionConfig('NOTIFY', { words: 'Hi', roles: ['ASSIGNEE'] })).toMatchObject({ actionType: 'NOTIFY', config: { userIds: [], recipientListIds: [] } });
        expect(parseActionConfig('NOTIFY', { words: 'Hi' })).toBeNull();
        expect(parseActionConfig('NOTIFY', { words: 'Hi', roles: ['ASSIGNEE'], extra: 1 })).toBeNull();
        // 5.4b (C13): chat channels count as a target; at most five, each once.
        expect(parseActionConfig('NOTIFY', { words: 'Hi', chatChannelIds: ['c1'] })).toMatchObject({ actionType: 'NOTIFY', config: { userIds: [], roles: [], chatChannelIds: ['c1'] } });
        expect(parseActionConfig('NOTIFY', { words: 'Hi', roles: ['ASSIGNEE'] })).toMatchObject({ config: { chatChannelIds: [] } });
        expect(parseActionConfig('NOTIFY', { words: 'Hi', chatChannelIds: [] })).toBeNull();
        expect(parseActionConfig('NOTIFY', { words: 'Hi', chatChannelIds: ['c1', 'c1'] })).toBeNull();
        expect(parseActionConfig('NOTIFY', { words: 'Hi', chatChannelIds: ['a', 'b', 'c', 'd', 'e', 'f'] })).toBeNull();
        expect(parseActionConfig('SET_FIELD', { field: 'dueDate', value: { date: '2027-01-01', offsetDays: 1 } })).toBeNull();
        expect(parseActionConfig('SET_FIELD', { field: 'dueDate', value: { offsetDays: -3 } })).not.toBeNull();
        expect(parseActionConfig('CREATE_WORK_ITEM', { projectId: 'p', title: 'x' })).toBeNull();
        expect(parseActionConfig('ASSIGN', { assignee: { kind: 'creator' } })).not.toBeNull();
        // 5.1d: a webhook names one configured webhook and nothing else (decision 659: no URL, no secret).
        expect(parseActionConfig('WEBHOOK', {})).toBeNull();
        expect(parseActionConfig('WEBHOOK', { webhookId: 'w1' })).toEqual({ actionType: 'WEBHOOK', config: { webhookId: 'w1' } });
        expect(parseActionConfig('WEBHOOK', { webhookId: 'w1', url: 'https://example.com' })).toBeNull();
        // 5.1d: a review step names its reviewers (decision 627); one with nobody does not parse.
        expect(parseActionConfig('ADD_REVIEW_STEP', { name: 'Finance', mode: 'ALL', dueInWorkingDays: 3 })).toBeNull();
        expect(parseActionConfig('ADD_REVIEW_STEP', { name: 'Finance', mode: 'ANY', dueInWorkingDays: 3, recipientListIds: ['l1'] })).toMatchObject({ actionType: 'ADD_REVIEW_STEP', config: { memberIds: [], recipientListIds: ['l1'] } });
        expect(parseActionConfig('ADD_REVIEW_STEP', { name: 'Finance', mode: 'ALL', dueInWorkingDays: 0, memberIds: ['u1'] })).toBeNull();
        expect(AUTOMATION_ACTION_TYPES).toEqual(['NOTIFY', 'CREATE_WORK_ITEM', 'SET_FIELD', 'ASSIGN', 'ADD_COMMENT', 'ADD_REVIEW_STEP', 'WEBHOOK']);
    });

    it('a rule names a savable status only, and the limits stay within the deployment’s', () => {
        expect(CreateAutomationRuleSchema.safeParse({ name: 'x', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'NOTIFY', actionConfig: {}, status: 'ARCHIVED' }).success).toBe(false);
        expect(AutomationSettingsSchema.safeParse({ workspaceHourlyLimit: 5001, ruleHourlyLimit: 1 }).success).toBe(false);
        expect(AutomationSettingsSchema.safeParse({ workspaceHourlyLimit: 5000, ruleHourlyLimit: 501 }).success).toBe(false);
        expect(AutomationSettingsSchema.safeParse({ workspaceHourlyLimit: 10, ruleHourlyLimit: 5 }).success).toBe(true);
    });
});

describe('the keys an execution holds (decision 617)', () => {
    it('are the reads and the action’s own keys, nothing else', () => {
        const set = permissionsHolding([...AUTOMATION_READ_KEYS, ...actionKeysFor({ actionType: 'SET_FIELD', config: { field: 'state', stateId: 's' } })]);
        expect(set.work_items.view).toBe(true);
        expect(set.work_items.edit).toBe(true);
        expect(set.work_items.delete).toBe(false);
        expect(set.work_items.assign).toBe(false);
        expect(set.admin.manage).toBe(false);
        expect(set.automations.manage).toBe(false);
        expect(actionKeysFor({ actionType: 'SET_FIELD', config: { field: 'goal', goalId: 'g' } })).toEqual(['work_items.edit', 'goals.view']);
        expect(actionKeysFor({ actionType: 'NOTIFY', config: { words: 'x', userIds: [], recipientListIds: [], roles: ['ASSIGNEE'], chatChannelIds: [] } })).toEqual([]);
        // 5.4b: a post to a chat channel needs no key to run; the saver is asked `integrations.manage` (C14).
        expect(actionKeysFor({ actionType: 'NOTIFY', config: { words: 'x', userIds: [], recipientListIds: [], roles: [], chatChannelIds: ['c1'] } })).toEqual([]);
        expect(saveKeysFor({ actionType: 'NOTIFY', config: { words: 'x', userIds: [], recipientListIds: [], roles: [], chatChannelIds: ['c1'] } })).toEqual(['integrations.manage']);
        expect(saveKeysFor({ actionType: 'NOTIFY', config: { words: 'x', userIds: ['u1'], recipientListIds: [], roles: [], chatChannelIds: [] } })).toEqual([]);
        expect(Object.keys(AUTOMATION_ACTION_KEYS).sort()).toEqual([...AUTOMATION_ACTION_TYPES].sort());
    });
});

describe('a person, and the audit stamp', () => {
    it('an automation, a job, an API key and the system user are never a person', () => {
        const person = makeRequestContext('OWNER', { userId: 'u1' });
        expect(actsAsPerson(person)).toBe(true);
        expect(actsAsPerson({ ...person, automation: mark })).toBe(false);
        expect(actsAsPerson({ ...person, actorType: 'AUTOMATION' })).toBe(false);
        expect(actsAsPerson({ ...person, actorType: 'JOB' })).toBe(false);
        expect(actsAsPerson({ ...person, apiKeyId: 'k' })).toBe(false);
        expect(actsAsPerson({ ...person, userId: 'sys_t1' })).toBe(false);
    });

    it('an execution’s entries say via, the rule and the execution; a person’s are unchanged', () => {
        const details = { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated' };
        expect(withAutomationStamp({ automation: mark }, details)).toEqual({ ...details, via: 'automation', ruleId: 'r1', executionId: 'e1' });
        expect(withAutomationStamp({ automation: mark }, undefined)).toEqual({ category: 'custom', via: 'automation', ruleId: 'r1', executionId: 'e1' });
        expect(withAutomationStamp({}, details)).toBe(details);
    });
});

describe('the cascade mark (decision 621)', () => {
    it('is one deeper under the execution, and absent for anything no rule started', () => {
        expect(chainMarkFor({})).toBeUndefined();
        expect(chainMarkFor({ automation: mark })).toEqual({ rootExecutionId: 'root', sourceExecutionId: 'e1', depth: 3 });
        const ctx = { ...makeRequestContext('MEMBER', { tenantId: 't1', userId: 'sys_t1' }), actorType: 'AUTOMATION' as const, automation: mark };
        const stamped = stampAutomationEvent(ctx, { event: 'WORK_ITEM_CREATED', tenantId: 'forged', entityType: 'WorkItem', entityId: 'w1', stableKey: 'k', data: { projectId: 'p' } } as never);
        expect(stamped).toMatchObject({ tenantId: 't1', actorType: 'AUTOMATION', actorUserId: 'sys_t1', data: { projectId: 'p', __automationChain: { depth: 3 } } });
    });

    it('a stored payload reads back without its mark, and names its item', () => {
        const back = eventFromPayload('t1', { event: 'COMMENT_ADDED', entityType: 'Comment', entityId: 'c1', stableKey: 'k', data: { workItemId: 'w1' } });
        expect(back).toMatchObject({ tenantId: 't1', entityId: 'c1' });
        expect(itemIdOfEvent(back!)).toBe('w1');
        expect(eventFromPayload('t1', { event: 'COMMENT_ADDED' })).toBeNull();
        expect(itemIdOfEvent({ ...back!, event: 'CYCLE_COMPLETED' })).toBeNull();
    });
});

describe('a refusal’s code and the placeholders', () => {
    it('take the usecase’s own reason, else one by status', () => {
        expect(refusalCode(badRequest('x', { reason: 'START_AFTER_DUE' }))).toBe('START_AFTER_DUE');
        expect(refusalCode(forbidden('x'))).toBe('NOT_ALLOWED_FOR_AUTOMATION');
        expect(refusalCode(notFound('x'))).toBe('SETTING_GONE');
        expect(refusalCode(new ConflictError('x'))).toBe('CONFLICT');
        expect(refusalCode(badRequest('x', { reason: 'not a code' }))).toBe('REFUSED');
        expect(refusalCode(new AppError('x', 'X', 500))).toBe('ACTION_FAILED');
        expect(refusalCode(new Error('boom'))).toBe('ACTION_FAILED');
    });

    it('place the item’s key, title and state, and nothing without an item', () => {
        expect(renderPlaceholders('{key}: {title} ({state})', { key: 'ISL-1', title: 'T', stateName: 'Done' })).toBe('ISL-1: T (Done)');
        expect(renderPlaceholders('{key} x', null)).toBe(' x');
    });
});

describe('the save’s cycle check', () => {
    it('refuses a Next or Otherwise rule that leads back, and allows a chain that ends', () => {
        const edges = [
            { id: 'a', nextRuleId: 'b', elseRuleId: null },
            { id: 'b', nextRuleId: null, elseRuleId: 'c' },
            { id: 'c', nextRuleId: null, elseRuleId: null },
        ];
        expect(chainWouldCycle(edges, 'c', ['a'])).toBe(true);
        expect(chainWouldCycle(edges, 'a', ['c'])).toBe(false);
        expect(chainWouldCycle(edges, '__new__', ['a'])).toBe(false);
        expect(chainWouldCycle(edges, 'a', ['a'])).toBe(true);
    });
});
