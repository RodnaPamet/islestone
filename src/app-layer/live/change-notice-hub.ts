/**
 * The app process's change-notice hub (sub-phase 4.3a; ADR 0005 §4: "an
 * in-process bus with Redis behind it"; owner decisions 424 to 427, 437 and
 * 439).
 *
 * - **One subscriber per process.** The first stream opens one Redis
 *   connection in subscriber mode on every workspace's channel
 *   (`islestone-app-notices`); it stays connected. Each notice is fanned out
 *   in-process to the open streams of its workspace, filtered per stream by
 *   `noticeReaches`. A reconnect of the subscriber tells every stream
 *   `resync-all`: notices published meanwhile were lost.
 * - **Access.** An `access` notice naming a stream's person ends that stream
 *   with `{"reason":"access"}`; the client reconnects with a fresh request,
 *   which re-authenticates and reloads the permission set, or is refused.
 * - **The 60-second re-check, batched.** Every minute, one statement per
 *   workspace with open streams re-reads their people's memberships and
 *   sessions (`recheckChangeNoticeStreams`); a stream that fails ends with
 *   `access`, one whose permission set changed with `access` too (its
 *   reconnect reloads it).
 * - **A stream's life.** At most 24 hours, then `{"reason":"renew"}`.
 *
 * Logs carry counts and reasons, never a notice's ids or a person's address.
 * Written fresh for Islestone; the wall-clock cap and the `end` reason are
 * inflect-compliance's run stream's pattern (pattern only, no code copied).
 */
import { env } from '@/env';
import type { ChangeNotice } from '@/lib/collab/notices';
import { noticeReaches } from '@/lib/live/notice-filter';
import { subscribeToChangeNotices, type NoticeSubscription } from '@/lib/live/notice-subscriber';
import {
    openNoticeStreamCount,
    openNoticeStreamsOf,
    trackNoticeStream,
    untrackNoticeStream,
    workspacesWithOpenStreams,
    type OpenNoticeStream,
    type StreamEndReason,
} from '@/lib/live/open-notice-streams';
import type { SseChannel } from '@/lib/live/sse-response';
import { logger } from '@/lib/observability/logger';
import { recordLiveNotices, recordLiveStreamClose, startLiveStreamsReporting } from '@/lib/observability/metrics';

import { recheckChangeNoticeStreams, type StreamHolder } from '../usecases/change-notice-stream';

export const RECHECK_INTERVAL_MS = 60_000;
export const STREAM_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** The `retry:` a stream sends: one to five seconds, so a release's reconnects spread (decision 431). */
export function reconnectDelayMs(random: () => number = Math.random): number {
    return 1_000 + Math.floor(random() * 4_000);
}

interface HubStream extends OpenNoticeStream {
    readonly holder: StreamHolder;
    write(event: string, data: string): void;
}

type Subscribe = (onNotice: (tenantId: string, notice: ChangeNotice) => void, onReconnect: () => void) => NoticeSubscription | null;

const defaultSubscribe: Subscribe = (onNotice, onReconnect) => {
    if (!env.REDIS_URL) return null;
    return subscribeToChangeNotices(env.REDIS_URL, onNotice, {
        connectionName: 'islestone-app-notices',
        component: 'live',
        onReconnect,
    });
};

let subscribe: Subscribe = defaultSubscribe;
let subscription: NoticeSubscription | null = null;
let subscribed = false;
let recheckTimer: ReturnType<typeof setInterval> | undefined;
let gaugeStarted = false;
let nextId = 0;

function ensureRunning(): void {
    if (!subscribed) {
        subscribed = true;
        try {
            subscription = subscribe(deliverChangeNotice, resyncAllStreams);
            subscription?.ready.catch((err: unknown) => {
                logger.warn('change-notice subscription did not start; streams carry heartbeats only', {
                    component: 'live',
                    error: err instanceof Error ? err.message : String(err),
                });
            });
        } catch (err) {
            logger.warn('change-notice subscription did not start; streams carry heartbeats only', {
                component: 'live',
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    if (!recheckTimer) {
        recheckTimer = setInterval(() => void recheckOpenStreams(), RECHECK_INTERVAL_MS);
        recheckTimer.unref?.();
    }
    if (!gaugeStarted) {
        gaugeStarted = true;
        startLiveStreamsReporting(openNoticeStreamCount);
    }
}

/**
 * Register an open stream: written to by the fan-out, ended by an `access`
 * notice, the re-check, its 24-hour life or the shutdown stage. Returns the
 * teardown the SSE writer runs when the stream ends, whichever way.
 */
export function attachChangeNoticeStream(tenantId: string, holder: StreamHolder, channel: SseChannel): () => void {
    ensureRunning();
    const id = `s${(nextId += 1)}`;
    let ended = false;
    const stream: HubStream = {
        id,
        tenantId,
        userId: holder.viewer.userId,
        holder,
        write: (event, data) => channel.send(event, data),
        close(reason: StreamEndReason) {
            if (ended) return;
            ended = true;
            recordLiveStreamClose(reason);
            channel.close({ event: 'end', data: JSON.stringify({ reason }) });
        },
    };
    trackNoticeStream(stream);
    const lifetime = setTimeout(() => stream.close('renew'), STREAM_LIFETIME_MS);
    lifetime.unref?.();
    channel.send('ready', '{}');
    return () => {
        clearTimeout(lifetime);
        if (!ended) {
            ended = true;
            recordLiveStreamClose('client');
        }
        untrackNoticeStream(stream);
    };
}

/** Fan one notice out to the open streams of its workspace (the subscriber's callback). */
export function deliverChangeNotice(tenantId: string, notice: ChangeNotice): void {
    const streams = openNoticeStreamsOf(tenantId) as HubStream[];
    if (streams.length === 0) return;
    const data = JSON.stringify(notice);
    let written = 0;
    for (const s of streams) {
        if (notice.kind === 'access' && notice.userId === s.userId) {
            s.close('access');
            continue;
        }
        if (!noticeReaches(notice, s.holder.viewer)) continue;
        s.write('notice', data);
        written += 1;
    }
    if (written > 0) recordLiveNotices(notice.kind, 'written', written);
}

/** The subscriber came back: tell every open stream its notices may have gaps. */
export function resyncAllStreams(): void {
    let n = 0;
    for (const tenantId of workspacesWithOpenStreams()) {
        for (const s of openNoticeStreamsOf(tenantId) as HubStream[]) {
            s.write('resync-all', '{}');
            n += 1;
        }
    }
    if (n > 0) logger.info('change-notice streams told to revalidate after a resubscribe', { component: 'live', streams: n });
}

/** The 60-second re-check: one statement per workspace with open streams. */
export async function recheckOpenStreams(now: Date = new Date()): Promise<{ checked: number; ended: number }> {
    let checked = 0;
    let ended = 0;
    for (const tenantId of workspacesWithOpenStreams()) {
        const streams = openNoticeStreamsOf(tenantId) as HubStream[];
        try {
            // guardrail-allow: n+1 — one statement per workspace with open streams, by design (ADR 0005 §4).
            const verdicts = await recheckChangeNoticeStreams(tenantId, streams.map((s) => s.holder), now);
            streams.forEach((s, i) => {
                checked += 1;
                if (verdicts[i] !== 'ok') {
                    s.close('access');
                    ended += 1;
                }
            });
        } catch (err) {
            logger.warn('change-notice re-check failed; the next minute tries again', {
                component: 'live',
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    return { checked, ended };
}

/** @internal test seam: replace the subscriber, and forget the running state. */
export function _resetChangeNoticeHubForTesting(fake?: Subscribe): void {
    if (recheckTimer) clearInterval(recheckTimer);
    recheckTimer = undefined;
    void subscription?.close();
    subscription = null;
    subscribed = false;
    subscribe = fake ?? defaultSubscribe;
}
