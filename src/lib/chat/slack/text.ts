/**
 * A Slack message's text as plain text (sub-phase 5.4a; decision 706; the
 * map's rule 23).
 *
 * Slack sends a message's `text` in its own markup: `<@U123>` a person,
 * `<#C123|general>` a channel, `<!here>` and `<!subteam^S1|@team>` special
 * mentions, `<https://x|label>` a link, and `&amp;`, `&lt;`, `&gt;` for the
 * three characters it escapes. Islestone keeps the words and the links, and
 * shows people by their display names (looked up by the caller through
 * `users.info`, `users:read`); nothing else of the markup survives. The text
 * is untrusted input: the item-text door (`itemTextFromInput`) sanitises it
 * afterwards, and nothing here records a mention (decision 129: the message
 * is not the person's own text).
 *
 * The scan is linear (one pass over the angle-bracket tokens, each at most
 * 2,000 characters), so a long message cannot make it backtrack (H2f's
 * rule). Pure; client-safe. Written fresh for Islestone.
 */

/** A token Slack wraps in angle brackets. */
const TOKEN = /<([^<>\n]{1,2000})>/g;

/** The person ids a message names, in order, each once (for `users.info`). */
export function mentionedSlackUserIds(text: string, max = 10): string[] {
    const out: string[] = [];
    for (const match of text.matchAll(TOKEN)) {
        const inner = match[1]!;
        if (!inner.startsWith('@')) continue;
        const id = inner.slice(1).split('|')[0]!;
        if (/^[UW][A-Z0-9]{2,30}$/.test(id) && !out.includes(id)) out.push(id);
        if (out.length >= max) break;
    }
    return out;
}

function unescapeSlack(text: string): string {
    return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * The message's text with Slack's markup turned into words: people by
 * `names` (an id with no name reads "@Slack user"), channels by their names,
 * links as "label (url)" or the URL alone.
 */
export function slackTextToPlain(text: string, names: ReadonlyMap<string, string>, unknownPerson = 'Slack user'): string {
    const plain = text.replace(TOKEN, (_whole, inner: string) => {
        const bar = inner.indexOf('|');
        const head = bar < 0 ? inner : inner.slice(0, bar);
        const label = bar < 0 ? '' : inner.slice(bar + 1);
        if (head.startsWith('@')) return `@${names.get(head.slice(1)) ?? (label || unknownPerson)}`;
        if (head.startsWith('#')) return `#${label || 'channel'}`;
        if (head.startsWith('!')) {
            const special = head.slice(1).split('^')[0]!;
            if (special === 'subteam') return label || '@group';
            if (special === 'date') return label;
            return `@${special}`;
        }
        if (/^(https?|mailto):/i.test(head)) {
            if (!label || label === head) return head;
            return head.toLowerCase().startsWith('mailto:') ? label : `${label} (${head})`;
        }
        return label || head;
    });
    return unescapeSlack(plain);
}

/** A message's first line, as a work item's title (at most `max` characters). */
export function firstLineOf(text: string, max = 200): string {
    const line = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
    const chars = Array.from(line);
    return chars.length > max ? chars.slice(0, max).join('') : line;
}
