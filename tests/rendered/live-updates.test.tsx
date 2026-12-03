/** @jest-environment jsdom */

/**
 * The live-updates provider, `useChangeNotices`, `useLiveResync` and the
 * "Updates paused" chip (sub-phase 4.3a; owner decisions 424, 431 and 432).
 * The stream client is replaced through the provider's loader seam, so the
 * test drives what the stream reports.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';
import * as React from 'react';

import type { ChangeNoticeStreamOptions } from '@/components/live/change-notice-stream';
import {
    LiveUpdatesProvider,
    PAUSED_AFTER_MS,
    useChangeNotices,
    useLiveResync,
    useLiveUpdatesStatus,
    type OpenStream,
} from '@/components/live/live-updates';
import { UpdatesPausedChip } from '@/components/live/UpdatesPausedChip';
import type { ChangeNotice } from '@/lib/live/notice-schema';

jest.mock('next/navigation', () => ({
    useParams: () => ({ tenantSlug: 'acme' }),
}));

let stream: ChangeNoticeStreamOptions | null = null;
let opened = 0;
let closed = 0;
const open = ((opts: ChangeNoticeStreamOptions) => {
    stream = opts;
    opened += 1;
    return { close: () => { closed += 1; }, dropped: () => 0 };
}) as OpenStream;
const load = async () => open;

beforeEach(() => {
    jest.useFakeTimers();
    stream = null;
    opened = 0;
    closed = 0;
    (globalThis as unknown as { EventSource?: unknown }).EventSource = class {};
});

afterEach(() => {
    cleanup();
    delete (globalThis as unknown as { EventSource?: unknown }).EventSource;
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
});

function Listener({ onNotice, onResync }: { onNotice: (n: ChangeNotice) => void; onResync?: () => void }) {
    useChangeNotices(['workItem', 'notification'], onNotice);
    useLiveResync(() => onResync?.());
    const { status } = useLiveUpdatesStatus();
    return <span data-testid="status">{status}</span>;
}

async function mount(children: React.ReactNode) {
    const view = render(
        <LiveUpdatesProvider load={load} random={() => 0.5}>
            {children}
        </LiveUpdatesProvider>,
    );
    await act(async () => {
        await Promise.resolve();
    });
    expect(stream).not.toBeNull();
    return view;
}

describe('LiveUpdatesProvider', () => {
    it('opens one stream for the workspace in the URL and closes it on unmount', async () => {
        await mount(<span />);
        expect(opened).toBe(1);
        expect(stream!.url).toBe('/api/t/acme/change-notices');
        cleanup();
        expect(closed).toBe(1);
    });

    it('opens nothing in a browser without EventSource', async () => {
        delete (globalThis as unknown as { EventSource?: unknown }).EventSource;
        render(
            <LiveUpdatesProvider load={load}>
                <span />
            </LiveUpdatesProvider>,
        );
        await act(async () => {
            await Promise.resolve();
        });
        expect(opened).toBe(0);
    });

    it('hands each notice to the listeners of its kind only, until they unmount', async () => {
        const heard = jest.fn();
        const view = await mount(<Listener onNotice={heard} />);
        act(() => {
            stream!.onNotice({ kind: 'notification', userId: 'u1' });
            stream!.onNotice({ kind: 'pageTree' });
        });
        expect(heard).toHaveBeenCalledTimes(1);
        expect(heard).toHaveBeenCalledWith({ kind: 'notification', userId: 'u1' });

        view.rerender(
            <LiveUpdatesProvider load={load} random={() => 0.5}>
                <span />
            </LiveUpdatesProvider>,
        );
        act(() => stream!.onNotice({ kind: 'notification', userId: 'u1' }));
        expect(heard).toHaveBeenCalledTimes(1);
    });

    it('reports the stream\'s status', async () => {
        await mount(<Listener onNotice={() => undefined} />);
        act(() => stream!.onStatus('live'));
        expect(screen.getByTestId('status')).toHaveTextContent('live');
    });

    it('calls resync listeners after a jitter of up to 3 seconds', async () => {
        const resync = jest.fn();
        await mount(<Listener onNotice={() => undefined} onResync={resync} />);
        act(() => stream!.onResync('reconnect'));
        expect(resync).not.toHaveBeenCalled();
        act(() => {
            jest.advanceTimersByTime(1_500);
        });
        expect(resync).toHaveBeenCalledTimes(1);
    });

    it('hooks outside the provider are inert and report `off`', () => {
        render(<Listener onNotice={() => undefined} />);
        expect(screen.getByTestId('status')).toHaveTextContent('off');
    });
});

describe('"Updates paused"', () => {
    it('shows only after 30 seconds down, and goes the moment the stream is back', async () => {
        await mount(<UpdatesPausedChip />);
        act(() => stream!.onStatus('down'));
        act(() => {
            jest.advanceTimersByTime(PAUSED_AFTER_MS - 1);
        });
        expect(screen.queryByRole('status')).toBeNull();
        act(() => {
            jest.advanceTimersByTime(1);
        });
        const chip = screen.getByRole('status', { name: /Updates paused/ });
        expect(chip).toHaveTextContent('Updates paused');
        expect(chip).toHaveAccessibleName('Updates paused. Changes from others appear when the connection returns');

        act(() => stream!.onStatus('live'));
        expect(screen.queryByRole('status')).toBeNull();
    });

    it('never shows for a hidden tab whose stream was closed on purpose', async () => {
        await mount(<UpdatesPausedChip />);
        act(() => stream!.onStatus('idle'));
        act(() => {
            jest.advanceTimersByTime(PAUSED_AFTER_MS * 3);
        });
        expect(screen.queryByRole('status')).toBeNull();
    });

    it('a short outage never shows it', async () => {
        await mount(<UpdatesPausedChip />);
        act(() => stream!.onStatus('down'));
        act(() => {
            jest.advanceTimersByTime(PAUSED_AFTER_MS / 2);
        });
        act(() => stream!.onStatus('live'));
        act(() => {
            jest.advanceTimersByTime(PAUSED_AFTER_MS);
        });
        expect(screen.queryByRole('status')).toBeNull();
    });

    it('has no axe violations', async () => {
        const { container } = await mount(<UpdatesPausedChip />);
        act(() => stream!.onStatus('down'));
        act(() => {
            jest.advanceTimersByTime(PAUSED_AFTER_MS);
        });
        jest.useRealTimers();
        expect(await axe(container)).toHaveNoViolations();
        jest.useFakeTimers();
    });
});
