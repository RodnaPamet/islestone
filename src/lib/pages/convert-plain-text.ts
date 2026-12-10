/**
 * The plain-text converter (sub-phase 4.1g; docs/porting/maps/4.1.md,
 * "Converting what exists" and "The API's shapes"; owner decisions 340, 370,
 * 372 and 374).
 *
 * It turns plain text into an item-text document by its LINES only: the text
 * is sanitised again (`sanitizePlainText`), line ends are made `\n`, each
 * line's trailing whitespace is trimmed, blank lines around the text are
 * dropped and a run of blank lines is one; then a blank line separates
 * paragraphs and a single newline is a hard break. Nothing else is read:
 * `*`, `#`, `_` and backticks stay the characters they were (old text was
 * never Markdown, decision 370), and a work-item key stays text (decision
 * 131).
 *
 * A `<@userId>` token becomes a person mention node only where the caller
 * says that person may be named (`mentions`), at most
 * `MAX_MENTIONS_PER_TEXT` people; every other token stays its literal
 * characters:
 *   - stored text (the conversion job and the read of a row written by the
 *     previous image): only where the source has a `Mention` row for that
 *     person, because the rows were the authority (decision 370);
 *   - a person's own plain-string write: every valid token (decision 374),
 *     which `recordMentionsInTx` then records or drops as 2.7d does;
 *   - a machine's text (intake accept, an API key, an agent, the system
 *     user): none (decision 129).
 *
 * Its properties (`tests/unit/pages/convert-plain-text.test.ts`): the
 * projection of the document (`itemTextPlainText`) is the normalised text
 * (`normaliseItemPlainText`); converting the projection again gives the same
 * document; the document always passes `sanitizeRichTextDocument`, under the
 * converted text's caps (`CONVERTED_ITEM_TEXT_LIMITS`), and is returned as
 * the validator stores it. Text with nothing in it converts to `null`.
 *
 * Pure (no I/O), server-side (it reads the sanitiser). Written fresh for
 * Islestone.
 */
import { MAX_MENTIONS_PER_TEXT, mentionTarget } from '@/app-layer/domain/mention';
import { CONVERTED_ITEM_TEXT_LIMITS, sanitizePlainText, sanitizeRichTextDocument } from '@/lib/security/sanitize';

import type { ItemTextDocument, ItemTextNode } from './item-text';

/** Who a token may name: a predicate over user ids. */
export type MentionAllowance = (userId: string) => boolean;

/** No token names anybody (a machine's text). */
export const NO_MENTIONS: MentionAllowance = () => false;
/** Every valid token names its person (a person's own plain string, decision 374). */
export const EVERY_TOKEN: MentionAllowance = () => true;

/** The tokens the converter reads: 2.7d's grammar (`parseMentionIds`). */
const TOKEN = /<@([^<>\s]{1,80})>/g;

/**
 * The converter's whitespace normalisation: `\r\n` and `\r` as `\n`, each
 * line's trailing whitespace trimmed, blank lines at either end dropped, and
 * a run of blank lines one blank line. Leading spaces on a line stay.
 */
export function normaliseItemPlainText(text: string): string {
    const lines = text.replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/\s+$/, ''));
    const out: string[] = [];
    for (const line of lines) {
        if (line === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
        out.push(line);
    }
    while (out.length > 0 && out[out.length - 1] === '') out.pop();
    return out.join('\n');
}

/** One line's inline nodes: text, and the tokens the allowance admits as mentions. */
function lineNodes(line: string, mentions: MentionAllowance, named: Set<string>): ItemTextNode[] {
    const out: ItemTextNode[] = [];
    let last = 0;
    let buffer = '';
    for (const m of line.matchAll(TOKEN)) {
        const at = m.index ?? 0;
        buffer += line.slice(last, at);
        last = at + m[0].length;
        const id = mentionTarget(m[1]!);
        const admitted = id !== null && mentions(id) && (named.has(id) || named.size < MAX_MENTIONS_PER_TEXT);
        if (!admitted) {
            buffer += m[0];
            continue;
        }
        named.add(id);
        if (buffer) out.push({ type: 'text', text: buffer });
        buffer = '';
        out.push({ type: 'personMention', attrs: { id } });
    }
    buffer += line.slice(last);
    if (buffer) out.push({ type: 'text', text: buffer });
    return out;
}

/**
 * Plain text as an item-text document, or `null` when nothing is left. The
 * document is the validator's own (canonical), so it can be stored as is.
 */
export function plainTextToItemText(text: string | null | undefined, mentions: MentionAllowance = NO_MENTIONS): ItemTextDocument | null {
    if (!text) return null;
    const normalised = normaliseItemPlainText(sanitizePlainText(text));
    if (normalised.trim() === '') return null;
    const named = new Set<string>();
    const content: ItemTextNode[] = normalised.split(/\n{2,}/).map((paragraph) => {
        const inline: ItemTextNode[] = [];
        paragraph.split('\n').forEach((line, i) => {
            if (i > 0) inline.push({ type: 'hardBreak' });
            inline.push(...lineNodes(line, mentions, named));
        });
        return inline.length > 0 ? { type: 'paragraph', content: inline } : { type: 'paragraph' };
    });
    const result = sanitizeRichTextDocument({ type: 'doc', content }, CONVERTED_ITEM_TEXT_LIMITS);
    if (!result.ok) {
        // Unreachable for text: every node above is in the item-text set. Kept
        // loud, so a change to the set that breaks the converter fails its tests.
        throw new Error(`plainTextToItemText: the converted document was refused at ${result.refusal.path}: ${result.refusal.problem}`);
    }
    return result.document;
}
