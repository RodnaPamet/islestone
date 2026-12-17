/**
 * The template library (sub-phase 5.1b; the map's "The UI"): rules a person
 * starts from. A template fills the builder; the person completes it and
 * saves it as Draft or On through the rules route, so a template is never a
 * rule of its own and nothing is created by choosing one. Each uses only
 * emitted triggers (never a reserved name) and recipients by role, so it
 * needs no id a workspace may lack, but for the two channel templates (5.4b),
 * whose draft asks for a chat channel; a unit test parses every template's
 * action against the server's schemas (a channel template's once a channel is
 * chosen).
 *
 * Adapted from inflect-compliance's `src/data/automation-templates/index.ts`
 * (BUSL-1.1, PROVENANCE.md): the idea of a typed catalogue with a category,
 * a name and a description by message key; the templates themselves are
 * Islestone's (work items, reviews and checklist records, not risks or
 * controls).
 */
import type { AutomationActionTypeName } from '@/app-layer/schemas/automation.schemas';
import type { AutomationEventName } from '@/app-layer/automation/events';
import type { FilterOperator } from '@/app-layer/automation/filters';

import { draftFromRule, type RuleDraft } from './rule-draft';

export type AutomationTemplateCategory = 'notices' | 'channels' | 'assignment' | 'reviews' | 'checklists';

export interface AutomationTemplate {
    id: string;
    category: AutomationTemplateCategory;
    triggerEvent: AutomationEventName;
    filter: Array<{ field: string; operator: FilterOperator; value: string }>;
    conditions: Record<string, string[]>;
    actionType: AutomationActionTypeName;
    /** The action's configuration; `textKey` names the words or body under `automations.templates.<id>.text`. */
    action:
        | { kind: 'notify'; roles: Array<'ASSIGNEE' | 'WAITING_ON' | 'WATCHERS' | 'CREATOR'> }
        /** 5.4b (C13): a post to a chat channel the person chooses (the draft asks for one). */
        | { kind: 'notifyChannel' }
        | { kind: 'assign'; assignee: 'creator' }
        | { kind: 'comment' };
}

export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
    {
        id: 'commentToAssignee',
        category: 'notices',
        triggerEvent: 'COMMENT_ADDED',
        filter: [],
        conditions: {},
        actionType: 'NOTIFY',
        action: { kind: 'notify', roles: ['ASSIGNEE'] },
    },
    {
        id: 'cancelledToWatchers',
        category: 'notices',
        triggerEvent: 'WORK_ITEM_STATE_CHANGED',
        filter: [{ field: 'toCategory', operator: 'eq', value: 'CANCELLED' }],
        conditions: {},
        actionType: 'NOTIFY',
        action: { kind: 'notify', roles: ['WATCHERS', 'CREATOR'] },
    },
    {
        id: 'urgentToAssignee',
        category: 'notices',
        triggerEvent: 'WORK_ITEM_CREATED',
        filter: [{ field: 'priority', operator: 'eq', value: 'URGENT' }],
        conditions: {},
        actionType: 'NOTIFY',
        action: { kind: 'notify', roles: ['ASSIGNEE', 'WATCHERS'] },
    },
    // 5.4b (C13): the two channel templates, each asking for a channel; never created for anyone.
    {
        id: 'newItemsToChannel',
        category: 'channels',
        triggerEvent: 'WORK_ITEM_CREATED',
        filter: [],
        conditions: {},
        actionType: 'NOTIFY',
        action: { kind: 'notifyChannel' },
    },
    {
        id: 'doneToChannel',
        category: 'channels',
        triggerEvent: 'WORK_ITEM_STATE_CHANGED',
        filter: [{ field: 'toCategory', operator: 'eq', value: 'DONE' }],
        conditions: {},
        actionType: 'NOTIFY',
        action: { kind: 'notifyChannel' },
    },
    {
        id: 'unassignedToCreator',
        category: 'assignment',
        triggerEvent: 'WORK_ITEM_CREATED',
        filter: [],
        conditions: { assigneeId: ['none'] },
        actionType: 'ASSIGN',
        action: { kind: 'assign', assignee: 'creator' },
    },
    {
        id: 'reviewReturnedComment',
        category: 'reviews',
        triggerEvent: 'REVIEW_ROUND_RETURNED',
        filter: [],
        conditions: {},
        actionType: 'ADD_COMMENT',
        action: { kind: 'comment' },
    },
    {
        id: 'failedCheckComment',
        category: 'checklists',
        triggerEvent: 'CHECK_RESULT_RECORDED',
        filter: [{ field: 'result', operator: 'eq', value: 'FAILED' }],
        conditions: {},
        actionType: 'ADD_COMMENT',
        action: { kind: 'comment' },
    },
];

export const AUTOMATION_TEMPLATE_CATEGORIES: readonly AutomationTemplateCategory[] = ['notices', 'channels', 'assignment', 'reviews', 'checklists'];

/** The action's configuration with the template's words (`text`, already translated). */
export function templateActionConfig(tpl: AutomationTemplate, text: string): unknown {
    switch (tpl.action.kind) {
        case 'notify':
            return { words: text, userIds: [], recipientListIds: [], roles: tpl.action.roles };
        case 'notifyChannel':
            return { words: text, userIds: [], recipientListIds: [], roles: [], chatChannelIds: [] };
        case 'assign':
            return { assignee: { kind: tpl.action.assignee } };
        case 'comment':
            return { body: text };
    }
}

/** The builder's draft a template starts: Draft status, workspace scope, the template's words. */
export function draftFromTemplate(tpl: AutomationTemplate, texts: { name: string; description: string; text: string }): RuleDraft {
    const now = new Date(0).toISOString();
    const draft = draftFromRule({
        id: '',
        projectId: null,
        name: texts.name,
        description: texts.description,
        status: 'DRAFT',
        held: null,
        triggerEvent: tpl.triggerEvent,
        triggerFilter: tpl.filter.length > 0 ? { logic: 'AND', conditions: tpl.filter } : null,
        conditions: Object.keys(tpl.conditions).length > 0 ? tpl.conditions : null,
        scheduleConfig: null,
        nextFireAt: null,
        actionType: tpl.actionType,
        actionConfig: templateActionConfig(tpl, texts.text),
        nextRuleId: null,
        elseRuleId: null,
        nextRuleDelayMinutes: 0,
        timeoutMinutes: null,
        priority: 0,
        consecutiveFailures: 0,
        version: 1,
        lastExecutedAt: null,
        createdByUserId: '',
        updatedByUserId: '',
        createdAt: now,
        updatedAt: now,
    });
    if (tpl.action.kind === 'notifyChannel') {
        // Its action parses only once a channel is chosen, so its words are placed here.
        draft.notify = { ...draft.notify, words: texts.text };
        draft.channelWanted = true;
    }
    return draft;
}
