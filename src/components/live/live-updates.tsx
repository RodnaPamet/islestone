'use client';

/**
 * Live updates in the browser (sub-phase 4.3a; ADR 0005 §4 as amended for
 * 4.3; owner decisions 424, 425, 431 and 432).
 *
 * `LiveUpdatesProvider`, mounted by `AppShell` inside `TenantProvider`, opens
 * the tab's change-notice stream for the workspace in the URL. Its client
 * (`change-notice-stream.ts`, the only `new EventSource`) is loaded on demand
 * after the shell renders, so no page's first load carries it.
 *
 * - `useChangeNotices(kinds, handler)` is the only way a component hears a
 *   notice (`tests/guards/change-notice-client-seam.test.ts`); handlers that
 *   read live in the data folders.
 * - `useLiveResync(handler)` hears "revalidate what you show": after a
 *   reconnect that followed more than 5 seconds down, an access change, the
 *   server's resubscribe, or a hidden tab shown again; jittered 0 to 3
 *   seconds so a workspace's tabs do not arrive together (decision 431).
 * - `useLiveUpdatesStatus()` says whether the stream is up (the bell's poll
 *   cadence) and whether updates are paused: down for more than 30 seconds
 *   (decision 432, the "Updates paused" chip).
 *
 * - `useLiveRevalidate(kinds, keysOf)` (4.3b) revalidates the mounted reads a
 *   notice names, debounced 500 ms: a cycle's, a saved view's, a page's. Each
 *   read is marked notice-driven (`markLiveRefetch`, `live.refetches`).
 *
 * Catch-up (decision 431, 4.3b): on every resync the provider itself
 * revalidates every mounted read of the workspace once, jittered 0 to 3
 * seconds (SWR's filter `mutate`, which reads only keys a component has
 * mounted); the lists' infinite reads, which that filter does not reach, are
 * revalidated by their own listeners in the data folder. An `access` resync
 * also refreshes the page's server components at once (`router.refresh()`),
 * so a changed role's affordances, or a removed member's refusal, arrive
 * from the server.
 *
 * Outside the provider every hook is inert and the status is `off`, so a
 * component renders and polls as before.
 *
 * Written fresh for Islestone.
 */
import { useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSWRConfig } from 'swr';

import { markLiveRefetch } from '@/lib/data/api-client';
import type { ChangeNotice, ChangeNoticeKind } from '@/lib/live/notice-schema';

import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import type { openChangeNoticeStream, ResyncReason, StreamStatus } from './change-notice-stream';

/** `off`: no provider, or a browser without `EventSource`. */
export type LiveStatus = StreamStatus | 'off';

/** Down this long and updates are paused (decision 432). */
export const PAUSED_AFTER_MS = 30_000;
/** Resync listeners are called after a random delay up to this (decision 431). */
export const RESYNC_JITTER_MS = 3_000;
/** A notice's revalidations wait this long for the rest of a burst (decision 430's other kinds). */
export const REVALIDATE_DEBOUNCE_MS = 500;

type NoticeListener = (notice: ChangeNotice) => void;
type ResyncListener = (reason: ResyncReason) => void;

interface LiveUpdatesValue {
    subscribe(kinds: readonly ChangeNoticeKind[], listener: NoticeListener): () => void;
    subscribeResync(listener: ResyncListener): () => void;
    status: LiveStatus;
    paused: boolean;
}

const LiveUpdatesContext = createContext<LiveUpdatesValue | null>(null);

/** How the provider opens the stream (tests pass their own). */
export type OpenStream = typeof openChangeNoticeStream;

const loadStreamClient = async (): Promise<OpenStream> => (await import('./change-notice-stream')).openChangeNoticeStream;

export function LiveUpdatesProvider({
    children,
    load = loadStreamClient,
    random = Math.random,
}: {
    children: ReactNode;
    /** @internal test seam: the stream client's loader. */
    load?: () => Promise<OpenStream>;
    random?: () => number;
}) {
    const apiUrl = useTenantApiUrl();
    const url = apiUrl('/change-notices');
    const { mutate } = useSWRConfig();
    const router = useRouter();
    // What a resync reaches, held so the stream is not reopened when they change.
    const resyncReach = useRef({ apiUrl, mutate, router });
    useEffect(() => {
        resyncReach.current = { apiUrl, mutate, router };
    });
    const listeners = useRef(new Map<ChangeNoticeKind, Set<NoticeListener>>());
    const resyncListeners = useRef(new Set<ResyncListener>());
    const [status, setStatus] = useState<LiveStatus>('off');
    const [paused, setPaused] = useState(false);

    useEffect(() => {
        if (typeof EventSource === 'undefined') return;
        let cancelled = false;
        let handle: { close(): void } | null = null;
        const timers = new Set<ReturnType<typeof setTimeout>>();
        void load()
            .then((open) => {
                if (cancelled) return;
                handle = open({
                    url,
                    onStatus: setStatus,
                    onNotice: (notice) => {
                        for (const listener of [...(listeners.current.get(notice.kind) ?? [])]) listener(notice);
                    },
                    onResync: (reason) => {
                        const reach = resyncReach.current;
                        // Access changed: the server's components are asked again now.
                        if (reason === 'access') reach.router.refresh();
                        // Every mounted read of the workspace, once (decision 431).
                        const prefix = reach.apiUrl('/');
                        const all = setTimeout(() => {
                            timers.delete(all);
                            markLiveRefetch(prefix);
                            void reach.mutate((key) => typeof key === 'string' && key.startsWith(prefix));
                        }, Math.floor(random() * RESYNC_JITTER_MS));
                        timers.add(all);
                        for (const listener of [...resyncListeners.current]) {
                            const timer = setTimeout(() => {
                                timers.delete(timer);
                                listener(reason);
                            }, Math.floor(random() * RESYNC_JITTER_MS));
                            timers.add(timer);
                        }
                    },
                });
            })
            .catch(() => {
                // The chunk did not load: no live updates in this tab; the
                // reads still revalidate on focus and the bell polls.
                if (!cancelled) setStatus('off');
            });
        return () => {
            cancelled = true;
            handle?.close();
            for (const timer of timers) clearTimeout(timer);
            setStatus('off');
        };
    }, [url, load, random]);

    useEffect(() => {
        if (status !== 'down') {
            // eslint-disable-next-line react-hooks/set-state-in-effect -- the stream came back: the chip goes at once
            setPaused(false);
            return;
        }
        const timer = setTimeout(() => setPaused(true), PAUSED_AFTER_MS);
        return () => clearTimeout(timer);
    }, [status]);

    const subscribe = useCallback((kinds: readonly ChangeNoticeKind[], listener: NoticeListener) => {
        for (const kind of kinds) {
            const set = listeners.current.get(kind) ?? new Set<NoticeListener>();
            set.add(listener);
            listeners.current.set(kind, set);
        }
        return () => {
            for (const kind of kinds) listeners.current.get(kind)?.delete(listener);
        };
    }, []);

    const subscribeResync = useCallback((listener: ResyncListener) => {
        resyncListeners.current.add(listener);
        return () => {
            resyncListeners.current.delete(listener);
        };
    }, []);

    const value = useMemo(() => ({ subscribe, subscribeResync, status, paused }), [subscribe, subscribeResync, status, paused]);
    return <LiveUpdatesContext.Provider value={value}>{children}</LiveUpdatesContext.Provider>;
}

/**
 * Hear the notices of some kinds. The handler may change between renders;
 * the subscription follows the kinds only.
 */
export function useChangeNotices(kinds: readonly ChangeNoticeKind[], handler: NoticeListener): void {
    const live = useContext(LiveUpdatesContext);
    const ref = useRef(handler);
    useEffect(() => {
        ref.current = handler;
    });
    const key = kinds.join(',');
    const subscribe = live?.subscribe;
    useEffect(() => {
        if (!subscribe || !key) return;
        return subscribe(key.split(',') as ChangeNoticeKind[], (n) => ref.current(n));
    }, [subscribe, key]);
}

/** Hear "revalidate what you show" (jittered). */
export function useLiveResync(handler: ResyncListener): void {
    const live = useContext(LiveUpdatesContext);
    const ref = useRef(handler);
    useEffect(() => {
        ref.current = handler;
    });
    const subscribeResync = live?.subscribeResync;
    useEffect(() => {
        if (!subscribeResync) return;
        return subscribeResync((reason) => ref.current(reason));
    }, [subscribeResync]);
}

/**
 * Revalidate the mounted reads a notice names (4.3b): `keysOf` answers the
 * tenant-relative paths to revalidate for a notice, or nothing. A path is a
 * prefix of the reads it names (`/cycles` names `/cycles/<id>/burn-up` too);
 * one ending in `$` names that read alone. Debounced 500 ms, so a burst of
 * notices is one read; only a read a component has mounted is fetched, and
 * it is marked notice-driven.
 */
export function useLiveRevalidate(kinds: readonly ChangeNoticeKind[], keysOf: (notice: ChangeNotice) => readonly string[] | null | undefined): void {
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const pending = useRef(new Set<string>());
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(
        () => () => {
            if (timer.current) clearTimeout(timer.current);
        },
        [],
    );
    useChangeNotices(kinds, (notice) => {
        const keys = keysOf(notice);
        if (!keys || keys.length === 0) return;
        for (const key of keys) pending.current.add(key);
        if (timer.current) return;
        timer.current = setTimeout(() => {
            timer.current = null;
            const paths = [...pending.current];
            pending.current.clear();
            for (const path of paths) {
                const exact = path.endsWith('$');
                const url = apiUrl(exact ? path.slice(0, -1) : path);
                markLiveRefetch(url);
                void mutate((key) => typeof key === 'string' && (exact ? key === url : key.startsWith(url)));
            }
        }, REVALIDATE_DEBOUNCE_MS);
    });
}

/** The stream's status, and whether updates are paused (down for 30 seconds). */
export function useLiveUpdatesStatus(): { status: LiveStatus; paused: boolean } {
    const live = useContext(LiveUpdatesContext);
    return { status: live?.status ?? 'off', paused: live?.paused ?? false };
}
