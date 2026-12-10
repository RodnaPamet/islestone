/**
 * The collaboration server's caps and rate limits (sub-phase 4.1b;
 * docs/collaboration.md, "Caps and rate limits"; ADR 0015 §9; owner decision
 * 362, whose values these are, as amended by decision 438 for 4.3c's
 * presence rooms; H4 sets the final ones).
 *
 * Since 4.3c one socket per tab carries every page and every item's presence
 * room (decision 434). Each document a socket joins is its own connection
 * (Hocuspocus authenticates each), so the message, byte and awareness rates
 * below are per document on a socket, never shared by the socket's documents,
 * and the connection caps count the documents across a person's sockets,
 * pages and presence rooms together, each kind counted on its own for the
 * metric (`collab.connections.open`, by kind).
 *
 * Counted in the server's memory: there is one instance (decision 359), so
 * the counts are exact, as the app's in-memory rate limits are with one app
 * container (decision 50). Pure: every method takes `now`.
 *
 * Written fresh for Islestone.
 */

export const COLLAB_LIMITS = {
    /** A page's decoded state (decision 362). */
    stateBytes: 4 * 1024 * 1024,
    /** One WebSocket message; also `maxPayload`, before authentication. */
    messageBytes: 1024 * 1024,
    /** Messages per document on a socket: 60 a second, bursts to 120 (decision 438: per document). */
    messagesPerSecond: 60,
    messageBurst: 120,
    /** Bytes of messages per connection: 4 MB a minute. */
    updateBytesPerMinute: 4 * 1024 * 1024,
    /**
     * One person's awareness state, and 20 updates a second per document on a
     * socket; an update past the rate is dropped, never the connection closed
     * (decision 362's "the update refused"; issue #148).
     */
    awarenessBytes: 2 * 1024,
    awarenessPerSecond: 20,
    /**
     * Open documents (pages and presence rooms together) per person per
     * workspace, and per workspace (decision 438: 30 and 600, from 10 and 300).
     */
    connectionsPerPerson: 30,
    connectionsPerWorkspace: 600,
    /** WebSocket upgrades per IP address per minute. */
    upgradesPerIpPerMinute: 30,
} as const;

/** A token bucket: `capacity` tokens, refilled at `perSecond`. */
export class TokenBucket {
    private tokens: number;
    private last: number;

    constructor(
        private readonly capacity: number,
        private readonly perSecond: number,
        now: number,
    ) {
        this.tokens = capacity;
        this.last = now;
    }

    /** Take `amount` tokens; `false`, taking none, when there are not enough. */
    take(now: number, amount = 1): boolean {
        const elapsed = Math.max(0, now - this.last) / 1000;
        this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.perSecond);
        this.last = now;
        if (this.tokens < amount) return false;
        this.tokens -= amount;
        return true;
    }
}

/** One connection's (one document on a socket) message limits: a count bucket, a bytes bucket and awareness. */
export class ConnectionRate {
    private readonly messages: TokenBucket;
    private readonly bytes: TokenBucket;
    private readonly awareness: TokenBucket;

    constructor(now: number) {
        this.messages = new TokenBucket(COLLAB_LIMITS.messageBurst, COLLAB_LIMITS.messagesPerSecond, now);
        this.bytes = new TokenBucket(COLLAB_LIMITS.updateBytesPerMinute, COLLAB_LIMITS.updateBytesPerMinute / 60, now);
        this.awareness = new TokenBucket(COLLAB_LIMITS.awarenessPerSecond, COLLAB_LIMITS.awarenessPerSecond, now);
    }

    /** A message of `size` bytes: the refusal's reason, or `null` when it may pass. */
    message(size: number, now: number): 'MESSAGE_TOO_LARGE' | 'MESSAGE_RATE' | 'BYTE_RATE' | null {
        if (size > COLLAB_LIMITS.messageBytes) return 'MESSAGE_TOO_LARGE';
        if (!this.messages.take(now)) return 'MESSAGE_RATE';
        if (!this.bytes.take(now, size)) return 'BYTE_RATE';
        return null;
    }

    /** An awareness update: may it pass? */
    awarenessUpdate(now: number): boolean {
        return this.awareness.take(now);
    }
}

/** A fixed window of `limit` hits per key per `windowMs` (the per-IP upgrade limit). */
export class WindowCounter {
    private readonly hits = new Map<string, { start: number; count: number }>();

    constructor(
        private readonly limit: number,
        private readonly windowMs: number,
    ) {}

    /** Count a hit; `false` when the key is past its limit in this window. */
    hit(key: string, now: number): boolean {
        const entry = this.hits.get(key);
        if (!entry || now - entry.start >= this.windowMs) {
            this.hits.set(key, { start: now, count: 1 });
            if (this.hits.size > 10_000) this.prune(now);
            return true;
        }
        entry.count += 1;
        return entry.count <= this.limit;
    }

    private prune(now: number): void {
        for (const [key, entry] of this.hits) if (now - entry.start >= this.windowMs) this.hits.delete(key);
    }
}

/** What a connection is to: a page (and, from 4.2b, a canvas) or an item's presence room. */
export type ConnectionKind = 'page' | 'item';

/** The open connections, by workspace and by person (the connection caps), and by kind (the metric). */
export class ConnectionRegistry {
    private readonly byKey = new Map<string, { tenantId: string; userId: string; kind: ConnectionKind }>();
    private readonly perKind: Record<ConnectionKind, number> = { page: 0, item: 0 };
    private readonly perTenant = new Map<string, number>();
    private readonly perPerson = new Map<string, number>();

    /** Would one more connection for this person pass the caps? The refusal's reason, or `null`. */
    refusal(tenantId: string, userId: string): 'PERSON_CONNECTIONS' | 'WORKSPACE_CONNECTIONS' | null {
        if ((this.perPerson.get(`${tenantId}|${userId}`) ?? 0) >= COLLAB_LIMITS.connectionsPerPerson) return 'PERSON_CONNECTIONS';
        if ((this.perTenant.get(tenantId) ?? 0) >= COLLAB_LIMITS.connectionsPerWorkspace) return 'WORKSPACE_CONNECTIONS';
        return null;
    }

    add(key: string, tenantId: string, userId: string, kind: ConnectionKind = 'page'): void {
        if (this.byKey.has(key)) return;
        this.byKey.set(key, { tenantId, userId, kind });
        this.perKind[kind] += 1;
        this.perTenant.set(tenantId, (this.perTenant.get(tenantId) ?? 0) + 1);
        const person = `${tenantId}|${userId}`;
        this.perPerson.set(person, (this.perPerson.get(person) ?? 0) + 1);
    }

    remove(key: string): void {
        const entry = this.byKey.get(key);
        if (!entry) return;
        this.byKey.delete(key);
        this.perKind[entry.kind] -= 1;
        const decrement = (map: Map<string, number>, k: string) => {
            const next = (map.get(k) ?? 1) - 1;
            if (next <= 0) map.delete(k);
            else map.set(k, next);
        };
        decrement(this.perTenant, entry.tenantId);
        decrement(this.perPerson, `${entry.tenantId}|${entry.userId}`);
    }

    get size(): number {
        return this.byKey.size;
    }

    /** Open connections of one kind (the `collab.connections.open` gauge). */
    count(kind: ConnectionKind): number {
        return this.perKind[kind];
    }
}

/**
 * The audit window (ADR 0005 §6.11, decision: 10 minutes): one `PAGE_EDITED`
 * entry per person per page per window. Kept in memory; a restart writes at
 * most one extra entry per person and page.
 */
export class AuditWindow {
    static readonly WINDOW_MS = 10 * 60 * 1000;
    private readonly last = new Map<string, number>();

    /** Of `userIds`, those due an entry for this page now; marks them. */
    takeDue(pageId: string, userIds: Iterable<string>, now: number): string[] {
        const due: string[] = [];
        for (const userId of userIds) {
            const key = `${pageId}|${userId}`;
            const at = this.last.get(key);
            if (at === undefined || now - at >= AuditWindow.WINDOW_MS) {
                due.push(userId);
                this.last.set(key, now);
            }
        }
        if (this.last.size > 50_000) {
            for (const [key, at] of this.last) if (now - at >= AuditWindow.WINDOW_MS) this.last.delete(key);
        }
        return due;
    }

    /** Forget a mark that was taken but not written (the store failed), so the next store writes it. */
    release(pageId: string, userIds: Iterable<string>): void {
        for (const userId of userIds) this.last.delete(`${pageId}|${userId}`);
    }
}
