/**
 * The catalogue's messages formatted where next-intl is not (sub-phase 4.6g):
 * the worker draws the electrical design pack's PDF in the words the print
 * view and the side panel use (`messages/en.json`, `electrical.*`), through
 * the same wording functions (`table-words.ts`), which take a next-intl
 * translator. The worker is plain Node and must not load next-intl's client
 * entry (`tests/guards/worker-import-graph.test.ts`), so this module reads
 * the subset of ICU MessageFormat the catalogue writes:
 *
 *   - `{name}`: the value, a number in English digits as next-intl writes it;
 *   - `{name, plural, =0 {…} one {…} other {…}}`: the exact case, then the
 *     English plural category, then `other`; `#` in the chosen case is the
 *     number;
 *   - `{name, select, a {…} other {…}}`: the case named, else `other`.
 *
 * Anything else is written as it stands, and a missing value as its
 * placeholder (`{name}`), as next-intl's fallback does. Pure; the messages
 * are passed in. `tests/unit/electrical/pack-pdf.test.ts` holds every
 * `electrical.*` message the pack formats equal to next-intl's own output.
 *
 * Since 5.4a the words Islestone writes into Slack read it too
 * (`src/lib/chat/words.ts`); it lives outside `src/lib/pdf/` so the app can
 * reach it without reaching the renderer (`tests/guards/pdf-renderer-seam.test.ts`).
 *
 * Written fresh for Islestone.
 */

type Values = Readonly<Record<string, string | number>>;

const NUMBER = new Intl.NumberFormat('en');
const PLURAL = new Intl.PluralRules('en');

const valueText = (v: string | number): string => (typeof v === 'number' ? NUMBER.format(v) : v);

/** The index of the brace closing the one at `open`, or -1. */
function closing(text: string, open: number): number {
    let depth = 0;
    for (let i = open; i < text.length; i += 1) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/** `selector {message}` pairs of a plural or select argument. */
function cases(body: string): Map<string, string> {
    const out = new Map<string, string>();
    let i = 0;
    while (i < body.length) {
        while (i < body.length && /\s/.test(body[i]!)) i += 1;
        const open = body.indexOf('{', i);
        if (open < 0) break;
        const selector = body.slice(i, open).trim();
        const close = closing(body, open);
        if (close < 0) break;
        out.set(selector, body.slice(open + 1, close));
        i = close + 1;
    }
    return out;
}

/** `#` outside nested arguments, replaced by the number. */
function hash(message: string, n: string): string {
    let out = '';
    let depth = 0;
    for (const ch of message) {
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        out += ch === '#' && depth === 0 ? n : ch;
    }
    return out;
}

function argument(inner: string, values: Values): string {
    const first = inner.indexOf(',');
    if (first < 0) {
        const name = inner.trim();
        const v = values[name];
        return v === undefined ? `{${name}}` : valueText(v);
    }
    const name = inner.slice(0, first).trim();
    const rest = inner.slice(first + 1);
    const second = rest.indexOf(',');
    const type = (second < 0 ? rest : rest.slice(0, second)).trim();
    const body = second < 0 ? '' : rest.slice(second + 1);
    const v = values[name];
    if (v === undefined) return `{${name}}`;
    const options = cases(body);
    if (type === 'plural') {
        const n = typeof v === 'number' ? v : Number(v);
        const chosen = options.get(`=${n}`) ?? options.get(PLURAL.select(n)) ?? options.get('other') ?? '';
        return formatMessage(hash(chosen, NUMBER.format(n)), values);
    }
    if (type === 'select') return formatMessage(options.get(String(v)) ?? options.get('other') ?? '', values);
    return valueText(v);
}

/** One message with its values (module docblock). */
export function formatMessage(message: string, values: Values = {}): string {
    let out = '';
    let i = 0;
    while (i < message.length) {
        const ch = message[i]!;
        if (ch === '{') {
            const close = closing(message, i);
            if (close < 0) return out + message.slice(i);
            out += argument(message.slice(i + 1, close), values);
            i = close + 1;
        } else {
            out += ch;
            i += 1;
        }
    }
    return out;
}

/** A translator over one namespace of a catalogue, shaped as next-intl's (`t(key, values)`, `t.has(key)`). */
export interface CatalogueTranslator {
    (key: string, values?: Values): string;
    has(key: string): boolean;
}

function lookup(root: unknown, key: string): unknown {
    let node = root;
    for (const part of key.split('.')) {
        if (!node || typeof node !== 'object') return undefined;
        node = (node as Record<string, unknown>)[part];
    }
    return node;
}

/** The translator of `namespace` (dotted) in `messages`; a missing key reads as its full name, as next-intl's does. */
export function catalogueTranslator(messages: unknown, namespace: string): CatalogueTranslator {
    const root = lookup(messages, namespace);
    const t = ((key: string, values?: Values) => {
        const message = lookup(root, key);
        return typeof message === 'string' ? formatMessage(message, values) : `${namespace}.${key}`;
    }) as CatalogueTranslator;
    t.has = (key: string) => typeof lookup(root, key) === 'string';
    return t;
}
