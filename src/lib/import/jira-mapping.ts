/**
 * A Jira import's catalogue and mapping (sub-phase 5.5b; docs/imports.md,
 * "Jira Cloud"; owner decisions 724, 726 (D8), 727 and 738). Client-safe and
 * pure: the Settings page builds a mapping from these shapes, and the server
 * parses the same schema before it stores the mapping encrypted on the
 * import.
 *
 *   - The catalogue is what the import read from the chosen Jira project:
 *     its statuses with their category, its issue types, the priorities, the
 *     link types and the fields the plan reads (story points, the sprint,
 *     the start date), and its versions. Read once, bounded, when the
 *     import is made; stored encrypted in its scope.
 *   - The mapping takes each status (by Jira's id) to a workflow state of
 *     the target team, each issue type to a work item type, each priority
 *     (folded name) to one of Islestone's five, and each link type to Blocks,
 *     Relates or nothing. Suggestions come from names and status
 *     categories; nothing is applied until the person saves.
 *
 * Jira's words (issue, sprint, epic, fix version) stay in this adapter's
 * shapes and in copy that names the source (rule 26).
 *
 * Written fresh for Islestone.
 */
import { z } from 'zod';

import { CsvDefaultsSchema, CsvTargetSchema, foldValue, WORK_ITEM_PRIORITIES, type ImportPriority } from './csv-mapping';

const id = z.string().min(1).max(64);

/** Jira's status categories (`statusCategory.key`). */
export const JIRA_STATUS_CATEGORIES = ['new', 'indeterminate', 'done', 'undefined'] as const;
export type JiraStatusCategory = (typeof JIRA_STATUS_CATEGORIES)[number];

/** What a Jira link type becomes (decision 726: Blocks and Relates; see the 5.5b owner questions for Duplicate). */
export const JIRA_LINK_TARGETS = ['BLOCKS', 'RELATES', 'ignore'] as const;
export type JiraLinkTarget = (typeof JIRA_LINK_TARGETS)[number];

export interface JiraCatalogueStatus {
    id: string;
    name: string;
    category: JiraStatusCategory;
}
export interface JiraCatalogueType {
    id: string;
    name: string;
    subtask: boolean;
}
export interface JiraCatalogueLinkType {
    id: string;
    name: string;
    inward: string;
    outward: string;
}
export interface JiraCatalogueVersion {
    id: string;
    name: string;
    releaseDate: string | null;
}

/** The Jira project's catalogue, as the mapping reads it (bounded when read: rule 24). */
export interface JiraCatalogue {
    project: { id: string; key: string; name: string };
    statuses: JiraCatalogueStatus[];
    types: JiraCatalogueType[];
    priorities: string[];
    linkTypes: JiraCatalogueLinkType[];
    versions: JiraCatalogueVersion[];
    /** The field ids the plan reads, when the site has them. */
    fields: { storyPoints: string | null; sprint: string | null; startDate: string | null };
}

export const JiraMappingSchema = z
    .object({
        version: z.literal(1),
        kind: z.literal('jira'),
        target: CsvTargetSchema,
        /** A Jira status id → a workflow state of the target team; an unmapped status takes the team's default state. */
        statuses: z.record(z.string().max(64), id).default({}),
        /** A Jira issue type id → a work item type; an unmapped type takes `defaultTypeId`. */
        types: z.record(z.string().max(64), id).default({}),
        defaultTypeId: id,
        /** A Jira priority (folded name) → Islestone's five; unmapped names are read by `readPriority`, else None. */
        priorities: z.record(z.string().max(200), z.enum(WORK_ITEM_PRIORITIES)).default({}),
        /** A Jira link type id → Blocks, Relates or nothing; unmapped link types are not imported. */
        links: z.record(z.string().max(64), z.enum(JIRA_LINK_TARGETS)).default({}),
        defaults: CsvDefaultsSchema.default({}),
    })
    .strict();
export type JiraMapping = z.infer<typeof JiraMappingSchema>;

/** Suggested statuses (decision 727's suggestion): the same name, else the first state of the matching category. */
export function suggestJiraStatuses(
    statuses: readonly JiraCatalogueStatus[],
    states: ReadonlyArray<{ id: string; name: string; category: string }>,
): Record<string, string> {
    const byName = new Map(states.map((s) => [foldValue(s.name), s.id]));
    const out: Record<string, string> = {};
    for (const s of statuses) {
        const named = byName.get(foldValue(s.name));
        if (named) {
            out[s.id] = named;
            continue;
        }
        // Jira's "new" is Islestone's Unstarted (never Backlog unless that is all there is); "done" is Done, never Cancelled.
        const prefer: string[] = s.category === 'done' ? ['DONE'] : s.category === 'indeterminate' ? ['STARTED'] : ['UNSTARTED', 'BACKLOG'];
        const hit = prefer.map((c) => states.find((st) => st.category === c)).find(Boolean);
        if (hit) out[s.id] = hit.id;
    }
    return out;
}

/** Suggested types: the same name, without regard to case. */
export function suggestJiraTypes(types: readonly JiraCatalogueType[], live: ReadonlyArray<{ id: string; name: string }>): Record<string, string> {
    const byName = new Map(live.map((t) => [foldValue(t.name), t.id]));
    const out: Record<string, string> = {};
    for (const t of types) {
        const hit = byName.get(foldValue(t.name));
        if (hit) out[t.id] = hit;
    }
    return out;
}

/** Jira's default priority names, read as `readPriority` reads them. */
const JIRA_PRIORITY_WORDS: Record<string, ImportPriority> = {
    highest: 'URGENT',
    blocker: 'URGENT',
    critical: 'URGENT',
    high: 'HIGH',
    major: 'HIGH',
    medium: 'MEDIUM',
    low: 'LOW',
    minor: 'LOW',
    lowest: 'LOW',
    trivial: 'LOW',
};

export function suggestJiraPriorities(names: readonly string[]): Record<string, ImportPriority> {
    const out: Record<string, ImportPriority> = {};
    for (const n of names) {
        const f = foldValue(n);
        out[f] = JIRA_PRIORITY_WORDS[f] ?? 'NONE';
    }
    return out;
}

/** Suggested link types: Jira's Blocks to Blocks, everything else Relates. */
export function suggestJiraLinks(types: readonly JiraCatalogueLinkType[]): Record<string, JiraLinkTarget> {
    const out: Record<string, JiraLinkTarget> = {};
    for (const t of types) out[t.id] = foldValue(t.name) === 'blocks' ? 'BLOCKS' : 'RELATES';
    return out;
}
