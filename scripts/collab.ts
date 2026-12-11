/**
 * The collaboration server — standalone process entrypoint (sub-phase 4.1b;
 * docs/collaboration.md; ADR 0015 §9; owner decisions 357 to 363).
 *
 * Runs Hocuspocus (`src/collab/server.ts`) on its public WebSocket port
 * (`COLLAB_PORT`, routed by Caddy under `/collab`) and the private HTTP port
 * (`COLLAB_INTERNAL_PORT`: the app's signed writes and the healthcheck), and
 * subscribes to change notices on Redis. One instance (decision 359).
 *
 * Usage:
 *   npm run collab                   # tsx, from source
 *   node dist/collab.mjs             # the worker image's `collab` service
 *
 * Production refuses to start without the field-encryption key (it writes
 * the encrypted page state), an authenticated Redis and the app's origin.
 * On SIGTERM it stops taking upgrades, stores every page with pending
 * changes and closes its connections within `SHUTDOWN_COLLAB_STORE_MS`, then
 * drains its audit stream and telemetry; editors reconnect to the next
 * container and resend what was not acknowledged.
 *
 * Written fresh for Islestone, after scripts/worker.ts.
 */
import 'dotenv/config';

import { initTelemetry, shutdownTelemetry } from '../src/lib/observability/instrumentation';
import { SHUTDOWN_AUDIT_FLUSH_MS, SHUTDOWN_COLLAB_STORE_MS } from '../src/lib/observability/shutdown-budget';
import { createProcessLogger } from '../src/lib/observability/process-logger';
import { createCollabServer, type CollabServer } from '../src/collab/server';
import { createInternalServer } from '../src/collab/internal-server';
import { subscribeToChangeNotices, type NoticeSubscription } from '../src/lib/live/notice-subscriber';

const log = createProcessLogger('collab');

const REDIS_URL = process.env.REDIS_URL;
const APP_URL = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL;
const PORT = Number(process.env.COLLAB_PORT || 1234);
const INTERNAL_PORT = Number(process.env.COLLAB_INTERNAL_PORT || 1235);

if (!REDIS_URL) {
    log.fatal('REDIS_URL is not set. Cannot start the collaboration server.');
    process.exit(1);
}
if (!APP_URL) {
    log.fatal('APP_URL is not set: the collaboration server admits upgrades from the app\'s own origin only.');
    process.exit(1);
}

/**
 * The E2E server's bypass (4.3c): every spec reaches the collaboration server
 * from the one loopback address, and every item detail now opens a socket
 * (its presence room), so the per-IP upgrade limit would make the specs share
 * one budget and fail by order. As the app's own rate limits, it is lifted
 * only beside `AUTH_TEST_MODE=1` and `NEXT_TEST_MODE=1`, which only the
 * Playwright config sets (`tests/guards/e2e-isolation.test.ts`, rule 3).
 */
const UPGRADE_LIMIT_BYPASSED = process.env.AUTH_TEST_MODE === '1' && process.env.NEXT_TEST_MODE === '1';

async function startupChecks(): Promise<void> {
    if (process.env.NODE_ENV !== 'production') return;
    const { checkProductionEncryptionKey, runEncryptionSentinel } = await import('../src/lib/security/startup-encryption-check');
    const config = checkProductionEncryptionKey(process.env);
    if (!config.ok) throw new Error(config.reason);
    const sentinel = await runEncryptionSentinel();
    if (!sentinel.ok) throw new Error(sentinel.reason);
    log.info('encryption key check passed (presence + sentinel round-trip)');
}

let collab: CollabServer | null = null;
let notices: NoticeSubscription | null = null;
let internal: ReturnType<typeof createInternalServer> | null = null;

async function bootstrap(): Promise<void> {
    await startupChecks();
    await initTelemetry();
    // A page's store path emits PAGE_EDITED (5.1a, decision 634): enqueued here like the app's events.
    const { installAutomationBusDispatcher } = await import('../src/app-layer/automation/bus-bootstrap');
    installAutomationBusDispatcher('worker');
    if (UPGRADE_LIMIT_BYPASSED) log.warn('AUTH_TEST_MODE=1 and NEXT_TEST_MODE=1: the per-IP upgrade limit is off (the E2E server only)');
    collab = createCollabServer({
        allowedOrigin: new URL(APP_URL!).origin,
        port: PORT,
        ...(UPGRADE_LIMIT_BYPASSED ? { upgradesPerIpPerMinute: null } : {}),
    });
    internal = createInternalServer(collab);
    await collab.server.listen();
    await new Promise<void>((resolve) => internal!.listen(INTERNAL_PORT, resolve));
    const server = collab;
    notices = subscribeToChangeNotices(REDIS_URL!, (tenantId, notice) => {
        void server.handleNotice(tenantId, notice);
    });
    await notices.ready;
    log.info({ port: PORT, internalPort: INTERNAL_PORT }, 'collaboration server listening');
}

void bootstrap().catch((err) => {
    log.fatal({ err: err instanceof Error ? err.message : String(err) }, '[startup] FATAL: collaboration server bootstrap failed');
    process.exit(1);
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, 'shutdown signal received — storing pages and closing connections');
    try {
        await Promise.race([
            (async () => {
                await notices?.close();
                await collab?.stop();
                await new Promise<void>((resolve) => (internal ? internal.close(() => resolve()) : resolve()));
            })(),
            new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_COLLAB_STORE_MS)),
        ]);
        const { flushAllAuditStreams } = await import('../src/app-layer/events/audit-stream');
        await Promise.race([
            flushAllAuditStreams().catch(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_AUDIT_FLUSH_MS)),
        ]);
        await shutdownTelemetry().catch(() => undefined);
        log.info('collaboration server shut down');
        process.exit(0);
    } catch (error) {
        log.error({ err: error instanceof Error ? error.message : String(error) }, 'error during shutdown');
        process.exit(1);
    }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
