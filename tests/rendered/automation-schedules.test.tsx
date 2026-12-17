/** @jest-environment jsdom */

/**
 * Schedules in the rule builder and the rule's sheet (sub-phase 5.1d): a
 * recurring rule's schedule fields and the body they save, a date trigger's
 * days before or after, the schedule refused while its days are missing, and
 * the sheet naming the schedule in words with its next fire. Queries by role
 * and label; jest-axe on the builder and the sheet.
 */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/automations',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { RuleBuilderModal } from '@/components/automations/builder/RuleBuilderModal';
import { RuleSheet } from '@/components/automations/RuleSheet';
import { draftToBody, emptyDraft, type RuleDraft } from '@/lib/automation/rule-draft';
import type { AutomationPageAffordances, AutomationRuleData } from '@/lib/automation/types';

import { installFetch, MEMBERS, renderWorkspace } from '../helpers/work-items-harness';

const HELD_KEYS = ['work_items.view', 'projects.view', 'work_items.edit', 'work_items.comment', 'work_items.create', 'integrations.manage'] as const;
const MANAGE: AutomationPageAffordances = { view: true, manage: true, heldKeys: [...HELD_KEYS] };

const RECURRING: AutomationRuleData = {
    id: 'rule-r',
    projectId: null,
    name: 'Monday reminder',
    description: null,
    status: 'ENABLED',
    held: null,
    triggerEvent: 'RULE_SCHEDULE_FIRED',
    triggerFilter: null,
    conditions: null,
    scheduleConfig: { kind: 'RECURRING', frequency: 'WEEKLY', time: '08:45', weekdays: [1, 5] },
    nextFireAt: '2027-01-04T08:45:00.000Z',
    actionType: 'NOTIFY',
    actionConfig: { words: 'Plan the week', userIds: [MEMBERS[0]!.id], recipientListIds: [], roles: [] },
    nextRuleId: null,
    elseRuleId: null,
    nextRuleDelayMinutes: 0,
    timeoutMinutes: null,
    priority: 0,
    consecutiveFailures: 0,
    version: 2,
    lastExecutedAt: null,
    createdByUserId: 'u-ada',
    updatedByUserId: 'u-ada',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
};
const DUE: AutomationRuleData = {
    ...RECURRING,
    id: 'rule-d',
    name: 'Before it is due',
    triggerEvent: 'WORK_ITEM_DUE',
    scheduleConfig: { kind: 'DATE', offsetDays: -3 },
    nextFireAt: null,
    actionType: 'ADD_COMMENT',
    actionConfig: { body: 'Due soon.' },
};

const routes = () => ({
    'GET /automation-rules': { body: { items: [RECURRING, DUE] } },
    'GET /automation-rules/rule-r': { body: RECURRING },
    'GET /automation-rules/rule-d': { body: DUE },
    'GET /automation-rules/rule-r/executions': { body: { items: [], nextCursor: null } },
    'GET /automation-rules/rule-d/executions': { body: { items: [], nextCursor: null } },
    'GET /recipient-lists': { body: [] },
    'GET /webhooks': { body: { items: [] } },
    'GET /users/assignable': { body: MEMBERS },
});

function recurringDraft(): RuleDraft {
    const d = emptyDraft();
    return {
        ...d,
        name: 'Monday and Friday',
        triggerEvent: 'RULE_SCHEDULE_FIRED',
        schedule: { ...d.schedule, frequency: 'WEEKLY', time: '08:45', weekdays: [1, 5] },
        actionType: 'NOTIFY',
        notify: { words: 'Plan the week', userIds: [MEMBERS[0]!.id], recipientListIds: [], roles: [], chatChannelIds: [] },
    };
}

function dateDraft(): RuleDraft {
    const d = emptyDraft();
    return {
        ...d,
        name: 'Before it is due',
        triggerEvent: 'WORK_ITEM_DUE',
        schedule: { ...d.schedule, when: 'before', days: '' },
        actionType: 'ADD_COMMENT',
        comment: { body: 'Due soon.' },
    };
}

describe('the builder’s schedule', () => {
    it('shows a recurring rule’s schedule and saves it, with no axe violations', async () => {
        const created = { ...RECURRING, id: 'rule-9' };
        const { calls } = installFetch({ ...routes(), 'POST /automation-rules': { status: 201, body: created } });
        const onSaved = jest.fn();
        const draft = recurringDraft();
        const { baseElement } = renderWorkspace(<RuleBuilderModal target={{ mode: 'create', draft }} rules={[]} heldKeys={[...HELD_KEYS]} onClose={jest.fn()} onSaved={onSaved} />);
        expect(await screen.findByRole('group', { name: 'Schedule' })).toBeInTheDocument();
        expect(screen.getByText(/At most once a day/)).toBeInTheDocument();
        expect(screen.getByText(/working calendar's time zone/)).toBeInTheDocument();
        expect(await axe(baseElement)).toHaveNoViolations();
        fireEvent.click(screen.getByRole('button', { name: 'Create' }));
        await waitFor(() => expect(onSaved).toHaveBeenCalledWith(created));
        const post = calls.find((c) => c.method === 'POST')!;
        expect(post.body).toEqual(draftToBody(draft, { includeProject: true }));
        expect((post.body as { scheduleConfig: unknown }).scheduleConfig).toEqual({ kind: 'RECURRING', frequency: 'WEEKLY', time: '08:45', weekdays: [1, 5] });
    });

    it('needs a date trigger’s days before it saves, and saves them as an offset', async () => {
        const { calls } = installFetch({ ...routes(), 'POST /automation-rules': { status: 201, body: DUE } });
        const onSaved = jest.fn();
        renderWorkspace(<RuleBuilderModal target={{ mode: 'create', draft: dateDraft() }} rules={[]} heldKeys={[...HELD_KEYS]} onClose={jest.fn()} onSaved={onSaved} />);
        expect(await screen.findByRole('group', { name: 'When, from the date' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
        fireEvent.change(screen.getByRole('textbox', { name: 'Days' }), { target: { value: '3x' } });
        expect(screen.getByRole('textbox', { name: 'Days' })).toHaveValue('3');
        await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled());
        fireEvent.click(screen.getByRole('button', { name: 'Create' }));
        await waitFor(() => expect(onSaved).toHaveBeenCalled());
        const post = calls.find((c) => c.method === 'POST')!;
        expect((post.body as { scheduleConfig: unknown }).scheduleConfig).toEqual({ kind: 'DATE', offsetDays: -3 });
    });
});

describe('the rule’s sheet', () => {
    const sheet = (ruleId: string) => <RuleSheet ruleId={ruleId} fallback={null} rules={[RECURRING, DUE]} affordances={MANAGE} onClose={jest.fn()} onOpenRule={jest.fn()} onEdit={jest.fn()} />;

    it('names a recurring rule’s schedule and its next fire, with no axe violations', async () => {
        installFetch(routes());
        const { baseElement } = renderWorkspace(sheet('rule-r'));
        expect(await screen.findByText('Every Monday, Friday at 08:45')).toBeInTheDocument();
        expect(screen.getByText(/^Next: /)).toBeInTheDocument();
        expect(await axe(baseElement)).toHaveNoViolations();
    });

    it('names a date rule’s days, and no next fire', async () => {
        installFetch(routes());
        renderWorkspace(sheet('rule-d'));
        expect(await screen.findByText('3 days before')).toBeInTheDocument();
        expect(screen.queryByText(/^Next: /)).toBeNull();
    });
});
