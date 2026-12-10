/**
 * Mentions and keys in text (sub-phase 2.7d; docs/porting/maps/2.7.md, part
 * 5; owner decisions 127 to 131; 4.1g, decisions 340 and 374).
 *
 * Since 4.1g descriptions and comments are item-text documents (decision 340,
 * superseding 127's plain text): a mention is a `personMention { id }` node
 * (`mentionIdsOf`), and the token `<@userId>` stays for three readers: the
 * projection (a mention projects as its token, which `searchableText`
 * strips), a person's own plain-string write (decision 374, which the
 * converter turns into nodes), and the conversion of stored text (decision
 * 370). The token survives `sanitizePlainText` as typed
 * (`tests/unit/domain/mention.test.ts` holds it).
 *
 * The text is never the authority. A node names somebody only when its
 * source (the comment, or the item's description) has a `Mention` row for
 * that person, written by a person's own edit after the server checked the
 * person may be mentioned (`recordMentionsInTx`); any other node renders as
 * plain text and notifies nobody (decision 129).
 *
 * A work-item key in a text node (`ISL-123`) is found here too
 * (`segmentKeys`), for the renderer to link at display time; nothing is
 * stored for it (decision 131).
 *
 * Pure and client-safe: the usecases and the renderer read the same grammar.
 * Written fresh for Islestone.
 */
import { parseKey } from './work-item-key';

/** At most this many people are mentioned by one text; later tokens are text. */
export const MAX_MENTIONS_PER_TEXT = 20;

/** What a user id in a token may be: a cuid, or a test fixture's id. */
const MENTION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A `<@…>` token (group 1). */
const SCAN = /<@([^<>\s]{1,80})>/g;

/** The token for a person. */
export function mentionToken(userId: string): string {
    if (!MENTION_ID.test(userId)) throw new Error('mentionToken: not a user id');
    return `<@${userId}>`;
}

/**
 * The person a token's inner text names, or `null`. A prefixed target
 * (`<@agent:…>`, 6.3's invocation by mention) is not a person and is refused
 * until 6.3 amends the grammar.
 */
export function mentionTarget(inner: string): string | null {
    if (inner.includes(':')) return null;
    return MENTION_ID.test(inner) ? inner : null;
}

/**
 * The people a text names, in order of first appearance, each once, at most
 * {@link MAX_MENTIONS_PER_TEXT}. The caller still decides who may be
 * mentioned; this is only the grammar.
 */
export function parseMentionIds(text: string | null | undefined): string[] {
    if (!text) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const m of text.matchAll(SCAN)) {
        const id = mentionTarget(m[1]!);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
        if (out.length >= MAX_MENTIONS_PER_TEXT) break;
    }
    return out;
}

/**
 * The people a rich-text document's mention nodes name (sub-phase 4.1d;
 * decisions 340 and 356): each `personMention` node's `id`, in order of
 * first appearance, each once, at most {@link MAX_MENTIONS_PER_TEXT}. A
 * document whose mentions name more is refused before this runs
 * (`sanitizeRichTextDocument`); the bound here only keeps the read finite.
 */
export function mentionIdsOf(document: { content?: readonly unknown[] } | null | undefined): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const walk = (node: unknown): void => {
        if (out.length >= MAX_MENTIONS_PER_TEXT || !node || typeof node !== 'object') return;
        const n = node as { type?: unknown; attrs?: { id?: unknown }; content?: unknown };
        if (n.type === 'personMention' && typeof n.attrs?.id === 'string') {
            const id = mentionTarget(n.attrs.id);
            if (id && !seen.has(id)) {
                seen.add(id);
                out.push(id);
            }
        }
        if (Array.isArray(n.content)) for (const child of n.content) walk(child);
    };
    for (const block of document?.content ?? []) walk(block);
    return out;
}

export interface MentionChange {
    /** People to record: allowed, and not recorded for this source before. */
    add: string[];
    /** Recorded people whose token is gone from the text. */
    remove: string[];
}

/**
 * What an edit changes for one source: `recorded` are its rows, `named` the
 * text's tokens (`parseMentionIds`), `allowed` the named people the server
 * admitted (active members who can see the project). An edit records only
 * people not recorded before, so only they are notified; a token removed
 * removes its row and notifies nobody; a recorded person whose token stays is
 * kept as is.
 */
export function planMentionChange(recorded: Iterable<string>, named: readonly string[], allowed: ReadonlySet<string>): MentionChange {
    const before = new Set(recorded);
    const namedSet = new Set(named);
    return {
        add: named.filter((id) => allowed.has(id) && !before.has(id)),
        remove: [...before].filter((id) => !namedSet.has(id)),
    };
}

/** A text node's display segments: plain text, or a work-item key to link (decision 131). */
export type KeySegment = { kind: 'text'; text: string } | { kind: 'key'; key: string };

/** A key not inside a longer word, upper case (decision 131's grammar). */
const KEY_SCAN = /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]{1,9})-(\d{1,10})(?![A-Za-z0-9])/g;

/**
 * Split one text node of an item-text document for display (4.1g; decision
 * 131): plain text, and the keys whose prefix the reader knows (links). A key
 * with an unknown prefix stays text exactly as written; joining the segments
 * gives the text back. Mentions are nodes since 4.1g, never tokens read here.
 */
export function segmentKeys(text: string, isKnownPrefix: (prefix: string) => boolean): KeySegment[] {
    const out: KeySegment[] = [];
    let last = 0;
    let buffer = '';
    for (const m of text.matchAll(KEY_SCAN)) {
        const at = m.index ?? 0;
        buffer += text.slice(last, at);
        last = at + m[0].length;
        const parsed = parseKey(`${m[1]}-${m[2]}`);
        if (parsed && isKnownPrefix(parsed.prefix)) {
            if (buffer) out.push({ kind: 'text', text: buffer });
            buffer = '';
            out.push({ kind: 'key', key: m[0] });
            continue;
        }
        buffer += m[0];
    }
    buffer += text.slice(last);
    if (buffer) out.push({ kind: 'text', text: buffer });
    return out;
}

/**
 * A work-item key just typed before a space (sub-phase 4.1c, decision 353):
 * the page editor turns `ISL-123 ` into a chip. `before` is the text block's
 * text up to the caret; the key must be the last word, upper case, decision
 * 131's grammar (the same as `segmentKeys`'). Returns the key, or `null`.
 */
export function keyBeforeCaret(before: string): string | null {
    const m = /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]{1,9})-(\d{1,10})$/.exec(before);
    return m ? `${m[1]}-${m[2]}` : null;
}
