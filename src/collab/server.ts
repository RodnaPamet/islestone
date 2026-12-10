/**
 * The collaboration server (sub-phase 4.1b; docs/collaboration.md;
 * docs/porting/maps/4.1.md, "Collaboration (4.1b)"; ADR 0005 §6; ADR 0015
 * §9; owner decisions 357 to 363).
 *
 * Hocuspocus 4 over Yjs, one instance (decision 359), documents in memory,
 * started by `scripts/collab.ts` as the `collab` service from the worker
 * image (decision 357). Two listeners:
 *
 *   - the PUBLIC WebSocket port Caddy routes `/collab/*` to (decision 358).
 *     The upgrade is refused (403) unless its `Origin` is the app's own, and
 *     past 30 upgrades a minute from one address (429). Every page connection
 *     then authenticates with a collaboration token (`src/lib/collab/token.ts`):
 *     its MAC and age, the document name equal to the token's
 *     (`<tenantId>/page/<pageId>`), the connection caps, and
 *     `authorizeCollaboration`, which re-reads the session, the membership
 *     and the page. A `read` connection is read-only: Hocuspocus applies none
 *     of its updates.
 *   - the PRIVATE HTTP port (`src/collab/internal-server.ts`): the app's
 *     HMAC-signed server-side writes and the healthcheck. Caddy never routes it.
 *
 * Staying authorised: the editor sends a fresh token every 45 seconds; each
 * refresh re-runs every check and may downgrade `write` to `read` (or back,
 * when the new token says `write`); a connection whose token is not
 * refreshed within its 60 seconds is closed by the sweep. Change notices
 * (`src/lib/collab/notices.ts`) re-check the connections they name at once.
 *
 * Untrusted content (ADR 0005 §6.7): a frame is bounded before
 * authentication (`maxPayload`); every message by size and rate per
 * connection; awareness by size and rate, its user rewritten to the
 * connection's person with the name the server read; the state's size on
 * load and store (4 MB: past it the page stops taking updates and its
 * connections are told why); projections validated on store.
 *
 * Versions (4.1e, `docs/pages.md`, "Versions"): a save or a restore through
 * the private port asks the next store to record a version
 * (`requestVersion`); the store hook passes the requests to the store path,
 * which writes them in the store's own transaction, and answers each with
 * the version it wrote. A store that fails drops a save (its caller answers
 * 503) and keeps a restore's request for the next store, because the
 * restored content is already in the live document.
 *
 * Presence (4.3c, `docs/collaboration.md`, "Presence"; ADR 0005 §5 R1;
 * decisions 433 to 436 and 438): an item's presence room is a document named
 * `<tenantId>/item/<workItemId>`, authenticated with a presence token
 * (`verifyPresenceToken`) and `authorizeItemPresence` (the session, the
 * membership holding `work_items.view`, the item under visibility), always
 * read-only, never loaded from or stored to the database, carrying no Yjs
 * content (a content update closes its connection, `presence-only`) and
 * awareness only, each state kept to the user the server sets and the
 * client's `doing` and `idle` (`itemPresenceState`). One socket per tab
 * carries every page and room (decision 434): each document is its own
 * connection, with its own rates, and the caps count documents across a
 * person's sockets. An awareness update past its rate is dropped, never the
 * connection closed (issue #148).
 *
 * Canvases (4.2b, `docs/canvas.md`, "Collaboration"; ADR 0016 §3; decisions
 * 387 to 390): a canvas is a page, so its document has the page's name, token,
 * checks and caps. The page's kind is read from the database on load, never
 * from a client: a canvas's document is stored through `storeCanvasContent`
 * (projected over the canvas schema, refused past a canvas cap, when the
 * editors are sent `canvas-full` with the cap and the count, then closed as
 * `page-too-large`), and its awareness states are kept to the user, `idle`
 * and the `canvas` pointer and selection (`canvasPresenceState`). Since 4.2d
 * a canvas's store also writes its versions, answering a version request from
 * the private port as a text page's store does.
 *
 * Logs carry connection ids, page ids, sizes and reasons; never an update, a
 * projection, a name or a token. Written fresh for Islestone.
 */
import { Server, type Hocuspocus } from '@hocuspocus/server';
import type { IncomingMessage } from 'node:http';
import * as Y from 'yjs';

import { COLLAB_LIMITS, AuditWindow, ConnectionRate, ConnectionRegistry, WindowCounter } from './limits';
import { logger } from '@/lib/observability/logger';
import { recordCanvasRecordsRefused, recordCanvasStoreRefused, recordCollabRefusal, recordCollabStore, startCollabConnectionsReporting } from '@/lib/observability/metrics';
import { ClientClaims, mentionDelta, mentionNodesOf } from './attribution';
import {
    parseItemDocumentName,
    parsePageDocumentName,
    verifyCollabToken,
    verifyPresenceToken,
    type CollabAccess,
    type CollabTokenClaims,
    type PresenceTokenClaims,
} from '@/lib/collab/token';
import { canvasPresenceState, itemPresenceState } from '@/lib/collab/presence';
import { canvasDropTotal } from '@/lib/canvas/projection';
import { upgradeCanvasDoc } from '@/lib/canvas/schema-upgrade';
import { authorizeItemPresence } from '@/app-layer/usecases/work-item-presence';
import type { ChangeNotice } from '@/lib/collab/notices';
import { pageOpTouchesAccess } from '@/lib/live/notice-schema';
import type { PageVersionRequest } from '@/app-layer/domain/page-version';
import {
    authorizeCollaboration,
    loadPageContentState,
    storeCanvasContent,
    storePageContent,
} from '@/app-layer/usecases/page-collaboration';

/** Close events the editor reads (`src/components/pages/editor/use-page-collaboration.ts`). */
export const CLOSE = {
    /** The token, the session, the membership or the page no longer admits the connection. */
    forbidden: { code: 4403, reason: 'forbidden' },
    /** The token was not refreshed in time. */
    expired: { code: 4401, reason: 'token-expired' },
    /** A message past its size or rate cap. */
    tooFast: { code: 4429, reason: 'rate-limited' },
    /** The page's state passed the cap: later changes are not saved. */
    tooLarge: { code: 4413, reason: 'page-too-large' },
    /** Content sent to an item's presence room, which carries presence only (4.3c). */
    presenceOnly: { code: 4400, reason: 'presence-only' },
} as const;

/** What a page connection carries (Hocuspocus's context). */
export interface PageConnectionContext {
    kind: 'page';
    tenantId: string;
    pageId: string;
    userId: string;
    socketId: string;
    /** The page's kind as the server read it (4.2b): a canvas's awareness is kept to its pointer and selection. */
    pageKind: 'TEXT' | 'CANVAS';
    /** Mutable: Hocuspocus copies the context object once, so refreshes write here. */
    state: {
        claims: CollabTokenClaims;
        access: CollabAccess;
        expiresAt: number;
        displayName: string;
        rate: ConnectionRate;
        awarenessClientId: number | null;
    };
}

/** What an item's presence-room connection carries (4.3c). */
export interface ItemConnectionContext {
    kind: 'item';
    tenantId: string;
    workItemId: string;
    userId: string;
    socketId: string;
    /** Mutable, as a page connection's. */
    state: {
        claims: PresenceTokenClaims;
        expiresAt: number;
        displayName: string;
        /** The item's project, as the last authorisation read it (a project's delete re-checks the room). */
        projectId: string;
        rate: ConnectionRate;
        awarenessClientId: number | null;
    };
}

/** What the server-side write path's direct connection carries. */
export interface DirectConnectionContext {
    kind: 'direct';
    tenantId: string;
    pageId: string;
    userId: string;
}

type Context = PageConnectionContext | ItemConnectionContext | DirectConnectionContext;
type PersonContext = PageConnectionContext | ItemConnectionContext;

export interface CollabServerOptions {
    /** The app's origin; an upgrade with any other `Origin` is refused. */
    allowedOrigin: string;
    /** The public port (`listen()` without an argument uses it; 0 picks a free one, for tests). */
    port?: number;
    /** Debounce and its ceiling for stores (Hocuspocus's defaults: 2 s and 10 s). */
    debounceMs?: number;
    maxDebounceMs?: number;
    /** How often the sweep closes connections whose token lapsed. */
    sweepMs?: number;
    /**
     * WebSocket upgrades per IP address per minute; `null` takes none away (the
     * E2E server only, where every spec shares the loopback address, as the
     * app's own limits are bypassed there: `scripts/collab.ts`).
     */
    upgradesPerIpPerMinute?: number | null;
    now?: () => number;
}

interface DocState {
    contributors: Set<string>;
    lastVector: Uint8Array | null;
    overCap: boolean;
    /** Which person each Yjs client id belongs to (4.1c, `attribution.ts`). */
    claims: ClientClaims;
    /** The person mention nodes the last store (or the load) saw. */
    seenMentions: Set<string>;
    /** Versions asked for through the private port, for the next store (4.1e). */
    pending: PendingVersion[];
    /** The page's kind, read on load (4.2b); a text page until then. */
    kind: 'TEXT' | 'CANVAS';
}

/** What a requested version came to: the version the store wrote, or nothing when it failed. */
export interface VersionOutcome {
    stored: boolean;
    version: { id: string; number: number } | null;
}

interface PendingVersion {
    request: PageVersionRequest;
    resolve: (outcome: VersionOutcome) => void;
}

function connectionKey(socketId: string, documentName: string): string {
    return `${socketId}|${documentName}`;
}

/** The client address: the first `X-Forwarded-For` entry Caddy sets from the connection, else the socket's. */
export function clientAddress(request: IncomingMessage): string {
    const forwarded = request.headers['x-forwarded-for'];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
    return first || request.socket.remoteAddress || 'unknown';
}

function refuseUpgrade(socket: { write: (s: string) => void; destroy: () => void }, status: 403 | 429, reason: string): Promise<never> {
    recordCollabRefusal(reason);
    socket.write(`HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Too Many Requests'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
    // Hocuspocus stops the upgrade on a rejection and rethrows only a truthy one.
     
    return Promise.reject(null);
}

function deny(reason: string): Error & { reason: string } {
    recordCollabRefusal(reason);
    return Object.assign(new Error('permission-denied'), { reason: 'permission-denied' });
}

function isPage(context: unknown): context is PageConnectionContext {
    return !!context && typeof context === 'object' && (context as { kind?: unknown }).kind === 'page';
}

function isItem(context: unknown): context is ItemConnectionContext {
    return !!context && typeof context === 'object' && (context as { kind?: unknown }).kind === 'item';
}

/** A person's connection: a page's or an item's presence room (never the direct connection). */
function isPerson(context: unknown): context is PersonContext {
    return isPage(context) || isItem(context);
}

/** Does an update carry content: any struct or any deletion? An unreadable one does. */
function carriesContent(update: Uint8Array): boolean {
    try {
        const { structs, ds } = Y.decodeUpdate(update);
        return structs.length > 0 || ds.clients.size > 0;
    } catch {
        return true;
    }
}

function sameBytes(a: Uint8Array | null, b: Uint8Array): boolean {
    return !!a && a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);
}

/** A colour for a person's caret, from their id (never chosen by a client). */
function caretColour(userId: string): string {
    let h = 0;
    for (const ch of userId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return `hsl(${h % 360} 70% 45%)`;
}

export interface CollabServer {
    server: Server<Context>;
    hocuspocus: Hocuspocus<Context>;
    /** Re-check the connections a notice names (the Redis subscriber calls this). */
    handleNotice(tenantId: string, notice: ChangeNotice): Promise<void>;
    /** Close the connections whose token lapsed (the sweep calls this). */
    sweep(): void;
    /** Stop: no new upgrades, store what is pending, close every connection. */
    stop(): Promise<void>;
    /**
     * Ask the next store of a loaded document to record a version (4.1e). The
     * caller holds a direct connection and disconnects it, which stores at
     * once; the promise settles when that store has run.
     */
    requestVersion(documentName: string, request: PageVersionRequest): Promise<VersionOutcome>;
    /** Who has changed the live document since its last store (a restore's before-version names them). */
    editorsOf(documentName: string): string[];
    /** Is a loaded document past a cap (its state's or a canvas's): it takes no further change. */
    isOverCap(documentName: string): boolean;
}

export function createCollabServer(options: CollabServerOptions): CollabServer {
    const now = options.now ?? Date.now;
    const upgradeLimit = options.upgradesPerIpPerMinute === undefined ? COLLAB_LIMITS.upgradesPerIpPerMinute : options.upgradesPerIpPerMinute;
    const upgrades = upgradeLimit === null ? null : new WindowCounter(upgradeLimit, 60_000);
    const registry = new ConnectionRegistry();
    const auditWindow = new AuditWindow();
    const docs = new Map<string, DocState>();
    const docState = (name: string): DocState => {
        let s = docs.get(name);
        if (!s) {
            s = { contributors: new Set(), lastVector: null, overCap: false, claims: new ClientClaims(), seenMentions: new Set(), pending: [], kind: 'TEXT' };
            docs.set(name, s);
        }
        return s;
    };
    let sweepTimer: NodeJS.Timeout | null = null;
    // Pages and presence rooms are counted apart, for H4 (decision 438).
    startCollabConnectionsReporting(() => ({ page: registry.count('page'), item: registry.count('item') }));

    async function reauthorize(connection: { context: unknown; readOnly: boolean; close: (e?: { code: number; reason: string }) => void; sendStateless: (p: string) => void }): Promise<void> {
        const context = connection.context;
        if (isItem(context)) {
            const result = await authorizeItemPresence(context.state.claims);
            if (!result.ok) {
                recordCollabRefusal(`item_revoked_${result.reason.toLowerCase()}`);
                connection.close(CLOSE.forbidden);
                return;
            }
            context.state.displayName = result.displayName;
            context.state.projectId = result.projectId;
            return;
        }
        if (!isPage(context)) return;
        const result = await authorizeCollaboration(context.state.claims);
        if (!result.ok) {
            recordCollabRefusal(`revoked_${result.reason.toLowerCase()}`);
            connection.close(CLOSE.forbidden);
            return;
        }
        applyAccess(connection, context, result.access);
    }

    function applyAccess(connection: { readOnly: boolean; sendStateless: (p: string) => void }, context: PageConnectionContext, access: CollabAccess): void {
        const changed = context.state.access !== access;
        context.state.access = access;
        connection.readOnly = access === 'read';
        if (changed) connection.sendStateless(JSON.stringify({ type: 'access', access }));
    }

    /** An item's presence room (4.3c): its token, its name, the caps, then the item branch's authorisation. */
    async function authenticateItem(
        token: string,
        room: { tenantId: string; workItemId: string },
        socketId: string,
        connectionConfig: { readOnly: boolean },
    ): Promise<ItemConnectionContext> {
        const checked = verifyPresenceToken(token, now());
        if (!checked.ok) throw deny(`item_token_${checked.reason.toLowerCase()}`);
        const claims = checked.claims;
        // A name alone grants nothing: the token must name it.
        if (room.tenantId !== claims.tenantId || room.workItemId !== claims.workItemId) throw deny('item_token_document');
        const capped = registry.refusal(claims.tenantId, claims.userId);
        if (capped) throw deny(capped.toLowerCase());
        const result = await authorizeItemPresence(claims);
        if (!result.ok) throw deny(`item_auth_${result.reason.toLowerCase()}`);
        // A room takes no content from anyone.
        connectionConfig.readOnly = true;
        return {
            kind: 'item',
            tenantId: claims.tenantId,
            workItemId: claims.workItemId,
            userId: claims.userId,
            socketId,
            state: {
                claims,
                expiresAt: claims.issuedAt + 60_000,
                displayName: result.displayName,
                projectId: result.projectId,
                rate: new ConnectionRate(now()),
                awarenessClientId: null,
            },
        };
    }

    const server = new Server<Context>({
        name: 'islestone-collab',
        port: options.port ?? 1234,
        quiet: true,
        stopOnSignals: false,
        debounce: options.debounceMs ?? 2_000,
        maxDebounce: options.maxDebounceMs ?? 10_000,
        // A frame past the cap is refused by the socket server, before authentication.
        websocketOptions: { maxPayload: COLLAB_LIMITS.messageBytes },
        maxUnauthenticatedQueueSize: COLLAB_LIMITS.messageBytes,

        async onUpgrade({ request, socket }) {
            if (request.headers.origin !== options.allowedOrigin) return refuseUpgrade(socket, 403, 'origin');
            if (upgrades && !upgrades.hit(clientAddress(request), now())) return refuseUpgrade(socket, 429, 'upgrade_rate');
        },

        async onRequest({ response }) {
            // The public port speaks WebSocket only.
            response.writeHead(404, { 'Content-Type': 'text/plain' });
            response.end('Not found');
             
            return Promise.reject(null);
        },

        async onAuthenticate({ token, documentName, connectionConfig, socketId }) {
            const room = parseItemDocumentName(documentName);
            if (room) return authenticateItem(token, room, socketId, connectionConfig);
            const checked = verifyCollabToken(token, now());
            if (!checked.ok) throw deny(`token_${checked.reason.toLowerCase()}`);
            const claims = checked.claims;
            const named = parsePageDocumentName(documentName);
            // A name alone grants nothing: the token must name it (ADR 0005 §6.2).
            if (!named || named.tenantId !== claims.tenantId || named.pageId !== claims.pageId) throw deny('token_document');
            const capped = registry.refusal(claims.tenantId, claims.userId);
            if (capped) throw deny(capped.toLowerCase());
            const result = await authorizeCollaboration(claims);
            if (!result.ok) throw deny(`auth_${result.reason.toLowerCase()}`);
            connectionConfig.readOnly = result.access === 'read';
            const context: PageConnectionContext = {
                kind: 'page',
                tenantId: claims.tenantId,
                pageId: claims.pageId,
                userId: claims.userId,
                socketId,
                pageKind: result.kind,
                state: {
                    claims,
                    access: result.access,
                    expiresAt: claims.issuedAt + 60_000,
                    displayName: result.displayName,
                    rate: new ConnectionRate(now()),
                    awarenessClientId: null,
                },
            };
            return context;
        },

        async connected({ context, documentName, socketId }) {
            if (isPerson(context)) registry.add(connectionKey(socketId, documentName), context.tenantId, context.userId, context.kind);
        },

        async onDisconnect({ documentName, socketId }) {
            registry.remove(connectionKey(socketId, documentName));
        },

        async onTokenSync({ token, connection }) {
            const context = connection.context;
            if (isItem(context)) {
                const checked = verifyPresenceToken(token, now());
                if (!checked.ok) throw deny(`item_refresh_${checked.reason.toLowerCase()}`);
                const claims = checked.claims;
                if (claims.tenantId !== context.tenantId || claims.workItemId !== context.workItemId || claims.userId !== context.userId) {
                    throw deny('item_refresh_identity');
                }
                const result = await authorizeItemPresence(claims);
                if (!result.ok) throw deny(`item_refresh_${result.reason.toLowerCase()}`);
                context.state.claims = claims;
                context.state.expiresAt = claims.issuedAt + 60_000;
                context.state.displayName = result.displayName;
                context.state.projectId = result.projectId;
                return;
            }
            if (!isPage(context)) return;
            const checked = verifyCollabToken(token, now());
            if (!checked.ok) throw deny(`refresh_${checked.reason.toLowerCase()}`);
            const claims = checked.claims;
            if (claims.tenantId !== context.tenantId || claims.pageId !== context.pageId || claims.userId !== context.userId) {
                throw deny('refresh_identity');
            }
            const result = await authorizeCollaboration(claims);
            if (!result.ok) throw deny(`refresh_${result.reason.toLowerCase()}`);
            context.state.claims = claims;
            context.state.expiresAt = claims.issuedAt + 60_000;
            context.state.displayName = result.displayName;
            applyAccess(connection, context, result.access);
        },

        async onLoadDocument({ document, documentName }) {
            // A presence room is never loaded from the database: it starts, and stays, empty.
            if (parseItemDocumentName(documentName)) return document;
            const named = parsePageDocumentName(documentName);
            if (!named) throw deny('document_name');
            const { state, stateBytes, kind } = await loadPageContentState(named.tenantId, named.pageId);
            if (stateBytes > COLLAB_LIMITS.stateBytes || (state && state.byteLength > COLLAB_LIMITS.stateBytes)) {
                logger.warn('collab: a stored page state is past the cap; not loaded', { component: 'collab', pageId: named.pageId, stateBytes });
                throw deny('state_too_large');
            }
            if (state) Y.applyUpdate(document, state);
            const s = docState(documentName);
            s.kind = kind ?? 'TEXT';
            // A canvas stored at an earlier revision is carried to this one before
            // any client syncs it (4.2c, decision 387: the server's tested transform).
            if (s.kind === 'CANVAS') {
                const upgraded = upgradeCanvasDoc(document);
                if (upgraded) logger.info('collab: canvas carried to the current schema revision', { component: 'collab', pageId: named.pageId, ...upgraded });
            }
            s.lastVector = Y.encodeStateVector(document);
            // The server's own document writes for nobody (the direct connection, decision 361);
            // the mentions already stored were recorded when they were written.
            s.claims.reserve(document.clientID);
            s.seenMentions = new Set(mentionNodesOf(document).map((n) => n.key));
            return document;
        },

        async beforeHandleMessage({ connection, update }) {
            const context = connection.context;
            // Per document on a socket (decision 438): each document's connection holds its own rates.
            if (!isPerson(context)) return;
            const refusal = context.state.rate.message(update.byteLength, now());
            if (refusal) {
                recordCollabRefusal(refusal.toLowerCase());
                throw { ...CLOSE.tooFast };
            }
        },

        async beforeSync({ connection, type, documentName, document, payload }) {
            if (type !== 1 && type !== 2) return;
            // A presence room carries no content: an empty sync answer passes, anything else closes the connection.
            if (isItem(connection.context)) {
                if (carriesContent(payload)) {
                    recordCollabRefusal('presence_only');
                    throw { ...CLOSE.presenceOnly };
                }
                return;
            }
            // A read-only connection's content is never applied, so it claims nothing.
            if (connection.readOnly) return;
            const s = docState(documentName);
            // Sync step 2 and updates carry content; refuse them once the page is past the cap.
            if (s.overCap) {
                recordCollabRefusal('state_too_large');
                throw { ...CLOSE.tooLarge };
            }
            // Nobody writes as someone else (decision 129, 4.1c): the structs this update adds
            // must come from client ids that are unclaimed or the connection's person's.
            const context = connection.context;
            if (!isPage(context)) return;
            const outcome = s.claims.admit(document, payload, context.userId);
            if (!outcome.ok) {
                recordCollabRefusal('client_claimed');
                throw { ...CLOSE.forbidden };
            }
        },

        async beforeHandleAwareness({ context, states, removedClients }) {
            if (!isPerson(context)) return;
            if (!context.state.rate.awarenessUpdate(now())) {
                // Past its rate the update is dropped, never the connection closed: an
                // awareness flood costs a client its presence updates, not its edits
                // (decision 362's "the update refused"; issue #148). A removal still passes.
                recordCollabRefusal('awareness_rate');
                states.clear();
            }
            for (const [clientId, state] of states) {
                // One awareness client per connection: the first it uses. Another's is dropped.
                context.state.awarenessClientId ??= clientId;
                if (clientId !== context.state.awarenessClientId || JSON.stringify(state).length > COLLAB_LIMITS.awarenessBytes) {
                    recordCollabRefusal('awareness_state');
                    states.delete(clientId);
                    continue;
                }
                // A person cannot appear as someone else: the user is the connection's,
                // named as the server read it (ADR 0005 §5).
                const user = { id: context.userId, name: context.state.displayName, color: caretColour(context.userId) };
                // An item's state is who, what they are doing and whether they are idle; nothing else (decision 435).
                if (isItem(context)) states.set(clientId, itemPresenceState(state, user));
                // A canvas's: who, idle, and where on the canvas (decision 390); nothing else.
                else if (context.pageKind === 'CANVAS') states.set(clientId, canvasPresenceState(state, user));
                else state.user = user;
            }
            for (const clientId of removedClients) {
                if (clientId !== context.state.awarenessClientId) removedClients.delete(clientId);
            }
        },

        async onChange({ documentName, context }) {
            const userId = (context as Context | undefined)?.userId;
            if (userId) docState(documentName).contributors.add(userId);
        },

        async onStoreDocument({ document, documentName }) {
            // A presence room is never stored (decision 434): nothing is written for one.
            if (parseItemDocumentName(documentName)) return;
            const named = parsePageDocumentName(documentName);
            if (!named) return;
            const s = docState(documentName);
            const started = now();
            const vector = Y.encodeStateVector(document);
            const unchanged = sameBytes(s.lastVector, vector);
            const pending = s.pending.splice(0);
            // A save is dropped when its store fails (its caller answers 503); a restore's request
            // waits for the next store, since the restored content is already in the document.
            const failPending = () => {
                s.pending.unshift(...pending.filter((p) => p.request.origin === 'BEFORE_RESTORE'));
                for (const p of pending) p.resolve({ stored: false, version: null });
            };
            if (unchanged && s.contributors.size === 0 && pending.length === 0) {
                recordCollabStore({ outcome: 'unchanged', durationMs: 0, stateBytes: 0 });
                return;
            }
            const state = Y.encodeStateAsUpdate(document);
            if (state.byteLength > COLLAB_LIMITS.stateBytes) {
                failPending();
                s.overCap = true;
                recordCollabRefusal('state_too_large');
                recordCollabStore({ outcome: 'refused', durationMs: now() - started, stateBytes: state.byteLength });
                logger.warn('collab: page state past the cap; not stored', { component: 'collab', pageId: named.pageId, stateBytes: state.byteLength });
                for (const connection of document.getConnections()) connection.close(CLOSE.tooLarge);
                return;
            }
            const contributors = [...s.contributors];
            if (s.kind === 'CANVAS') {
                // A canvas's versions are planned and written by its store, as a text page's (4.2d).
                const due = auditWindow.takeDue(named.pageId, contributors, now());
                try {
                    const outcome = await storeCanvasContent({
                        tenantId: named.tenantId,
                        pageId: named.pageId,
                        state,
                        auditFor: due,
                        contributors,
                        versionRequests: pending.map((p) => p.request),
                        contentChanged: !unchanged,
                    });
                    if (outcome.over) {
                        failPending();
                        auditWindow.release(named.pageId, due);
                        s.overCap = true;
                        recordCollabRefusal(`canvas_${outcome.over.cap.toLowerCase()}`);
                        recordCanvasStoreRefused(outcome.over.cap);
                        recordCollabStore({ outcome: 'refused', durationMs: now() - started, stateBytes: state.byteLength });
                        logger.warn('collab: canvas past a cap; not stored', { component: 'collab', pageId: named.pageId, ...outcome.over });
                        const notice = JSON.stringify({ type: 'canvas-full', ...outcome.over });
                        for (const connection of document.getConnections()) {
                            connection.sendStateless(notice);
                            connection.close(CLOSE.tooLarge);
                        }
                        return;
                    }
                    pending.forEach((p, i) => {
                        const version = outcome.versions.find((v) => v.request === i);
                        p.resolve({ stored: outcome.stored, version: version ? { id: version.id, number: version.number } : null });
                    });
                    s.lastVector = vector;
                    for (const c of contributors) s.contributors.delete(c);
                    recordCollabStore({ outcome: outcome.stored ? 'stored' : 'refused', durationMs: now() - started, stateBytes: state.byteLength });
                    const dropped = canvasDropTotal(outcome.drops);
                    if (dropped > 0) {
                        for (const [reason, count] of Object.entries(outcome.drops)) recordCanvasRecordsRefused(reason, count);
                        logger.info('collab: stored a canvas with records the schema refused', { component: 'collab', pageId: named.pageId, ...outcome.drops });
                    }
                } catch (err) {
                    failPending();
                    auditWindow.release(named.pageId, due);
                    recordCollabStore({ outcome: 'failed', durationMs: now() - started, stateBytes: state.byteLength });
                    logger.error('collab: canvas store failed', { component: 'collab', pageId: named.pageId, error: err instanceof Error ? err.message : String(err) });
                    throw err;
                }
                return;
            }
            const due = auditWindow.takeDue(named.pageId, contributors, now());
            try {
                const delta = mentionDelta(document, s.seenMentions, s.claims);
                const outcome = await storePageContent({
                    tenantId: named.tenantId,
                    pageId: named.pageId,
                    state,
                    auditFor: due,
                    mentions: { named: delta.named, added: delta.added },
                    contributors,
                    versionRequests: pending.map((p) => p.request),
                    contentChanged: !unchanged,
                });
                pending.forEach((p, i) => {
                    const version = outcome.versions.find((v) => v.request === i);
                    p.resolve({ stored: outcome.stored, version: version ? { id: version.id, number: version.number } : null });
                });
                s.lastVector = vector;
                s.seenMentions = delta.seen;
                for (const c of contributors) s.contributors.delete(c);
                recordCollabStore({ outcome: outcome.stored ? 'stored' : 'refused', durationMs: now() - started, stateBytes: state.byteLength });
                const dropped = outcome.drops.nodes + outcome.drops.marks + outcome.drops.attributes + outcome.drops.links;
                if (!outcome.projected || dropped > 0) {
                    logger.info('collab: stored with content the schema refused', {
                        component: 'collab',
                        pageId: named.pageId,
                        projected: outcome.projected,
                        ...outcome.drops,
                    });
                }
            } catch (err) {
                failPending();
                auditWindow.release(named.pageId, due);
                recordCollabStore({ outcome: 'failed', durationMs: now() - started, stateBytes: state.byteLength });
                logger.error('collab: store failed', { component: 'collab', pageId: named.pageId, error: err instanceof Error ? err.message : String(err) });
                throw err;
            }
        },

        async afterUnloadDocument({ documentName }) {
            docs.delete(documentName);
        },
    });

    const hocuspocus = server.hocuspocus;

    /** Does this notice re-check a connection to this document (a page or a presence room)? */
    function noticeTouches(notice: ChangeNotice, documentName: string, context: PersonContext): boolean {
        if (notice.kind === 'access') return context.userId === notice.userId;
        if (isPage(context)) {
            // A page's comments changing (decision 487) takes no access away.
            return notice.kind === 'page' && pageOpTouchesAccess(notice.op) && parsePageDocumentName(documentName)?.pageId === notice.pageId;
        }
        // An item's room: its item deleted, or its project deleted (4.3c).
        if (notice.kind === 'workItem') return notice.op === 'delete' && context.workItemId === notice.id;
        if (notice.kind === 'project') return notice.op === 'delete' && context.state.projectId === notice.id;
        return false;
    }

    async function handleNotice(tenantId: string, notice: ChangeNotice): Promise<void> {
        // Only the kinds that can take access away re-check a connection; the
        // rest are the change-notice stream's (4.3a).
        const relevant =
            notice.kind === 'access' ||
            (notice.kind === 'page' && pageOpTouchesAccess(notice.op)) ||
            ((notice.kind === 'workItem' || notice.kind === 'project') && notice.op === 'delete');
        if (!relevant) return;
        const pending: Promise<void>[] = [];
        for (const document of hocuspocus.documents.values()) {
            const named = parsePageDocumentName(document.name) ?? parseItemDocumentName(document.name);
            if (!named || named.tenantId !== tenantId) continue;
            for (const connection of document.getConnections()) {
                const context = connection.context;
                if (!isPerson(context) || !noticeTouches(notice, document.name, context)) continue;
                pending.push(reauthorize(connection).catch((err) => {
                    logger.warn('collab: a notice re-check failed; the token refresh is the backstop', { component: 'collab', error: err instanceof Error ? err.message : String(err) });
                }));
            }
        }
        await Promise.all(pending);
    }

    function sweep(): void {
        const t = now();
        for (const document of hocuspocus.documents.values()) {
            for (const connection of document.getConnections()) {
                const context = connection.context;
                if (isPerson(context) && t > context.state.expiresAt) {
                    recordCollabRefusal('token_lapsed');
                    connection.close(CLOSE.expired);
                }
            }
        }
    }

    sweepTimer = setInterval(sweep, options.sweepMs ?? 5_000);
    sweepTimer.unref();

    async function stop(): Promise<void> {
        if (sweepTimer) clearInterval(sweepTimer);
        sweepTimer = null;
        await server.destroy();
    }

    function requestVersion(documentName: string, request: PageVersionRequest): Promise<VersionOutcome> {
        return new Promise((resolve) => {
            docState(documentName).pending.push({ request, resolve });
        });
    }

    function editorsOf(documentName: string): string[] {
        return [...(docs.get(documentName)?.contributors ?? [])];
    }

    function isOverCap(documentName: string): boolean {
        return docs.get(documentName)?.overCap ?? false;
    }

    return { server, hocuspocus, handleNotice, sweep, stop, requestVersion, editorsOf, isOverCap };
}
