/**
 * Presence's one vocabulary and its pure rules (sub-phase 4.3c;
 * docs/collaboration.md, "Presence"; ADR 0005 §5; ADR 0006, "Live words of
 * sub-phase 4.3"; owner decisions 433 to 436).
 *
 * Client-safe: the collaboration server keeps an item's presence state to
 * `itemPresenceState`, and "Here now" reads the states it receives through
 * `hereNowPeople`, so both sides spell the state the same way.
 *
 *   - What a state says (decision 435): the person, set by the server from
 *     the connection (`user`: id, name, colour), and from the client only
 *     `doing` (`viewing`, `editingDescription`, `writingComment`) and `idle`
 *     (the tab hidden for 2 minutes). Nothing a person types, and no cursor,
 *     enters an item's state.
 *   - Who is shown (decisions 433 and 436): everyone else with the item, page
 *     or canvas open, each person once however many tabs they have, the most
 *     engaged state of theirs winning; up to five, then "+N".
 *
 * Written fresh for Islestone.
 */

/** What a person is doing in an item (decision 435), most engaged last. */
export const PRESENCE_DOINGS = ['viewing', 'writingComment', 'editingDescription'] as const;
export type PresenceDoing = (typeof PRESENCE_DOINGS)[number];

/** A tab hidden this long, with no input, shows its person dimmed (decision 435). */
export const PRESENCE_IDLE_AFTER_MS = 2 * 60 * 1000;

/** "Here now" shows this many people, then "+N" (decision 433). */
export const HERE_NOW_SHOWN = 5;

/** The user the collaboration server writes into every state. */
export interface PresenceUser {
    id: string;
    name: string;
    color: string;
}

function isDoing(value: unknown): value is PresenceDoing {
    return typeof value === 'string' && (PRESENCE_DOINGS as readonly string[]).includes(value);
}

/**
 * An item's presence state as the server keeps it: the user it sets, and the
 * client's `doing` and `idle`, anything else dropped (decision 435). An
 * unknown `doing` reads as viewing; `idle` only when it is `true`.
 */
export function itemPresenceState(state: Record<string, unknown>, user: PresenceUser): { user: PresenceUser; doing: PresenceDoing; idle: boolean } {
    return { user, doing: isDoing(state.doing) ? state.doing : 'viewing', idle: state.idle === true };
}

/** One person in "Here now". `doing` is `null` where the surface says only who (a page). */
export interface HereNowPerson {
    userId: string;
    name: string;
    color: string;
    doing: PresenceDoing | null;
    idle: boolean;
}

export interface HereNowPeople {
    shown: HereNowPerson[];
    more: HereNowPerson[];
}

/** Is `a` more engaged than `b`: present over idle, then the higher doing. */
function moreEngaged(a: HereNowPerson, b: HereNowPerson): boolean {
    if (a.idle !== b.idle) return !a.idle;
    return PRESENCE_DOINGS.indexOf(a.doing ?? 'viewing') > PRESENCE_DOINGS.indexOf(b.doing ?? 'viewing');
}

/**
 * The people "Here now" shows from an awareness's states: everyone but the
 * viewer (by person, so their other tabs are not shown either), each person
 * once, only states the server named (a state with no `user` id is not yet
 * seen by the server), present before idle, then by name. `withDoing: false`
 * leaves what they do unsaid (a page, whose carets show it).
 */
export function hereNowPeople(
    states: Iterable<[number, Record<string, unknown>]>,
    viewerUserId: string,
    { withDoing }: { withDoing: boolean },
): HereNowPeople {
    const byPerson = new Map<string, HereNowPerson>();
    for (const [, state] of states) {
        const user = state.user as Partial<PresenceUser> | undefined;
        if (!user || typeof user.id !== 'string' || !user.id || user.id === viewerUserId) continue;
        const person: HereNowPerson = {
            userId: user.id,
            name: typeof user.name === 'string' ? user.name : '',
            color: typeof user.color === 'string' ? user.color : '',
            doing: withDoing ? (isDoing(state.doing) ? state.doing : 'viewing') : null,
            idle: state.idle === true,
        };
        const seen = byPerson.get(person.userId);
        if (!seen || moreEngaged(person, seen)) byPerson.set(person.userId, person);
    }
    const people = [...byPerson.values()].sort((a, b) => {
        if (a.idle !== b.idle) return a.idle ? 1 : -1;
        return a.name.localeCompare(b.name) || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0);
    });
    return { shown: people.slice(0, HERE_NOW_SHOWN), more: people.slice(HERE_NOW_SHOWN) };
}

// ─── A canvas's presence (4.2b; decision 390) ─────────────────────────────

/** At most this many selected shapes a canvas presence state carries. */
/** Within the 2 KB an awareness state may hold (`COLLAB_LIMITS.awarenessBytes`). */
export const CANVAS_PRESENCE_SELECTED_MAX = 40;
const CANVAS_COORD_BOUND = 10_000_000;
const CANVAS_SHAPE_ID = /^shape:[A-Za-z0-9_-]{1,64}$/;

/** Where a person is on a canvas: their pointer in page space and the shapes they selected. */
export interface CanvasPresence {
    cursor: { x: number; y: number } | null;
    selected: string[];
}

function canvasCoord(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= CANVAS_COORD_BOUND ? value : null;
}

/** A canvas presence as a state may hold it, anything else dropped; `null` when absent or unreadable. */
export function readCanvasPresence(value: unknown): CanvasPresence | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as { cursor?: unknown; selected?: unknown };
    let cursor: CanvasPresence['cursor'] = null;
    if (raw.cursor && typeof raw.cursor === 'object') {
        const x = canvasCoord((raw.cursor as { x?: unknown }).x);
        const y = canvasCoord((raw.cursor as { y?: unknown }).y);
        if (x !== null && y !== null) cursor = { x, y };
    }
    const selected = Array.isArray(raw.selected)
        ? [...new Set(raw.selected.filter((id): id is string => typeof id === 'string' && CANVAS_SHAPE_ID.test(id)))].slice(0, CANVAS_PRESENCE_SELECTED_MAX)
        : [];
    return { cursor, selected };
}

/**
 * A canvas's awareness state as the server keeps it (decision 390): the user
 * it sets, the client's `idle`, and `canvas` (a pointer and selected shape
 * ids, bounded); anything else dropped, so no text a person types reaches
 * another person through presence.
 */
export function canvasPresenceState(state: Record<string, unknown>, user: PresenceUser): { user: PresenceUser; idle: boolean; canvas: CanvasPresence | null } {
    return { user, idle: state.idle === true, canvas: readCanvasPresence(state.canvas) };
}

/** Another client's place on the canvas, as tldraw's presence record is built from it. */
export interface CanvasPeer {
    clientId: number;
    user: PresenceUser;
    idle: boolean;
    canvas: CanvasPresence;
}

/**
 * The other clients on a canvas, from its awareness's states: every state but
 * this client's own that the server named (`user`) and that carries a canvas
 * presence, sorted by client id. Each becomes a tldraw `instance_presence`
 * record on this client only, never a synced record (decision 390).
 */
export function canvasPeers(states: Iterable<[number, Record<string, unknown>]>, ownClientId: number): CanvasPeer[] {
    const peers: CanvasPeer[] = [];
    for (const [clientId, state] of states) {
        if (clientId === ownClientId) continue;
        const user = state.user as Partial<PresenceUser> | undefined;
        if (!user || typeof user.id !== 'string' || !user.id) continue;
        const canvas = readCanvasPresence(state.canvas);
        if (!canvas) continue;
        peers.push({
            clientId,
            user: { id: user.id, name: typeof user.name === 'string' ? user.name : '', color: typeof user.color === 'string' ? user.color : '' },
            idle: state.idle === true,
            canvas,
        });
    }
    return peers.sort((a, b) => a.clientId - b.clientId);
}
