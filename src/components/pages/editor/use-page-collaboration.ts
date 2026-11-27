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
 *
 * A lapsed token or a rate refusal closes the document; the hook opens it
 * again with a fresh token. Written fresh for Islestone.
 */
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { useEffect, useState } from 'react';
import * as Y from 'yjs';

import { collabUrl } from '@/lib/collab/url';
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

export interface PageCollaboration {
    doc: Y.Doc | null;
    provider: HocuspocusProvider | null;
    status: CollaborationStatus;
    access: CollaborationAccess | null;
}

/** The close reasons the collaboration server sends (`CLOSE` in `src/collab/server.ts`). */
const FOREVER = new Set(['forbidden', 'permission-denied']);
const REOPEN = new Set(['token-expired', 'rate-limited']);

export function usePageCollaboration(pageId: string): PageCollaboration {
    const apiUrl = useTenantApiUrl();
    const [state, setState] = useState<PageCollaboration>({ doc: null, provider: null, status: 'connecting', access: null });
    const [generation, setGeneration] = useState(0);

    useEffect(() => {
        let disposed = false;
        let provider: HocuspocusProvider | null = null;
        let socket: HocuspocusProviderWebsocket | null = null;
        let refresh: ReturnType<typeof setInterval> | null = null;
        const doc = new Y.Doc();
        const tokenUrl = apiUrl(`/pages/${encodeURIComponent(pageId)}/collaboration-token`);
        const update = (patch: Partial<PageCollaboration>) => {
            if (!disposed) setState((prev) => ({ ...prev, ...patch }));
        };
        const stop = (status: CollaborationStatus) => {
            update({ status });
            if (refresh) clearInterval(refresh);
            provider?.destroy();
            socket?.destroy();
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
            socket = new HocuspocusProviderWebsocket({ url: collabUrl() });
            provider = new HocuspocusProvider({
                websocketProvider: socket,
                name: first.documentName,
                document: doc,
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
                    } catch {
                        // Not one of the server's messages.
                    }
                },
                onClose: ({ event }) => {
                    if (FOREVER.has(event.reason)) stop('forbidden');
                    else if (event.reason === 'page-too-large') stop('tooLarge');
                    else if (REOPEN.has(event.reason) && !disposed) {
                        stop('connecting');
                        setGeneration((g) => g + 1);
                    }
                },
            });
            provider.attach();
            refresh = setInterval(() => {
                void provider?.sendToken().catch(() => undefined);
            }, first.refreshInMs);
            update({ doc, provider });
        })();

        return () => {
            disposed = true;
            if (refresh) clearInterval(refresh);
            provider?.destroy();
            socket?.destroy();
            doc.destroy();
        };
    }, [apiUrl, pageId, generation]);

    return state;
}
