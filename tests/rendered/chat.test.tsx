/** @jest-environment jsdom */

/**
 * Slack in the browser (sub-phase 5.4a; ADR 0022; owner decisions 701, 703 to
 * 705):
 *
 *   - Settings → Chat shows each connection's name, state and activity,
 *     offers "Connect Slack" only to a manager while under the limit, leaves
 *     for Slack's install page, shows the callback's outcome, lists the linked
 *     accounts on request, and sends Disconnect only when the undo window
 *     closes (Undo sends nothing); without the key it reads nothing;
 *   - (5.4b) its Chat channels list each channel with its state, who added it
 *     and the rules that post there, offers Remove only to a manager and
 *     sends it only when the undo window closes;
 *   - a member's chat accounts say what a link lets Slack do, "Link" leaves for
 *     Sign in with Slack, a member who may not link is told so, and Unlink is
 *     held behind the undo toast;
 *   - jest-axe on each.
 *
 * Queries by role and label.
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/settings/chat',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

const assign = jest.fn();
jest.mock('@/components/chat/navigate', () => ({ leaveForSlack: (url: string) => assign(url) }));

import { ChatAccounts } from '@/components/chat/ChatAccounts';
import { ChatSettings } from '@/components/chat/ChatSettings';
import { __resetPendingUndoToastsForTest } from '@/components/ui/hooks/use-toast-with-undo';
import type { ChatChannelData, ChatChannelsView, ChatConnectionData, ChatSettingsView, MyChatAccountsView } from '@/lib/chat/types';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

beforeEach(() => {
    __resetPendingUndoToastsForTest();
    assign.mockReset();
});
afterEach(() => __resetPendingUndoToastsForTest());

const CONNECTION: ChatConnectionData = {
    id: 'conn1',
    provider: 'SLACK',
    name: 'Acme Slack',
    state: 'CONNECTED',
    stopReason: null,
    connectedAt: '2026-12-01T08:00:00.000Z',
    lastReceivedAt: null,
    linkedAccounts: 2,
    version: 1,
};

function settings(over: Partial<ChatSettingsView> = {}): ChatSettingsView {
    return { slackAvailable: true, connections: [CONNECTION], connectionLimit: 5, ...over };
}

describe('Settings → Chat', () => {
    it('shows the connection, offers Connect to a manager, leaves for Slack, and shows the outcome', async () => {
        const { calls } = installFetch({
            'GET /chat/connections': { body: settings() },
            'POST /chat/connections/slack': { body: { authorizeUrl: 'https://slack.com/oauth/v2/authorize?state=x' } },
        });
        const { container } = renderWorkspace(<ChatSettings title="Chat" affordances={{ read: true, manage: true }} outcome="connected" />);
        expect(await screen.findByRole('heading', { name: 'Acme Slack' })).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Slack is connected.');
        expect(screen.getByText('None yet')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Connect Slack' }));
        await waitFor(() => expect(assign).toHaveBeenCalledWith('https://slack.com/oauth/v2/authorize?state=x'));
        expect(calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual(['/chat/connections/slack']);
        expect(await axe(container)).toHaveNoViolations();
    });

    it('offers no Connect at the limit or to a reader, says a stopped connection was removed in Slack, and lists the linked accounts', async () => {
        installFetch({
            'GET /chat/connections': { body: settings({ connectionLimit: 1, connections: [{ ...CONNECTION, state: 'REMOVED_AT_PROVIDER', stopReason: 'UNINSTALLED_AT_PROVIDER' }] }) },
            'GET /chat/connections/conn1/identities': {
                body: { identities: [{ id: 'i1', userId: 'u1', name: 'Meg', linkedAt: '2026-12-01T08:00:00.000Z', lastActedAt: null }, { id: 'i2', userId: 'u2', name: null, linkedAt: '2026-12-01T08:00:00.000Z', lastActedAt: null }], nextCursor: null },
            },
        });
        renderWorkspace(<ChatSettings title="Chat" affordances={{ read: true, manage: true }} />);
        expect(await screen.findByText('Removed in Slack')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Connect Slack' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Linked accounts (2)' }));
        expect(await screen.findByText('Meg')).toBeInTheDocument();
        expect(screen.getByText('A former member')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Remove the link of Meg' })).toBeInTheDocument();
    });

    it('reads nothing without the key', async () => {
        const { calls } = installFetch({});
        renderWorkspace(<ChatSettings title="Chat" affordances={{ read: false, manage: false }} />);
        expect(await screen.findByText('Only Owners and Admins manage chat connections.')).toBeInTheDocument();
        expect(calls).toEqual([]);
    });

    it('sends Disconnect only when the undo window closes; Undo sends nothing', async () => {
        const first = installFetch({ 'GET /chat/connections': { body: settings() } });
        renderWorkspace(<ChatSettings title="Chat" affordances={{ read: true, manage: true }} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Disconnect Acme Slack' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
        expect(first.calls.some((c) => c.method === 'DELETE')).toBe(false);
        // Undone, the connection is shown connected again.
        expect(await screen.findByRole('button', { name: 'Disconnect Acme Slack' })).toBeInTheDocument();

        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
        try {
            const { calls } = installFetch({
                'GET /chat/connections': { body: settings() },
                'DELETE /chat/connections/conn1': { body: { state: 'DISCONNECTING' } },
            });
            fireEvent.click(screen.getByRole('button', { name: 'Disconnect Acme Slack' }));
            expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
            await act(async () => {
                await jest.advanceTimersByTimeAsync(5_100);
            });
            expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/chat/connections/conn1']);
        } finally {
            jest.useRealTimers();
        }
    });
});

const CHANNEL: ChatChannelData = {
    id: 'ch1',
    provider: 'SLACK',
    connectionId: 'conn1',
    name: 'ops',
    status: 'ENABLED',
    removalReason: null,
    sharedOutside: false,
    postable: true,
    addedBy: { userId: 'u1', name: 'Olive' },
    addedAt: '2026-12-01T08:00:00.000Z',
    rules: { count: 2, workspaceRules: 1, projects: [{ id: 'p1', name: 'Plant' }] },
    version: 1,
};

function channels(over: Partial<ChatChannelsView> = {}): ChatChannelsView {
    return { slackAvailable: true, channels: [CHANNEL, { ...CHANNEL, id: 'ch2', name: 'eng', status: 'REMOVED', removalReason: 'NOT_IN_CHANNEL', postable: false, addedBy: { userId: 'u9', name: null }, rules: { count: 0, workspaceRules: 0, projects: [] } }, { ...CHANNEL, id: 'ch3', name: 'partners', sharedOutside: true, postable: false, rules: { count: 1, workspaceRules: 0, projects: [] } }], channelLimit: 50, ...over };
}

describe('Settings → Chat channels (5.4b)', () => {
    it('lists each channel with its state, who added it and the rules posting there', async () => {
        installFetch({ 'GET /chat/connections': { body: settings() }, 'GET /chat/channels': { body: channels() } });
        const { container } = renderWorkspace(<ChatSettings title="Chat" affordances={{ read: true, manage: true }} />);
        const list = await screen.findByRole('list', { name: 'Chat channels' });
        expect(list).toHaveTextContent('#ops');
        expect(list).toHaveTextContent('Rules post here');
        expect(list).toHaveTextContent('added by Olive');
        expect(list).toHaveTextContent('2 rules post here: workspace rules, Plant');
        expect(list).toHaveTextContent('Islestone left the channel: nothing is posted');
        expect(list).toHaveTextContent('added by A former member');
        expect(list).toHaveTextContent('No rule posts here.');
        expect(list).toHaveTextContent('Shared with another organisation: nothing is posted');
        expect(list).toHaveTextContent('1 rule posts here: in projects you cannot see');
        expect(screen.getByRole('button', { name: 'Remove the channel ops' })).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('says when no channel is added, and offers no Remove to a reader', async () => {
        installFetch({ 'GET /chat/connections': { body: settings() }, 'GET /chat/channels': { body: channels({ channels: [CHANNEL] }) } });
        renderWorkspace(<ChatSettings title="Chat" affordances={{ read: true, manage: false }} />);
        expect(await screen.findByRole('list', { name: 'Chat channels' })).toHaveTextContent('#ops');
        expect(screen.queryByRole('button', { name: /^Remove the channel/ })).toBeNull();
    });

    it('reads no channels while Slack is unavailable', async () => {
        const { calls } = installFetch({ 'GET /chat/connections': { body: settings({ slackAvailable: false }) }, 'GET /chat/channels': { body: channels() } });
        renderWorkspace(<ChatSettings title="Chat" affordances={{ read: true, manage: true }} />);
        await waitFor(() => expect(calls.some((c) => c.path === '/chat/connections')).toBe(true));
        await act(async () => undefined);
        expect(calls.some((c) => c.path === '/chat/channels')).toBe(false);
        expect(screen.queryByRole('heading', { name: 'Chat channels' })).toBeNull();
    });

    it('sends Remove only when the undo window closes; Undo sends nothing', async () => {
        const first = installFetch({ 'GET /chat/connections': { body: settings() }, 'GET /chat/channels': { body: channels({ channels: [CHANNEL] }) } });
        renderWorkspace(<ChatSettings title="Chat" affordances={{ read: true, manage: true }} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Remove the channel ops' }));
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove the channel ops' })).toBeNull());
        fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
        expect(first.calls.some((c) => c.method === 'DELETE')).toBe(false);
        expect(await screen.findByRole('button', { name: 'Remove the channel ops' })).toBeInTheDocument();

        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
        try {
            const { calls } = installFetch({
                'GET /chat/connections': { body: settings() },
                'GET /chat/channels': { body: channels({ channels: [CHANNEL] }) },
                'DELETE /chat/channels/ch1': { body: { removed: true } },
            });
            fireEvent.click(screen.getByRole('button', { name: 'Remove the channel ops' }));
            expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
            await act(async () => {
                await jest.advanceTimersByTimeAsync(5_100);
            });
            expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/chat/channels/ch1']);
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('your chat accounts', () => {
    function mine(over: Partial<MyChatAccountsView> = {}): MyChatAccountsView {
        return {
            slackAvailable: true,
            mayLink: true,
            accounts: [
                { connectionId: 'conn1', provider: 'SLACK', name: 'Acme Slack', state: 'CONNECTED', identity: null },
                { connectionId: 'conn2', provider: 'SLACK', name: 'Beta Slack', state: 'CONNECTED', identity: { id: 'i9', linkedAt: '2026-12-01T08:00:00.000Z', lastActedAt: null } },
            ],
            ...over,
        };
    }

    it('says what a link lets Slack do, leaves for Sign in with Slack on Link, and shows the outcome', async () => {
        const { calls } = installFetch({
            'GET /chat/identities': { body: mine() },
            'POST /chat/identities/link': { body: { authorizeUrl: 'https://slack.com/openid/connect/authorize?state=y' } },
        });
        const { container } = renderWorkspace(<ChatAccounts title="Your chat accounts" outcome="in_use" />);
        expect(await screen.findByText(/Nothing else: no comments, assignments, status changes, reviews or time from Slack./)).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('That Slack account is linked to another member.');
        fireEvent.click(screen.getByRole('button', { name: 'Link your account in Acme Slack' }));
        await waitFor(() => expect(assign).toHaveBeenCalledWith('https://slack.com/openid/connect/authorize?state=y'));
        expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ connectionId: 'conn1' });
        expect(await axe(container)).toHaveNoViolations();
    });

    it('tells a member who may not link so, and offers no Link', async () => {
        installFetch({ 'GET /chat/identities': { body: mine({ mayLink: false }) } });
        renderWorkspace(<ChatAccounts title="Your chat accounts" />);
        expect(await screen.findByText('You cannot link a chat account in this workspace.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Link/ })).toBeNull();
    });

    it('holds Unlink behind the undo toast', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
        try {
            const { calls } = installFetch({ 'GET /chat/identities': { body: mine() }, 'DELETE /chat/identities/i9': { body: { removed: true } } });
            renderWorkspace(<ChatAccounts title="Your chat accounts" />);
            await act(async () => {
                await jest.advanceTimersByTimeAsync(50);
            });
            fireEvent.click(screen.getByRole('button', { name: 'Unlink your account in Beta Slack' }));
            expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
            await act(async () => {
                await jest.advanceTimersByTimeAsync(5_100);
            });
            expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/chat/identities/i9']);
        } finally {
            jest.useRealTimers();
        }
    });
});
