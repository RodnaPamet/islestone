/** @jest-environment jsdom */

/**
 * The Rules tab's flow view in the browser (sub-phase 5.1c): "List / Flow"
 * kept in the address; each rule a card with its trigger, conditions and
 * action; a Next arrow and a dashed Otherwise arrow from the rule's own
 * fields; a rule the filter left out drawn because an arrow leads to it, and
 * an archived end as a placeholder; a card's name opening the rule's sheet;
 * React Flow's attribution left visible (decision 613); handles connectable
 * only for a viewer the server says may build rules. React Flow itself runs:
 * jsdom has no layout, so the test gives elements the size their style names.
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
// `next/dynamic` loads the flow view as it would in the browser; here, at once.
jest.mock('next/dynamic', () => (load: () => Promise<{ default: React.ComponentType }>) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@/components/automations/AutomationFlowBuilder');
    void load;
    return mod.default ?? mod.AutomationFlowBuilder;
});

import { deserialize, serialize } from 'node:v8';
import type React from 'react';

import { AutomationFlowBuilder } from '@/components/automations/AutomationFlowBuilder';
import { RuleFlowView } from '@/components/automations/RuleFlowView';
import { RulesView } from '@/components/automations/RulesView';
import type { AutomationPageAffordances, AutomationRuleData } from '@/lib/automation/types';

import { installFetch, MEMBERS, renderWorkspace } from '../helpers/work-items-harness';

// React Flow measures every card and handle: jsdom lays nothing out, so an
// element is as big as its inline style says, and a resize observer reports
// on the next turn (React Flow's own testing advice, written for this test).
beforeAll(() => {
    // dagre clones its graph with `structuredClone`, which jsdom's global lacks (Node's own is the same algorithm).
    if (typeof globalThis.structuredClone !== 'function') {
        globalThis.structuredClone = (<T,>(value: T): T => deserialize(serialize(value)) as T) as typeof structuredClone;
    }
    const size = (el: HTMLElement, dim: 'width' | 'height') => parseFloat(el.style?.[dim] ?? '') || (el.classList?.contains('react-flow__handle') ? 12 : 1);
    Object.defineProperties(window.HTMLElement.prototype, {
        offsetWidth: { configurable: true, get() { return size(this as HTMLElement, 'width'); } },
        offsetHeight: { configurable: true, get() { return size(this as HTMLElement, 'height'); } },
    });
    (window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
        constructor(private cb: (entries: unknown[]) => void) {}
        observe(target: Element) {
            setTimeout(() => this.cb([{ target }]), 0);
        }
        unobserve() {}
        disconnect() {}
    };
    // An edge's label measures its text.
    (window.SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox = () => ({ x: 0, y: 0, width: 40, height: 12 }) as DOMRect;
    (window as unknown as { DOMMatrixReadOnly: unknown }).DOMMatrixReadOnly = class {
        m22: number;
        constructor(transform?: string) {
            const scale = transform?.match(/scale\(([0-9.]+)\)/)?.[1];
            this.m22 = scale !== undefined ? Number(scale) : 1;
        }
    };
});

const MANAGE: AutomationPageAffordances = {
    view: true,
    manage: true,
    heldKeys: ['work_items.view', 'projects.view', 'work_items.edit', 'work_items.assign', 'work_items.comment', 'work_items.create'],
};
const READ: AutomationPageAffordances = { view: true, manage: false, heldKeys: [] };

function rule(id: string, name: string, over: Partial<AutomationRuleData> = {}): AutomationRuleData {
    return {
        id,
        projectId: null,
        name,
        description: null,
        status: 'ENABLED',
        held: null,
        triggerEvent: 'COMMENT_ADDED',
        triggerFilter: null,
        conditions: null,
        scheduleConfig: null,
        nextFireAt: null,
        actionType: 'NOTIFY',
        actionConfig: { words: 'New comment', roles: ['ASSIGNEE'] },
        nextRuleId: null,
        elseRuleId: null,
        nextRuleDelayMinutes: 0,
        timeoutMinutes: null,
        priority: 0,
        consecutiveFailures: 0,
        version: 1,
        lastExecutedAt: null,
        createdByUserId: 'u-ada',
        updatedByUserId: 'u-ada',
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
        ...over,
    };
}

const FIRST = rule('rule-a', 'Tell the assignee', { nextRuleId: 'rule-b', elseRuleId: 'rule-gone', nextRuleDelayMinutes: 15, conditions: { priority: ['HIGH'] } });
const SECOND = rule('rule-b', 'Then the watchers', { status: 'DRAFT' });
const ALONE = rule('rule-c', 'On its own', { status: 'DISABLED' });

const routes = () => ({
    'GET /automation-rules': { body: { items: [FIRST, SECOND, ALONE] } },
    'GET /automation-rules/rule-a': { body: FIRST },
    'GET /automation-rules/rule-a/executions': { body: { items: [], nextCursor: null } },
    'GET /recipient-lists': { body: [] },
    'GET /users/assignable': { body: MEMBERS },
});

beforeEach(() => {
    mockReplace.mockClear();
    mockSearch = new URLSearchParams();
});

describe('List / Flow on the Rules tab', () => {
    it('the list offers Flow, kept in the address', async () => {
        installFetch(routes());
        renderWorkspace(<RulesView affordances={READ} configured />);
        await screen.findByTestId('automation-rules-table');
        fireEvent.click(screen.getByRole('radio', { name: 'Flow' }));
        expect(mockReplace).toHaveBeenCalledWith('/t/acme/automations?view=flow', { scroll: false });
    });

    it('?view=flow draws every rule as a card, the arrows from their own fields, and the attribution, with no axe violations', async () => {
        installFetch(routes());
        mockSearch = new URLSearchParams('view=flow');
        const { container } = renderWorkspace(<RulesView affordances={MANAGE} configured />);
        const region = await screen.findByRole('region', { name: 'Rules as a flow' });
        await waitFor(() => expect(within(region).getAllByTestId('automation-flow-card')).toHaveLength(3));
        const first = within(region).getAllByTestId('automation-flow-card').find((c) => c.dataset.ruleId === 'rule-a')!;
        expect(within(first).getByText('1 condition')).toBeInTheDocument();
        expect(within(first).getByText('Notify the assignee')).toBeInTheDocument();
        // The archived Otherwise rule is a placeholder card.
        expect(within(region).getByTestId('automation-flow-gone')).toHaveTextContent('A rule archived or no longer there');
        // A solid Next arrow (with its delay) and a dashed Otherwise arrow.
        await waitFor(() => expect(container.querySelectorAll('.react-flow__edge')).toHaveLength(2));
        expect(container.querySelector('.react-flow__edge.isl-flow-edge--next')).not.toBeNull();
        expect(container.querySelector('.react-flow__edge.isl-flow-edge--otherwise')).not.toBeNull();
        expect(within(region).getByText('Next, after 15 minutes')).toBeInTheDocument();
        expect(within(region).getByText('Otherwise')).toBeInTheDocument();
        // React Flow's attribution stays (decision 613).
        expect(within(region).getByRole('link', { name: 'React Flow attribution' })).toHaveAttribute('href', expect.stringContaining('reactflow.dev'));
        expect(await axe(container)).toHaveNoViolations();
    });

    it("a card's name opens the rule's sheet", async () => {
        installFetch(routes());
        mockSearch = new URLSearchParams('view=flow');
        renderWorkspace(<RulesView affordances={READ} configured />);
        fireEvent.click(await screen.findByRole('button', { name: 'Open Tell the assignee' }));
        expect(mockReplace).toHaveBeenCalledWith('/t/acme/automations?view=flow&rule=rule-a', { scroll: false });
    });

    it("a filter's search narrows the cards, and draws the Next rule it leads to as outside the filter", async () => {
        installFetch(routes());
        mockSearch = new URLSearchParams('view=flow&q=assignee');
        renderWorkspace(<RulesView affordances={READ} configured />);
        const region = await screen.findByRole('region', { name: 'Rules as a flow' });
        await waitFor(() => expect(within(region).getAllByTestId('automation-flow-card')).toHaveLength(2));
        expect(within(region).queryByRole('button', { name: 'Open On its own' })).toBeNull();
        const second = within(region).getAllByTestId('automation-flow-card').find((c) => c.dataset.ruleId === 'rule-b')!;
        expect(within(second).getByText(/Not in the filter/)).toBeInTheDocument();
    });
});

describe('who may draw an arrow', () => {
    const handles = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('.react-flow__handle')];

    it('a viewer who manages rules gets connectable handles: in, Next and Otherwise', async () => {
        installFetch(routes());
        const { container } = renderWorkspace(
            <div style={{ width: '800px', height: '600px' }}>
                <RuleFlowView shown={[FIRST, SECOND, ALONE]} rules={[FIRST, SECOND, ALONE]} manage heldKeys={MANAGE.heldKeys} names={NAMES} onOpenRule={jest.fn()} onShowList={jest.fn()} />
            </div>,
        );
        await waitFor(() => expect(handles(container).length).toBeGreaterThan(0));
        const first = container.querySelector('[data-rule-id="rule-a"]')!;
        for (const id of ['in', 'next', 'otherwise']) expect(first.querySelector(`[data-handleid="${id}"]`)).toHaveClass('connectable');
    });

    it('a reader gets none', async () => {
        installFetch(routes());
        const { container } = renderWorkspace(
            <div style={{ width: '800px', height: '600px' }}>
                <RuleFlowView shown={[FIRST, SECOND]} rules={[FIRST, SECOND]} manage={false} heldKeys={[]} names={NAMES} onOpenRule={jest.fn()} onShowList={jest.fn()} />
            </div>,
        );
        await waitFor(() => expect(handles(container).length).toBeGreaterThan(0));
        for (const h of handles(container)) expect(h).not.toHaveClass('connectable');
        // A card that is neither dragged nor selected still takes the click meant for its name (React Flow would give it none).
        for (const node of container.querySelectorAll<HTMLElement>('.react-flow__node')) expect(node.style.pointerEvents).toBe('all');
    });
});

describe('an arrow being saved or refused', () => {
    const words = new Map([
        ['rule-a', { name: 'Tell the assignee', trigger: 'When', conditions: 'No conditions', action: 'Notify', scope: 'Workspace', status: null }],
        ['rule-b', { name: 'Then the watchers', trigger: 'When', conditions: 'No conditions', action: 'Notify', scope: 'Workspace', status: null }],
    ]);
    const props = {
        shown: [FIRST, SECOND],
        rules: [FIRST, SECOND],
        words,
        manage: true,
        missingKeysOf: () => [],
        onOpenRule: jest.fn(),
        onSetArrow: jest.fn(),
        onRefuse: jest.fn(),
    };

    it('draws the arrow the server has not yet taken as "Saving…", in place of the one it replaces', async () => {
        installFetch(routes());
        const { container } = renderWorkspace(
            <div style={{ width: '800px', height: '600px' }}>
                <AutomationFlowBuilder {...props} pending={{ source: 'rule-a', branch: 'next', target: 'rule-b' }} refusal={null} />
            </div>,
        );
        await waitFor(() => expect(container.querySelector('.isl-flow-edge--pending')).not.toBeNull());
        expect(container.querySelectorAll('.isl-flow-edge--next')).toHaveLength(1);
        expect(screen.getByText('Saving…')).toBeInTheDocument();
    });

    it('draws a refused arrow red, named "Not set"', async () => {
        installFetch(routes());
        const { container } = renderWorkspace(
            <div style={{ width: '800px', height: '600px' }}>
                <AutomationFlowBuilder {...props} pending={null} refusal={{ source: 'rule-b', branch: 'next', target: 'rule-a' }} />
            </div>,
        );
        await waitFor(() => expect(container.querySelector('.isl-flow-edge--refused')).not.toBeNull());
        expect(screen.getByText('Not set')).toBeInTheDocument();
    });
});

const NAMES = {
    project: () => undefined,
    state: () => undefined,
    label: () => undefined,
    type: () => undefined,
    cycle: () => undefined,
    milestone: () => undefined,
    goal: () => undefined,
    person: () => undefined,
    list: () => undefined,
    rule: () => undefined,
    webhook: () => undefined,
    chatChannel: () => undefined,
};
