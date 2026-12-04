/**
 * A process's subscription to change notices (sub-phase 4.1b for the
 * collaboration server; 4.3a for the app's change-notice streams; ADR 0005
 * §4 and §6.2; owner decisions 360 and 427).
 *
 * One Redis connection in subscriber mode on every workspace's channel
 * (`NOTICE_CHANNEL_PATTERN`). A message that is not exactly a notice, or on
 * a channel that names no workspace, is dropped. Delivery is at most once:
 * the collaboration server's backstop is the 60-second token refresh, the
 * app's the 60-second re-check and the client's revalidation; a reconnect of
 * the subscriber itself (notices published meanwhile were lost) is reported
 * through `onReconnect`.
 *
 * Written fresh for Islestone.
 */
import Redis from 'ioredis';

import { logger } from '@/lib/observability/logger';
import { NOTICE_CHANNEL_PATTERN, parseChangeNotice, tenantOfChannel, type ChangeNotice } from '@/lib/collab/notices';

export interface NoticeSubscription {
    /** Resolves once the subscription is in place. */
    ready: Promise<void>;
    close(): Promise<void>;
}

export interface NoticeSubscriptionOptions {
    /** The connection's name in `CLIENT LIST` (`islestone-collab-notices`, `islestone-app-notices`). */
    connectionName: string;
    /** The component its log lines name. */
    component: string;
    /** After the connection came back: whatever was published meanwhile was lost. */
    onReconnect?: () => void;
}

export function subscribeToChangeNotices(
    redisUrl: string,
    onNotice: (tenantId: string, notice: ChangeNotice) => void,
    opts: NoticeSubscriptionOptions = { connectionName: 'islestone-collab-notices', component: 'collab' },
): NoticeSubscription {
    const redis = new Redis(redisUrl, {
        maxRetriesPerRequest: null,
        enableReadyCheck: true,
        connectTimeout: 10_000,
        connectionName: opts.connectionName,
        retryStrategy: (times: number) => Math.min(times * 100, 5_000),
    });
    let readyCount = 0;
    redis.on('ready', () => {
        readyCount += 1;
        if (readyCount > 1) opts.onReconnect?.();
    });
    redis.on('error', (err) => {
        logger.warn('change-notice subscription error; delivery is at most once', { component: opts.component, error: err.message });
    });
    redis.on('pmessage', (_pattern: string, channel: string, message: string) => {
        const tenantId = tenantOfChannel(channel);
        const notice = tenantId ? parseChangeNotice(message) : null;
        if (tenantId && notice) onNotice(tenantId, notice);
    });
    const ready = redis.psubscribe(NOTICE_CHANNEL_PATTERN).then(() => undefined);
    return {
        ready,
        async close() {
            try {
                await redis.quit();
            } catch {
                redis.disconnect();
            }
        },
    };
}
