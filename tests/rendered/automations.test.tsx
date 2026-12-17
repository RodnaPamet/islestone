/** @jest-environment jsdom */

/**
 * The Automations page in the browser (sub-phase 5.1b): the Rules tab with
 * "Rule" and "Templates" only where the server offers them; a rule's sheet
 * with its hold and "Turn on again" sent on its version; "Test" writing
 * nothing; an execution's sheet with "Cancel execution" or "Run again" for a
 * viewer who manages rules and neither for a reader; a template filling the
 * builder and the builder's save sending the template's rule; an item's
 * Activity naming the rule, linked only for a reader of rules. Queries by role
 * and label; jest-axe on the list, the sheet and the builder.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

const mockReplace = jest.fn();
let mockSearch = new URLSearchParams();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: mockReplace, prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/automations',
    useSearchParams: () => mockSearch,
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { ExecutionSheet } from '@/components/automations/ExecutionLogView';
import { RuleBuilderModal } from '@/components/automations/builder/RuleBuilderModal';
import { RuleSheet } from '@/components/automations/RuleSheet';
import { RulesView } from '@/components/automations/RulesView';
import { TemplateLibrary } from '@/components/automations/TemplateLibrary';
import { ActivityPanel } from '@/components/work-items/detail/collab-panels';
import { draftToBody, type RuleDraft } from '@/lib/automation/rule-draft';
import type { AutomationExecutionData, AutomationPageAffordances, AutomationRuleData } from '@/lib/automation/types';

import { installFetch, MEMBERS, renderWorkspace } from '../helpers/work-items-harness';

const MANAGE: AutomationPageAffordances = {
    view: true,
    manage: true,
    heldKeys: ['work_items.view', 'projects.view', 'work_items.edit', 'work_items.assign', 'work_items.comment', 'work_items.create'],
};
const READ: AutomationPageAffordances = { view: true, manage: false, heldKeys: [] };

const RULE: AutomationRuleData = {
    id: 'rule-1',
    projectId: null,
    name: 'Tell the assignee',
    description: null,
    status: 'ENABLED',
    held: null,
    triggerEvent: 'COMMENT_ADDED',
    triggerFilter: null,
    conditions: null,
    scheduleConfig: null,
    nextFireAt: null,
    actionType: 'NOTIFY',
    actionConfig: { roles: ['assignee'], text: 'New comment' },
    nextRuleId: null,
    elseRuleId: null,
    nextRuleDelayMinutes: 0,
    timeoutMinutes: null,
    priority: 0,
    consecutiveFailures: 0,
    version: 4,
    lastExecutedAt: null,
    createdByUserId: 'u-ada',
    updatedByUserId: 'u-ada',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
};
const HELD: AutomationRuleData = { ...RULE, id: 'rule-2', name: 'Too eager', held: { at: '2026-12-02T10:00:00.000Z', reason: 'EXECUTION_LIMIT' } };

const EXECUTION: AutomationExecutionData = {
    id: 'exec-1',
    ruleId: 'rule-1',
    ruleVersion: 4,
    triggerEvent: 'COMMENT_ADDED',
    entityType: 'WorkItem',
    entityId: 'wi-1',
    rootExecutionId: null,
    sourceExecutionId: null,
    depth: 0,
    triggeredBy: 'EVENT',
    triggeredByUserId: null,
    status: 'SUCCEEDED',
    failureReason: null,
    failureDetail: null,
    outcome: null,
    payload: null,
    startedAt: '2026-12-03T10:00:00.000Z',
    finishedAt: '2026-12-03T10:00:01.000Z',
    createdAt: '2026-12-03T10:00:00.000Z',
};

const routes = () => ({
    'GET /automation-rules': { body: { items: [RULE, HELD] } },
    'GET /automation-rules/rule-1': { body: RULE },
    'GET /automation-rules/rule-2': { body: HELD },
    'GET /automation-rules/rule-1/executions': { body: { items: [EXECUTION], nextCursor: null } },
    'GET /automation-rules/rule-2/executions': { body: { items: [], nextCursor: null } },
    'GET /automation-executions/exec-1': { body: EXECUTION },
    'GET /automation-executions': { body: { items: [EXECUTION], nextCursor: null } },
    'GET /work-items/refs': { body: { items: [{ id: 'wi-1', access: 'read', key: 'ISL-1', title: 'Fix the gate' }] } },
    'GET /recipient-lists': { body: [] },
    'GET /users/assignable': { body: MEMBERS },
});

beforeEach(() => {
    mockReplace.mockClear();
    mockSearch = new URLSearchParams();
});

describe('the Rules tab', () => {
    it('lists each rule with its status, and offers Rule and Templates to a viewer who manages rules, with no axe violations', async () => {
        installFetch(routes());
        const { container } = renderWorkspace(<RulesView affordances={MANAGE} configured />);
        const table = await screen.findByTestId('automation-rules-table');
        expect(await within(table).findByRole('button', { name: 'Tell the assignee' })).toBeInTheDocument();
        expect(within(table).getByText('On hold')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Rule' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Templates' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Execution log' })).toHaveAttribute('href', '/t/acme/automations/executions');
        expect(await axe(container)).toHaveNoViolations();
    });

    it('offers no write to a reader of automations', async () => {
        installFetch(routes());
        renderWorkspace(<RulesView affordances={READ} configured />, { role: 'VIEWER' });
        await within(await screen.findByTestId('automation-rules-table')).findByRole('button', { name: 'Tell the assignee' });
        expect(screen.queryByRole('button', { name: 'Rule' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Templates' })).toBeNull();
    });

    it('opens the rule in the address when its name is pressed', async () => {
        installFetch(routes());
        renderWorkspace(<RulesView affordances={READ} configured />);
        fireEvent.click(await within(await screen.findByTestId('automation-rules-table')).findByRole('button', { name: 'Too eager' }));
        expect(mockReplace).toHaveBeenCalledWith('/t/acme/automations?rule=rule-2', { scroll: false });
    });
});

describe("a rule's sheet", () => {
    const sheet = (ruleId: string, affordances: AutomationPageAffordances) => (
        <RuleSheet ruleId={ruleId} fallback={null} rules={[RULE, HELD]} affordances={affordances} onClose={jest.fn()} onOpenRule={jest.fn()} onEdit={jest.fn()} />
    );

    it('shows the hold and turns the rule on again on its version, with no axe violations', async () => {
        const { calls } = installFetch({ ...routes(), 'PATCH /automation-rules/rule-2': { body: { ...HELD, held: null, version: 5 } } });
        const { baseElement } = renderWorkspace(sheet('rule-2', MANAGE));
        expect(await screen.findByText(/On hold since/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Turn on again' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')).toBeDefined());
        const patch = calls.find((c) => c.method === 'PATCH')!;
        expect(patch.body).toEqual({ status: 'ENABLED' });
        expect(patch.ifMatch).toContain('4');
        expect(await axe(baseElement)).toHaveNoViolations();
    });

    it('gives a reader the summary and Test, and no change', async () => {
        installFetch(routes());
        renderWorkspace(sheet('rule-2', READ));
        expect(await screen.findByText(/On hold since/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Turn on again' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Test' })).toBeInTheDocument();
    });

    it('tests the rule on its newest execution and says what it would do', async () => {
        const { calls } = installFetch({
            ...routes(),
            'POST /automation-rules/rule-1/dry-run': {
                body: { trigger: { sample: 'execution', executionId: 'exec-1', matches: true }, item: null, conditions: null, outOfScope: false, wouldAct: true, reason: null },
            },
        });
        renderWorkspace(sheet('rule-1', MANAGE));
        fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
        expect(await screen.findByText('The rule would act.')).toBeInTheDocument();
        expect(screen.getByText("The trigger's filter matches its newest execution.")).toBeInTheDocument();
        expect(screen.getByText('Nothing was written.')).toBeInTheDocument();
        expect(calls.find((c) => c.method === 'POST')!.body).toEqual({});
        // A comment's event names a comment, not the item: there is nothing to run it on.
        expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
    });

    it('runs a rule now on an item named by its key, for a viewer who manages rules', async () => {
        const onState: AutomationRuleData = { ...RULE, id: 'rule-3', name: 'On state', triggerEvent: 'WORK_ITEM_STATE_CHANGED' };
        const { calls } = installFetch({
            ...routes(),
            'GET /automation-rules/rule-3': { body: onState },
            'GET /automation-rules/rule-3/executions': { body: { items: [], nextCursor: null } },
            'GET /work-items/by-key/ISL-1': { body: { item: { id: 'wi-1' } } },
            'POST /automation-rules/rule-3/re-trigger': { status: 202, body: { queued: true } },
        });
        renderWorkspace(<RuleSheet ruleId="rule-3" fallback={null} rules={[onState]} affordances={MANAGE} onClose={jest.fn()} onOpenRule={jest.fn()} onEdit={jest.fn()} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Run now' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Name a work item to run the rule on.');
        fireEvent.change(screen.getByRole('textbox', { name: 'Work item key' }), { target: { value: 'isl-1' } });
        fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeDefined());
        expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ workItemId: 'wi-1' });
    });
});

describe("an execution's sheet", () => {
    const sheet = (affordances: AutomationPageAffordances) => (
        <ExecutionSheet executionId="exec-1" ruleName={(id) => (id === 'rule-1' ? RULE.name : null)} affordances={affordances} onClose={jest.fn()} onOpen={jest.fn()} />
    );

    it('runs a finished execution again for a viewer who manages rules', async () => {
        const { calls } = installFetch({ ...routes(), 'POST /automation-rules/rule-1/re-trigger': { status: 202, body: { queued: true } } });
        const { baseElement } = renderWorkspace(sheet(MANAGE));
        expect(await screen.findByText('Succeeded')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Cancel execution' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeDefined());
        expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ executionId: 'exec-1' });
        expect(await axe(baseElement)).toHaveNoViolations();
    });

    it('cancels an unfinished execution, and offers a reader neither', async () => {
        const pending = { ...EXECUTION, status: 'PENDING' as const, startedAt: null, finishedAt: null };
        const { calls } = installFetch({
            ...routes(),
            'GET /automation-executions/exec-1': { body: pending },
            'PATCH /automation-executions/exec-1': { body: { ...pending, status: 'CANCELLED' } },
        });
        const { unmount } = renderWorkspace(sheet(MANAGE));
        fireEvent.click(await screen.findByRole('button', { name: 'Cancel execution' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')).toBeDefined());
        expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ status: 'CANCELLED' });
        unmount();

        installFetch({ ...routes(), 'GET /automation-executions/exec-1': { body: pending } });
        renderWorkspace(sheet(READ));
        expect(await screen.findByText('Pending')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Cancel execution' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull();
    });
});

describe('templates and the builder', () => {
    it('fills the builder from a template and creates the rule it describes', async () => {
        installFetch(routes());
        let chosen: RuleDraft | null = null;
        const { unmount } = renderWorkspace(<TemplateLibrary onClose={jest.fn()} onChoose={(d) => (chosen = d)} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Use Tell the assignee about new comments' }));
        expect(chosen).not.toBeNull();
        unmount();

        const created = { ...RULE, id: 'rule-9', name: 'Tell the assignee about new comments' };
        const { calls } = installFetch({ ...routes(), 'POST /automation-rules': { status: 201, body: created } });
        const onSaved = jest.fn();
        const { baseElement } = renderWorkspace(
            <RuleBuilderModal target={{ mode: 'create', draft: chosen! }} rules={[RULE]} heldKeys={MANAGE.heldKeys} onClose={jest.fn()} onSaved={onSaved} />,
        );
        expect(await screen.findByRole('textbox', { name: 'Name' })).toHaveValue('Tell the assignee about new comments');
        expect(await axe(baseElement)).toHaveNoViolations();
        fireEvent.click(screen.getByRole('button', { name: 'Create' }));
        await waitFor(() => expect(onSaved).toHaveBeenCalledWith(created));
        const post = calls.find((c) => c.method === 'POST')!;
        expect(post.body).toEqual(draftToBody(chosen!, { includeProject: true }));
    });

    it('will not save a rule whose action needs a key the viewer does not hold', async () => {
        installFetch(routes());
        let chosen: RuleDraft | null = null;
        const { unmount } = renderWorkspace(<TemplateLibrary onClose={jest.fn()} onChoose={(d) => (chosen = d)} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Use Assign new items to their creator' }));
        unmount();
        renderWorkspace(<RuleBuilderModal target={{ mode: 'create', draft: chosen! }} rules={[]} heldKeys={['work_items.view', 'projects.view']} onClose={jest.fn()} onSaved={jest.fn()} />);
        expect(await screen.findByText(/You do not hold work_items.assign/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    });
});

describe('posting to a chat channel (5.4b)', () => {
    const channelsView = {
        slackAvailable: true,
        channelLimit: 50,
        channels: [
            { id: 'ch1', provider: 'SLACK', connectionId: 'c1', name: 'ops', status: 'ENABLED', removalReason: null, sharedOutside: false, postable: true, addedBy: { userId: 'u1', name: 'Olive' }, addedAt: '2026-12-01T08:00:00.000Z', rules: { count: 0, workspaceRules: 0, projects: [] }, version: 1 },
            { id: 'ch2', provider: 'SLACK', connectionId: 'c1', name: 'partners', status: 'ENABLED', removalReason: null, sharedOutside: true, postable: false, addedBy: { userId: 'u1', name: 'Olive' }, addedAt: '2026-12-01T08:00:00.000Z', rules: { count: 0, workspaceRules: 0, projects: [] }, version: 1 },
        ],
    };

    it('asks for a channel from a channel template, offers only channels that take posts, and saves the chosen one', async () => {
        installFetch(routes());
        let chosen: RuleDraft | null = null;
        const { unmount } = renderWorkspace(<TemplateLibrary onClose={jest.fn()} onChoose={(d) => (chosen = d)} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Use Post items that move to Done to a channel' }));
        unmount();

        const created = { ...RULE, id: 'rule-10', name: 'Post items that move to Done to a channel' };
        const { calls } = installFetch({ ...routes(), 'GET /chat/channels': { body: channelsView }, 'POST /automation-rules': { status: 201, body: created } });
        const onSaved = jest.fn();
        const { baseElement } = renderWorkspace(
            <RuleBuilderModal target={{ mode: 'create', draft: chosen! }} rules={[]} heldKeys={[...MANAGE.heldKeys, 'integrations.manage']} onClose={jest.fn()} onSaved={onSaved} />,
        );
        expect(await screen.findByText('A chat channel to post to.')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
        expect(await axe(baseElement)).toHaveNoViolations();
        fireEvent.click(await screen.findByRole('combobox', { name: 'Choose channels…' }));
        expect(screen.queryByRole('option', { name: /partners/ })).toBeNull();
        fireEvent.click(await screen.findByRole('option', { name: '#ops' }));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled());
        fireEvent.click(screen.getByRole('button', { name: 'Create' }));
        await waitFor(() => expect(onSaved).toHaveBeenCalledWith(created));
        const post = calls.find((c) => c.method === 'POST')!;
        expect(post.body).toMatchObject({ actionType: 'NOTIFY', actionConfig: { chatChannelIds: ['ch1'] } });
    });

    it('reads no channel without integrations.manage, and says the rule needs that key', async () => {
        installFetch(routes());
        let chosen: RuleDraft | null = null;
        const { unmount } = renderWorkspace(<TemplateLibrary onClose={jest.fn()} onChoose={(d) => (chosen = d)} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Use Post items that move to Done to a channel' }));
        unmount();
        const { calls } = installFetch({ ...routes(), 'GET /chat/channels': { body: channelsView } });
        const draft: RuleDraft = { ...chosen!, notify: { ...chosen!.notify, chatChannelIds: ['ch1'] } };
        renderWorkspace(<RuleBuilderModal target={{ mode: 'create', draft }} rules={[]} heldKeys={MANAGE.heldKeys} onClose={jest.fn()} onSaved={jest.fn()} />);
        expect(await screen.findByText(/You do not hold integrations.manage/)).toBeInTheDocument();
        expect(screen.getByText('This rule posts to chat channels. Changing it needs the permission to manage integrations.')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
        expect(calls.some((c) => c.path === '/chat/channels')).toBe(false);
    });
});

describe("an item's Activity", () => {
    it('names the rule behind an automation’s write, linked only for a reader of rules', async () => {
        const entry = (id: string, linkable: boolean) => ({
            kind: 'change',
            id,
            createdAt: '2026-12-03T10:00:00.000Z',
            actorUserId: 'sys_tenant-1',
            action: 'WORK_ITEM_UPDATED',
            detailsJson: { via: 'automation', ruleId: 'rule-1' },
            automation: { ruleId: 'rule-1', name: 'Tell the assignee', linkable },
        });
        installFetch({ ...routes(), 'GET /work-items/wi-1/activity': { body: { items: [entry('a-1', true)] } } });
        const { unmount } = renderWorkspace(<ActivityPanel workItemId="wi-1" />);
        expect(await screen.findByRole('link', { name: 'Automation: Tell the assignee' })).toHaveAttribute('href', '/t/acme/automations?rule=rule-1');
        unmount();

        installFetch({ ...routes(), 'GET /work-items/wi-1/activity': { body: { items: [entry('a-2', false)] } } });
        renderWorkspace(<ActivityPanel workItemId="wi-1" />, { role: 'VIEWER' });
        expect(await screen.findByText('Automation: Tell the assignee')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Automation: Tell the assignee' })).toBeNull();
    });
});
