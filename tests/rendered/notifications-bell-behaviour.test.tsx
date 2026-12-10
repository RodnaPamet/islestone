/** @jest-environment jsdom */

/**
 * Behavioural (Tier-2) test — `<NotificationsBell>`.
 *
 * From `docs/roadmap-audit-2026-05-13.md` "Known broken / risky
 * areas" item #3: the bell (#432) shipped with an off-recipe hover
 * treatment and used raw `toLocaleDateString` for timestamps; #456
 * fixed it. The audit says: "worth confirming the bell actually
 * renders with correct hover + relative-time copy."
 *
 * A structural ratchet could assert the recipe consts are present in
 * source. It could NOT assert:
 *   - that the relative-time output is actually relative ("5m", "2h")
 *     and not a raw `toLocaleDateString` string;
 *   - that the hover class resolves to the canonical hover surface;
 *   - that the unread badge renders the right count from real data.
 *
 * This test renders the component, drives it with mocked
 * `/api/t/<slug>/notifications` data, and asserts the RENDERED outcome.
 *
 * Copied from inflect-compliance at 5528464fc54a8681956f3b9ce23ca9c075f0420e
 * (sub-phase 1.7). The bell reads the open workspace's routes only (Islestone
 * has no flat `/api/notifications`), so every case renders inside workspace
 * `acme`; the row text is the notification's `body`; and the relative time
 * is next-intl's `relativeTime` ("5 minutes ago"), not hand-built "5m".
 */

import {
    act,
    cleanup,
    render,
    screen,
    waitFor,
    within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';

import { NotificationsBell } from '@/components/layout/notifications-bell';
import type { ChangeNoticeStreamOptions } from '@/components/live/change-notice-stream';
import { LiveUpdatesProvider, type OpenStream } from '@/components/live/live-updates';

jest.mock('next/navigation', () => ({
    useParams: () => ({ tenantSlug: 'acme' }),
    // The provider refreshes the server page when access changes (4.3b).
    useRouter: () => ({ refresh: jest.fn() }),
}));

// ─── fetch mock ────────────────────────────────────────────────────

const fetchMock = jest.fn();

function isoMinutesAgo(min: number): string {
    return new Date(Date.now() - min * 60_000).toISOString();
}

interface NotifFixture {
    id: string;
    type: string;
    title: string;
    body: string;
    read: boolean;
    linkUrl: string | null;
    createdAt: string;
}

function makeNotifications(): NotifFixture[] {
    return [
        {
            id: 'n1',
            type: 'GENERAL',
            title: 'Launch plan needs review',
            body: 'Ada asked for your review.',
            read: false,
            linkUrl: '/t/acme/projects',
            createdAt: isoMinutesAgo(5), // "5 minutes ago"
        },
        {
            id: 'n2',
            type: 'GENERAL',
            title: 'Cycle started',
            body: 'The May cycle has begun.',
            read: false,
            linkUrl: null,
            createdAt: isoMinutesAgo(150), // "2 hours ago"
        },
        {
            id: 'n3',
            type: 'GENERAL',
            title: 'Proposal approved',
            body: 'Your proposal was approved.',
            read: true,
            linkUrl: null,
            createdAt: isoMinutesAgo(60 * 24 * 3), // "3 days ago"
        },
    ];
}

beforeEach(() => {
    fetchMock.mockReset();
    (global as unknown as { fetch: typeof fetchMock }).fetch = fetchMock;
});

describe('<NotificationsBell> — behavioural (Tier 2)', () => {
    it('renders the unread COUNT from real data (not a hard-coded badge)', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => makeNotifications(),
        });
        render(<NotificationsBell />);

        // The mount-time ping fetches the list; the badge then shows
        // the count of `read: false` rows. The fixture has 2 unread.
        const badge = await screen.findByTestId(
            'notifications-unread-badge',
        );
        expect(badge.textContent).toBe('2');
    });

    describe('an expired session stops the poll', () => {
        /**
         * The production symptom this covers: a tab left open past its JWT
         * expiry logged
         *
         *     GET /api/notifications 401 (Unauthorized)
         *
         * to the browser console every 60 seconds, indefinitely. The 401 is
         * correct — `middleware.ts` returns it when `getToken()` finds no
         * valid cookie — and it is invisible server-side, because the
         * middleware short-circuits before the route's request logging. So
         * the client was the only place this could be seen OR fixed.
         *
         * Timers are faked so the interval can be advanced deterministically;
         * a wall-clock test would have to wait 60 real seconds to catch a
         * regression, which means in practice it would be deleted.
         */
        beforeEach(() => {
            jest.useFakeTimers();
        });

        afterEach(() => {
            jest.runOnlyPendingTimers();
            jest.useRealTimers();
        });

        const unauthorized = () => ({
            ok: false,
            status: 401,
            json: async () => ({ error: 'Unauthorized' }),
        });

        it('does not poll again after a 401', async () => {
            fetchMock.mockResolvedValue(unauthorized());
            render(<NotificationsBell />);

            await act(async () => {
                await Promise.resolve();
            });
            expect(fetchMock).toHaveBeenCalledTimes(1);

            // Five full poll periods. Before the fix this was five more
            // requests and five more console errors.
            await act(async () => {
                jest.advanceTimersByTime(5 * 60_000);
                await Promise.resolve();
            });

            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        it('keeps polling after a NON-auth failure, which is transient', async () => {
            // The negative that stops the fix from over-reaching. A 500 or a
            // dropped connection is worth retrying; killing the poll on every
            // !res.ok would turn one blip into a permanently dead bell, which
            // is a worse bug than the one being fixed and would look identical
            // in the test above.
            fetchMock.mockResolvedValue({
                ok: false,
                status: 500,
                json: async () => ({}),
            });
            render(<NotificationsBell />);

            await act(async () => {
                await Promise.resolve();
            });
            expect(fetchMock).toHaveBeenCalledTimes(1);

            await act(async () => {
                jest.advanceTimersByTime(60_000);
                await Promise.resolve();
            });

            expect(fetchMock).toHaveBeenCalledTimes(2);
        });

        it('tells the user their session went, rather than failing silently', async () => {
            fetchMock.mockResolvedValue(unauthorized());
            render(<NotificationsBell />);

            await act(async () => {
                await Promise.resolve();
            });

            const bell = screen.getByTestId('top-chrome-notifications-bell');
            await act(async () => {
                bell.click();
                await Promise.resolve();
            });

            // Copy comes from the message catalogue, so assert on the rendered
            // text rather than the key — a missing key renders the key itself
            // and would pass a key-based assertion.
            expect(screen.getByText('Your session has expired.')).toBeTruthy();
            const link = screen.getByText('Sign in again');
            expect(link.getAttribute('href')).toBe('/login');
        });

        it('says the list could not be loaded, in a sentence, not with the status code (#4987)', async () => {
            fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
            render(<NotificationsBell />);

            await act(async () => {
                await Promise.resolve();
            });

            const bell = screen.getByTestId('top-chrome-notifications-bell');
            await act(async () => {
                bell.click();
                await Promise.resolve();
            });

            expect(screen.getByText("Notifications couldn't be loaded.")).toBeTruthy();
            expect(screen.queryByText(/500/)).toBeNull();
        });
    });

    it('does not render an unread badge when everything is read', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () =>
                makeNotifications().map((n) => ({ ...n, read: true })),
        });
        render(<NotificationsBell />);

        // Let the mount-time fetch settle.
        await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        // The badge is conditional on unreadCount > 0 — it must be
        // absent, not present-with-"0".
        await waitFor(() => {
            expect(
                screen.queryByTestId('notifications-unread-badge'),
            ).toBeNull();
        });
    });

    it('the bell button carries the canonical hover surface class', () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => [],
        });
        render(<NotificationsBell />);
        const bell = screen.getByTestId('top-chrome-notifications-bell');

        // The audit's complaint was an OFF-recipe hover. The canonical
        // top-chrome hover surface is `hover:bg-bg-muted/50` +
        // `hover:text-content-emphasis`. Assert the rendered button
        // carries BOTH halves of the recipe — and is NOT using the
        // off-recipe solid `hover:bg-bg-muted` (no `/50`) the bell
        // originally shipped with.
        expect(bell.className).toContain('hover:bg-bg-muted/50');
        expect(bell.className).toContain('hover:text-content-emphasis');
    });

    it('renders RELATIVE timestamps ("5 minutes ago", "2 hours ago", "3 days ago") — not raw dates', async () => {
        const user = userEvent.setup();
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => makeNotifications(),
        });
        render(<NotificationsBell />);
        // Wait for the mount-time fetch so the popover has data.
        await waitFor(() => expect(fetchMock).toHaveBeenCalled());

        await user.click(
            screen.getByTestId('top-chrome-notifications-bell'),
        );

        const list = await screen.findByTestId('notifications-list');

        // The fixture rows are 5 minutes, 150 minutes, and 3 days old.
        // The bell's relative-time formatter must render relative
        // phrases through next-intl, in the catalogue's language.
        await waitFor(() => {
            expect(within(list).getByText('5 minutes ago')).toBeInTheDocument();
        });
        expect(within(list).getByText('2 hours ago')).toBeInTheDocument();
        expect(within(list).getByText('3 days ago')).toBeInTheDocument();

        // The exact regression the audit named: NO raw
        // `toLocaleDateString` output. A locale date for a 5-minute-
        // old notification would contain a slash or a month name and
        // a 4-digit year. Assert none of the rendered time chips
        // looks like a full date.
        const year = new Date().getFullYear().toString();
        const timeChips = list.querySelectorAll('.tabular-nums');
        expect(timeChips.length).toBeGreaterThan(0);
        for (const chip of Array.from(timeChips)) {
            const text = chip.textContent ?? '';
            // Relative chips are short tokens; a raw locale date is
            // long and carries the current year.
            expect(text).not.toContain('/');
            expect(text).not.toContain(year);
            expect(text.length).toBeLessThanOrEqual(16);
        }
    });

    it('opening the popover renders one row per notification with the hover recipe', async () => {
        const user = userEvent.setup();
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => makeNotifications(),
        });
        render(<NotificationsBell />);
        await waitFor(() => expect(fetchMock).toHaveBeenCalled());

        await user.click(
            screen.getByTestId('top-chrome-notifications-bell'),
        );

        // Each notification renders a row keyed by id.
        const row1 = await screen.findByTestId('notification-row-n1');
        expect(
            screen.getByTestId('notification-row-n2'),
        ).toBeInTheDocument();
        expect(
            screen.getByTestId('notification-row-n3'),
        ).toBeInTheDocument();

        // The row hover surface is the canonical `hover:bg-bg-muted/50`
        // — the same /50 recipe as the bell button, not a solid tint.
        expect(row1.className).toContain('hover:bg-bg-muted/50');

        // n1 has a linkUrl → it must render as a real navigable
        // anchor, not a button.
        expect(row1.tagName).toBe('A');
        expect(row1.getAttribute('href')).toBe('/t/acme/projects');
        // n2 has no linkUrl → renders as a button.
        expect(
            screen.getByTestId('notification-row-n2').tagName,
        ).toBe('BUTTON');
    });

    it('REST-polls the workspace notifications route on a fixed interval (badge stays live)', async () => {
        // The bell's doc-comment promised a periodic poll; the code
        // shipped without one, so the badge froze at its mount-time
        // value. This asserts the poll is real: advancing the
        // 60s interval triggers a fresh fetch with no user action.
        jest.useFakeTimers();
        try {
            fetchMock.mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => makeNotifications(),
            });
            render(<NotificationsBell />);
            // Flush the mount-time fetch.
            await act(async () => {});
            const afterMount = fetchMock.mock.calls.length;
            expect(afterMount).toBeGreaterThanOrEqual(1);

            // One poll interval elapses → at least one more fetch.
            await act(async () => {
                jest.advanceTimersByTime(60_000);
            });
            expect(fetchMock.mock.calls.length).toBeGreaterThan(afterMount);

            // The poll is periodic — a second interval fetches again.
            const afterFirstPoll = fetchMock.mock.calls.length;
            await act(async () => {
                jest.advanceTimersByTime(60_000);
            });
            expect(fetchMock.mock.calls.length).toBeGreaterThan(afterFirstPoll);
        } finally {
            jest.useRealTimers();
        }
    });

    it('shows the "All clear" empty state when there are no notifications', async () => {
        const user = userEvent.setup();
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => [],
        });
        render(<NotificationsBell />);
        await waitFor(() => expect(fetchMock).toHaveBeenCalled());

        await user.click(
            screen.getByTestId('top-chrome-notifications-bell'),
        );

        // The audit's R11 personality vocabulary: "All clear", not a
        // generic "No notifications".
        expect(await screen.findByText('All clear')).toBeInTheDocument();
    });
});

// ─── The change-notice stream → refetch and poll cadence (4.3a) ─────

describe('<NotificationsBell> — the change-notice stream', () => {
    /**
     * Since 4.3a (owner decision 426) the bell opens no stream of its own: it
     * hears `notification` notices on the tab's change-notice stream through
     * `LiveUpdatesProvider`. The provider's stream client is replaced through
     * its loader seam, so the test drives the callbacks a browser would.
     * Timers are faked; a wall-clock version would wait five real minutes.
     */
    let callbacks: ChangeNoticeStreamOptions | null = null;
    let closed = 0;
    const open = ((opts: ChangeNoticeStreamOptions) => {
        callbacks = opts;
        return { close: () => { closed += 1; }, dropped: () => 0 };
    }) as OpenStream;

    beforeEach(() => {
        jest.useFakeTimers();
        callbacks = null;
        closed = 0;
        (globalThis as unknown as { EventSource?: unknown }).EventSource = class {};
        fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => [] });
    });

    afterEach(() => {
        delete (globalThis as unknown as { EventSource?: unknown }).EventSource;
        cleanup();
        jest.runOnlyPendingTimers();
        jest.useRealTimers();
    });

    /** `fetchList` takes three microtask turns: `fetch()`, `res.json()`, the state tail. */
    async function settle(): Promise<void> {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
    }

    async function mountWithStream(): Promise<ChangeNoticeStreamOptions> {
        render(
            <LiveUpdatesProvider load={async () => open} random={() => 0}>
                <NotificationsBell />
            </LiveUpdatesProvider>,
        );
        await act(async () => {
            await settle();
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        // Asserting the stream opened is not decoration: without it every
        // case below would pass on the bell's default 60-second poll.
        expect(callbacks).not.toBeNull();
        expect(callbacks!.url).toBe('/api/t/acme/change-notices');
        return callbacks!;
    }

    it('a burst of `notification` notices refetches the list once, after 500 ms', async () => {
        const stream = await mountWithStream();
        await act(async () => {
            stream.onStatus('live');
            for (let i = 0; i < 3; i += 1) stream.onNotice({ kind: 'notification', userId: 'u1' });
            await settle();
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await act(async () => {
            jest.advanceTimersByTime(500);
            await settle();
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[1]![0]).toBe('/api/t/acme/notifications');
    });

    it('a notice of another kind does not refetch the bell', async () => {
        const stream = await mountWithStream();
        await act(async () => {
            stream.onNotice({ kind: 'pageTree' });
            jest.advanceTimersByTime(1_000);
            await settle();
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('a stream that is up throttles the poll to 5 minutes; down, it polls every 60 seconds', async () => {
        const stream = await mountWithStream();
        await act(async () => {
            stream.onStatus('live');
            await settle();
        });
        await act(async () => {
            jest.advanceTimersByTime(4 * 60_000);
            await settle();
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await act(async () => {
            jest.advanceTimersByTime(60_000);
            await settle();
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);

        await act(async () => {
            stream.onStatus('down');
            await settle();
        });
        await act(async () => {
            jest.advanceTimersByTime(60_000);
            await settle();
        });
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('a revalidation the stream asks for refetches the list', async () => {
        const stream = await mountWithStream();
        await act(async () => {
            stream.onStatus('live');
            stream.onResync('reconnect');
            jest.advanceTimersByTime(0);
            await settle();
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('opens no stream of its own, and the provider closes its stream on unmount', async () => {
        const constructed = jest.fn();
        (globalThis as unknown as { EventSource?: unknown }).EventSource = class {
            constructor() {
                constructed();
            }
        };
        await mountWithStream();
        expect(constructed).not.toHaveBeenCalled();
        cleanup();
        expect(closed).toBe(1);
    });
});
