/**
 * Global `afterAll` hook for the `integration` and `perf` projects — release long-lived
 * Prisma connections at the end of every test file.
 *
 * Two singletons need to come down:
 *   1. `prismaTestClient()` from `tests/helpers/db.ts` — the
 *      integration-test client.
 *   2. `prisma` (and `prismaRead`) from `src/lib/prisma.ts` — the app-layer
 *      singletons. Any test that goes through `runInTenantContext` reaches
 *      them, and each holds a Postgres pool open until disconnected.
 *
 * Both calls are no-ops when the underlying client was never materialised.
 *
 * First, the audit stream's buffers are dropped (sub-phase 1.5). Every
 * committed audit row is handed to `streamAuditEvent`, whose 5-second flush
 * timer would otherwise fire after this file's environment is torn down and
 * try to load `@/lib/prisma` to read a stream configuration no suite sets.
 * Sub-phase 1.6 adds the queue drain here.
 *
 * Since 4.1b every act that takes access away publishes a change notice
 * through the shared Redis client (`src/lib/collab/notices.ts`), so a suite
 * that never asked for Redis can open it; it is quit here too, again only
 * when it exists, or its socket keeps Jest from exiting.
 */
import { __resetAuditStreamForTests } from '@/app-layer/events/audit-stream';

import { disconnectTestClient } from '../helpers/db';

afterAll(async () => {
    __resetAuditStreamForTests();
    await disconnectTestClient();
    // Reach for app-layer singletons only if they're already loaded —
    // don't force a fresh import and thereby create a new connection
    // just to close it.
    type Singletons = typeof globalThis & {
        prisma?: { $disconnect?: () => Promise<void> };
        prismaRead?: { $disconnect?: () => Promise<void> };
        __redis_client?: { quit?: () => Promise<unknown> } | null;
        __redis_url?: string;
    };
    const g = globalThis as Singletons;
    for (const client of [g.prisma, g.prismaRead]) {
        if (client && typeof client.$disconnect === 'function') {
            try {
                await client.$disconnect();
            } catch {
                // Best effort — a leaked mid-query disconnect should not
                // surface as a suite failure.
            }
        }
    }
    if (g.__redis_client && typeof g.__redis_client.quit === 'function') {
        try {
            await g.__redis_client.quit();
        } catch {
            // Best effort, as above.
        }
        g.__redis_client = undefined;
        g.__redis_url = undefined;
    }
});
