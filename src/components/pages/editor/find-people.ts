/**
 * The people the `@` popup lists for a query (sub-phase 4.1c; moved here in
 * 4.1d so the item-text editor shares it without loading the page editor).
 * Written fresh for Islestone.
 */
import type { PersonOption } from './reference-extensions';

/** At most this many people the `@` popup lists. */
const PEOPLE_SHOWN = 8;

/** The people whose name starts a word with `query`, case-insensitively. */
export function findPeople(people: readonly PersonOption[], query: string): PersonOption[] {
    const q = query.trim().toLowerCase();
    const out: PersonOption[] = [];
    for (const p of people) {
        const label = p.label.toLowerCase();
        if (!q || label.startsWith(q) || label.includes(` ${q}`) || label.includes(`@${q}`) || label.includes(`.${q}`)) out.push(p);
        if (out.length >= PEOPLE_SHOWN) break;
    }
    return out;
}
