'use client';

/**
 * A page's live document (sub-phase 4.1b; docs/collaboration.md, "The
 * editor's connection"; ADR 0005 §6.2; ADR 0015 §9).
 *
 * Mints a collaboration token (`POST /pages/:id/collaboration-token`), then
 * opens Hocuspocus's provider on the collaboration server
 * (`collabUrl()`), presenting a fresh token on every connect and every 45
 * seconds over the open connection, which the server re-checks each time.
 * What the person may do follows the server: the access the token route and
 * the authentication grant, downgraded live by the server's `access`
 * stateless message; never a role or a key asked in the browser.
 *
 * Status:
 *   - `connecting` until the first sync, `connected` after, `offline` while
 *     the socket is down (the provider reconnects and resends what was not
 *     acknowledged);
 *   - `forbidden` when the token route or the server refuses (the page was
 *     deleted, the person lost access, the session was revoked): the
 *     provider is closed for good;
 *   - `tooLarge` when the page passed its 4 MB cap: later changes are not saved.
 *     A canvas past one of its own caps (4.2b, decision 389) is told so first
 *     (`canvas-full`, the cap, the count and the limit: `full`).
 *
 * Since 4.3c (decision 434) the provider rides the tab's one socket
 * (`acquireCollabSocket`), beside every item's presence room; the hook never
 * opens a socket of its own. A lapsed token or a rate refusal closes the
 * document on that socket; the hook reattaches the same provider, so the same
 * Y.Doc syncs again with a fresh token and nothing typed meanwhile is lost
 * (issue #148: a new document there dropped what the server had not yet
 * taken). Updates are sent in batches of `FLUSH_DELAY_MS`, merged, and the
 * awareness collapsed to its latest state, so fast typing stays well inside
 * the server's rates. The person's `idle` (decision 435) is set in the
 * awareness for "Here now" (`useTabIdle`).
 *
 * Written fresh for Islestone.
 */
import { HocuspocusProvider } from '@hocuspocus/provider';
import { useEffect, useState } from 'react';
import * as Y from 'yjs';

import { acquireCollabSocket, releaseCollabSocket } from '@/lib/collab/shared-socket';
import { useTabIdle } from '@/lib/collab/use-tab-idle';
import { ApiClientError, apiSend } from '@/lib/data/api-client';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

export type CollaborationStatus = 'connecting' | 'connected' | 'offline' | 'forbidden' | 'tooLarge';
export type CollaborationAccess = 'write' | 'read';

interface MintedToken {
    token: string;
    documentName: string;
    access: CollaborationAccess;
    refreshInMs: number;
}

/** The canvas cap a store passed (4.2b, the server's `canvas-full` message). */
export interface CanvasFull {
    cap: 'shapes' | 'bindings' | 'workItemShapes';
    count: number;
    limit: number;
}

export interface PageCollaboration {
    doc: Y.Doc | null;
    provider: HocuspocusProvider | null;
    status: CollaborationStatus;
    access: CollaborationAccess | null;
    /** Set when the server refused a canvas's store past a cap. */
    full: CanvasFull | null;
}

function readCanvasFull(message: { type?: unknown; cap?: unknown; count?: unknown; limit?: unknown }): CanvasFull | null {
    if (message.type !== 'canvas-full') return null;
    const { cap, count, limit } = message;
    if ((cap !== 'shapes' && cap !== 'bindings' && cap !== 'workItemShapes') || typeof count !== 'number' || typeof limit !== 'number') return null;
    return { cap, count, limit };
}

/** The close reasons the collaboration server sends (`CLOSE` in `src/collab/server.ts`). */
const FOREVER = new Set(['forbidden', 'permission-denied']);
/** Reopened on the same document: after a lapsed token at once, after a rate refusal in a second. */
const REOPEN_AFTER_MS: Record<string, number> = { 'token-expired': 0, 'rate-limited': 1_000 };

/** Updates typed within this window go to the server as one merged message (issue #148). */
export const FLUSH_DELAY_MS = 100;

export function usePageCollaboration(pageId: string): PageCollaboration {
    const apiUrl = useTenantApiUrl();
    const [state, setState] = useState<PageCollaboration>({ doc: null, provider: null, status: 'connecting', access: null, full: null });
    const idle = useTabIdle();

    useEffect(() => {
        let disposed = false;
        let provider: HocuspocusProvider | null = null;
        let holdsSocket = false;
        let refresh: ReturnType<typeof setInterval> | null = null;
        let reopen: ReturnType<typeof setTimeout> | null = null;
        const doc = new Y.Doc();
        const tokenUrl = apiUrl(`/pages/${encodeURIComponent(pageId)}/collaboration-token`);
        const update = (patch: Partial<PageCollaboration>) => {
            if (!disposed) setState((prev) => ({ ...prev, ...patch }));
        };
        const release = () => {
            if (refresh) clearInterval(refresh);
            if (reopen) clearTimeout(reopen);
            refresh = null;
            reopen = null;
            provider?.destroy();
            provider = null;
            if (holdsSocket) releaseCollabSocket();
            holdsSocket = false;
        };
        const stop = (status: CollaborationStatus) => {
            update({ status });
            release();
        };
        const mint = async (): Promise<MintedToken> => {
            const minted = await apiSend<MintedToken>('POST', tokenUrl);
            update({ access: minted.access });
            return minted;
        };

        void (async () => {
            update({ doc: null, provider: null, status: 'connecting' });
            let first: MintedToken;
            try {
                first = await mint();
            } catch (err) {
                // A page the person cannot read (404) or a key they lack (403); anything else is the network.
                update({ status: err instanceof ApiClientError && err.status < 500 ? 'forbidden' : 'offline' });
                return;
            }
            if (disposed) return;
            let pending: string | null = first.token;
            const socket = acquireCollabSocket();
            holdsSocket = true;
            const opened: HocuspocusProvider = new HocuspocusProvider({
                websocketProvider: socket,
                name: first.documentName,
                document: doc,
                flushDelay: FLUSH_DELAY_MS,
                token: async () => {
                    if (pending) {
                        const token = pending;
                        pending = null;
                        return token;
                    }
                    try {
                        return (await mint()).token;
                    } catch (err) {
                        if (err instanceof ApiClientError && err.status < 500) stop('forbidden');
                        throw err;
                    }
                },
                onAuthenticated: ({ scope }) => update({ access: scope === 'readonly' ? 'read' : 'write' }),
                onAuthenticationFailed: () => stop('forbidden'),
                onSynced: ({ state: synced }) => {
                    if (synced) update({ status: 'connected' });
                },
                onStatus: ({ status }) => {
                    if (status === 'disconnected') update({ status: 'offline' });
                },
                onStateless: ({ payload }) => {
                    try {
                        const message = JSON.parse(payload) as { type?: unknown; access?: unknown };
                        if (message.type === 'access' && (message.access === 'read' || message.access === 'write')) update({ access: message.access });
                        const full = readCanvasFull(message as Parameters<typeof readCanvasFull>[0]);
                        if (full) update({ full });
                    } catch {
                        // Not one of the server's messages.
                    }
                },
                onClose: ({ event }) => {
                    if (FOREVER.has(event.reason)) stop('forbidden');
                    else if (event.reason === 'page-too-large') stop('tooLarge');
                    else if (event.reason in REOPEN_AFTER_MS && !disposed && !reopen) {
                        // The server closed this document only; the socket and the others on it stay.
                        // Reattach the same provider and document: the sync sends what the server lacks.
                        update({ status: 'connecting' });
                        reopen = setTimeout(() => {
                            reopen = null;
                            if (disposed || provider !== opened) return;
                            opened.detach();
                            opened.attach();
                        }, REOPEN_AFTER_MS[event.reason]);
                    }
                },
            });
            provider = opened;
            opened.attach();
            refresh = setInterval(() => {
                void provider?.sendToken().catch(() => undefined);
            }, first.refreshInMs);
            update({ doc, provider: opened });
        })();

        return () => {
            disposed = true;
            release();
            doc.destroy();
        };
    }, [apiUrl, pageId]);

    // Idle (decision 435) rides the person's awareness state; the server keeps the user its own.
    useEffect(() => {
        state.provider?.setAwarenessField('idle', idle);
    }, [state.provider, idle]);

    return state;
}
