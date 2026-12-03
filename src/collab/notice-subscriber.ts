/**
 * The collaboration server's subscription to change notices (sub-phase 4.1b;
 * ADR 0005 §4 and §6.2; owner decision 360).
 *
 * One Redis connection in subscriber mode on every workspace's channel
 * (`NOTICE_CHANNEL_PATTERN`). A message that is not exactly a notice, or on
 * a channel that names no workspace, is dropped. Delivery is at most once: a
 * lost notice is caught by the 60-second token refresh.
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

export function subscribeToChangeNotices(redisUrl: string, onNotice: (tenantId: string, notice: ChangeNotice) => void): NoticeSubscription {
    const redis = new Redis(redisUrl, {
        maxRetriesPerRequest: null,
        enableReadyCheck: true,
        connectTimeout: 10_000,
        connectionName: 'islestone-collab-notices',
        retryStrategy: (times: number) => Math.min(times * 100, 5_000),
    });
    redis.on('error', (err) => {
        logger.warn('collab: notice subscription error; the token refresh is the backstop', { component: 'collab', error: err.message });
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
