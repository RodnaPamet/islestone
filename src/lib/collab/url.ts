/**
 * Where browsers reach the collaboration server (sub-phase 4.1b; decision
 * 358): `NEXT_PUBLIC_COLLAB_URL` when set, else the app's own origin under
 * `/collab` with the WebSocket scheme (`https:` → `wss:`), which production's
 * Caddy routes to the `collab` service before the app.
 *
 * Client-safe: reads `@/env-client` only. The CSP's `connect-src` names the
 * same origin (`collabConnectSource`).
 */
import { env } from '@/env-client';

export function collabUrl(): string {
    if (env.NEXT_PUBLIC_COLLAB_URL) return env.NEXT_PUBLIC_COLLAB_URL;
    const app = new URL(env.NEXT_PUBLIC_APP_URL);
    app.protocol = app.protocol === 'https:' ? 'wss:' : 'ws:';
    app.pathname = '/collab';
    app.search = '';
    app.hash = '';
    return app.toString();
}

/** The collaboration server's origin, for `connect-src` (`wss://host[:port]`), or `null` when unknown. */
export function collabConnectSource(): string | null {
    try {
        return new URL(collabUrl()).origin.replace(/^http/, 'ws');
    } catch {
        return null;
    }
}
