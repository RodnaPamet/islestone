'use client';

/**
 * An item's presence room, joined while its detail (page or sheet) is open
 * (sub-phase 4.3c; owner decisions 433 to 436; docs/collaboration.md,
 * "Presence").
 *
 * Mints a presence token (`POST /work-items/:id/presence-token`, the
 * server's `work_items.view` and the item's visibility), attaches a provider
 * for `<tenantId>/item/<itemId>` to the tab's one socket
 * (`acquireCollabSocket`), presents a fresh token every 45 seconds, and
 * publishes only `doing` and `idle` in its awareness state: the server sets
 * who the person is, and keeps nothing else (decision 435). The room's
 * document carries no content and is never written to. It answers the people
 * "Here now" shows (`hereNowPeople`), never the viewer.
 *
 * A refusal (the item is gone or no longer readable, the person was removed,
 * the session ended) leaves the room for good and shows nobody; a lapsed
 * token or a rate refusal rejoins with a fresh one.
 *
 * Written fresh for Islestone.
 */
import { HocuspocusProvider } from '@hocuspocus/provider';
import { useEffect, useState } from 'react';
import * as Y from 'yjs';

import { hereNowPeople, type HereNowPeople, type PresenceDoing } from '@/lib/collab/presence';
import { acquireCollabSocket, releaseCollabSocket } from '@/lib/collab/shared-socket';
import { useTabIdle } from '@/lib/collab/use-tab-idle';
import { ApiClientError, apiSend } from '@/lib/data/api-client';
import { useCurrentUserId, useTenantApiUrl } from '@/lib/tenant-context-provider';

interface MintedPresenceToken {
    token: string;
    documentName: string;
    refreshInMs: number;
}

const NOBODY: HereNowPeople = { shown: [], more: [] };
const FOREVER = new Set(['forbidden', 'permission-denied', 'presence-only']);
const REJOIN_AFTER_MS: Record<string, number> = { 'token-expired': 0, 'rate-limited': 1_000 };

export function useItemPresence(workItemId: string, doing: PresenceDoing): HereNowPeople {
    const apiUrl = useTenantApiUrl();
    const viewerUserId = useCurrentUserId();
    const idle = useTabIdle();
    const [provider, setProvider] = useState<HocuspocusProvider | null>(null);
    const [people, setPeople] = useState<HereNowPeople>(NOBODY);

    useEffect(() => {
        let disposed = false;
        let opened: HocuspocusProvider | null = null;
        let holdsSocket = false;
        let refresh: ReturnType<typeof setInterval> | null = null;
        let rejoin: ReturnType<typeof setTimeout> | null = null;
        const doc = new Y.Doc();
        const tokenUrl = apiUrl(`/work-items/${encodeURIComponent(workItemId)}/presence-token`);
        const leave = () => {
            if (refresh) clearInterval(refresh);
            if (rejoin) clearTimeout(rejoin);
            refresh = null;
            rejoin = null;
            opened?.destroy();
            opened = null;
            if (holdsSocket) releaseCollabSocket();
            holdsSocket = false;
            if (!disposed) {
                setProvider(null);
                setPeople(NOBODY);
            }
        };

        void (async () => {
            let first: MintedPresenceToken;
            try {
                first = await apiSend<MintedPresenceToken>('POST', tokenUrl);
            } catch {
                // Not readable, or the network: nobody is shown.
                return;
            }
            if (disposed) return;
            let pending: string | null = first.token;
            const socket = acquireCollabSocket();
            holdsSocket = true;
            const room: HocuspocusProvider = new HocuspocusProvider({
                websocketProvider: socket,
                name: first.documentName,
                document: doc,
                // Awareness is the room's only traffic; batching collapses a burst to its latest state.
                flushDelay: 250,
                token: async () => {
                    if (pending) {
                        const token = pending;
                        pending = null;
                        return token;
                    }
                    try {
                        return (await apiSend<MintedPresenceToken>('POST', tokenUrl)).token;
                    } catch (err) {
                        if (err instanceof ApiClientError && err.status < 500) leave();
                        throw err;
                    }
                },
                onAuthenticationFailed: () => leave(),
                onClose: ({ event }) => {
                    if (FOREVER.has(event.reason)) leave();
                    else if (event.reason in REJOIN_AFTER_MS && !disposed && !rejoin) {
                        rejoin = setTimeout(() => {
                            rejoin = null;
                            if (disposed || opened !== room) return;
                            room.detach();
                            room.attach();
                        }, REJOIN_AFTER_MS[event.reason]);
                    }
                },
            });
            opened = room;
            room.attach();
            refresh = setInterval(() => {
                void room.sendToken().catch(() => undefined);
            }, first.refreshInMs);
            setProvider(room);
        })();

        return () => {
            disposed = true;
            leave();
            doc.destroy();
        };
    }, [apiUrl, workItemId]);

    // What the person is doing and whether they are idle: the only fields this side sends.
    useEffect(() => {
        provider?.awareness?.setLocalState({ doing, idle });
    }, [provider, doing, idle]);

    useEffect(() => {
        const awareness = provider?.awareness;
        if (!awareness) return;
        const read = () => setPeople(hereNowPeople(awareness.getStates() as Map<number, Record<string, unknown>>, viewerUserId, { withDoing: true }));
        read();
        awareness.on('change', read);
        return () => awareness.off('change', read);
    }, [provider, viewerUserId]);

    return people;
}
