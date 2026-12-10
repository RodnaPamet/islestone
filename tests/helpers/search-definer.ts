/**
 * The search functions of owner decision 245 (issue #78; migration
 * `20261214120000_search_definer_functions`; docs/search.md, "The search
 * functions"; docs/rls-tenant-isolation.md, "The search functions: a named
 * exception"), and the pure checks every test of them shares.
 *
 * A search function is SECURITY DEFINER and owned by a role that is not
 * subject to row-level security, so its body IS the isolation: these checks
 * read a definition (from a migration, or `pg_proc.prosrc`) and name every way
 * it could stop isolating: the workspace taken from anything but
 * `app.tenant_id`, a table joined across workspaces, a missing `deletedAt` or
 * visibility predicate, an unbounded result, a text column returned, a
 * shadowable name. `tests/guards/search-definer-functions.test.ts` runs them
 * over the migrations and pins each body's hash;
 * `tests/integration/search-definer.test.ts` runs them over the catalogue.
 *
 * Written fresh for Islestone.
 */
import { createHash } from 'node:crypto';

/** The role that owns every search function: NOLOGIN, BYPASSRLS, column SELECT only. */

/** Escapes every regular-expression metacharacter, backslash included. */
function escapeRegExp(text: string): string {
    return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

export const SEARCH_DEFINER_ROLE = 'app_search_definer';

/** The fixed search path every search function sets. */
export const SEARCH_DEFINER_SEARCH_PATH = 'pg_catalog, public, pg_temp';

export interface SearchDefinerSpec {
    name: string;
    /** The argument types, as `pg_get_function_identity_arguments` would list them without names. */
    argTypes: string;
    /** The one module under `src/` that calls it. */
    caller: string;
    /** The tables its body reads, by alias. */
    tables: Readonly<Record<string, 'WorkItem' | 'Project' | 'Comment' | 'SearchVector' | 'Page' | 'PageSearchVector' | 'AttachmentSearchVector' | 'Attachment'>>;
    /** Its hard cap on rows. */
    cap: number;
    /** The columns it returns: ids and ranks only. */
    returns: readonly string[];
    /** sha256 of the body between `$fn$` delimiters, as written in the migration. A change is a reviewed diff. */
    bodySha256: string;
    /**
     * Owner decision 250: it ranks only a bounded candidate set, the newest
     * `candidates` matches read one past the bound, reached by a walk of the
     * newest `walkWindow` vectors (in a workspace of at least
     * `largeWorkspace` vectors, for a query matching at least `denseMatches`
     * of the newest `denseSample`) or else by every match; `bounded` says the
     * bound cut them. Absent: no candidate bound.
     */
    candidates?: { bound: number; walkWindow: number; largeWorkspace: number; denseSample: number; denseMatches: number };
    /**
     * Decision 250: every call planned with its arguments folded to constants
     * (`SET plan_cache_mode = force_custom_plan`) and never compiled
     * (`SET jit = off`). Absent: no setting but `search_path`.
     */
    planSettings?: boolean;
}

export const SEARCH_DEFINER_FUNCTIONS: readonly SearchDefinerSpec[] = [
    {
        name: 'search_work_item_titles',
        argTypes: 'text, text, text, text, boolean, text[], integer',
        caller: 'src/app-layer/repositories/WorkItemRepository.ts',
        tables: { w: 'WorkItem', p: 'Project' },
        cap: 100,
        returns: ['id', 'ordinal'],
        bodySha256: 'c143bb0d8a2b694379ee927664254b4c312c4a20c14d8ff82d2d07beb7d06fa8',
    },
    {
        name: 'search_work_item_title_words',
        argTypes: 'text, boolean, text[], integer',
        caller: 'src/app-layer/repositories/WorkItemRepository.ts',
        tables: { w: 'WorkItem', p: 'Project' },
        cap: 1000,
        returns: ['id'],
        bodySha256: '97383d942fa69de346751312b03d1786f57e1ac842a4b14f2e2f5ab8320e6cbf',
    },
    {
        name: 'search_work_item_title_substring',
        argTypes: 'text, boolean, text[], integer',
        caller: 'src/app-layer/repositories/WorkItemRepository.ts',
        tables: { w: 'WorkItem', p: 'Project' },
        cap: 1000,
        returns: ['id'],
        bodySha256: '86b6d8da232122042e3131b1ec8c58f0171a9e29ee6c68c67380f7888eca687d',
    },
    {
        name: 'search_project_names',
        argTypes: 'text, text, text, boolean, text[], integer',
        caller: 'src/app-layer/repositories/ProjectRepository.ts',
        tables: { p: 'Project' },
        cap: 100,
        returns: ['id', 'ordinal'],
        bodySha256: '4562dd30b15746cd279b7b65ea45ba10ea1606e35bf2eb9f2c4827a3373ac55c',
    },
    {
        name: 'search_item_contents',
        argTypes: 'text, boolean, text[], integer',
        caller: 'src/app-layer/repositories/SearchVectorRepository.ts',
        tables: { s: 'SearchVector', w: 'WorkItem', p: 'Project', c: 'Comment' },
        cap: 1000,
        returns: ['workItemId', 'commentId', 'rank', 'bounded'],
        bodySha256: 'a93ffe3144d4ca5bc07bc219c04af1c199817ef7604e346502a5dd905da105b4',
        candidates: { bound: 2000, walkWindow: 50000, largeWorkspace: 100000, denseSample: 2000, denseMatches: 100 },
        planSettings: true,
    },
    // Sub-phase 4.1a (decision 347's titles; migration `20261230120000_pages`): a
    // page's tree is the workspace's or a live, unarchived, visible project's.
    {
        name: 'search_page_titles',
        argTypes: 'text, text, text, boolean, text[], integer',
        caller: 'src/app-layer/repositories/PageRepository.ts',
        tables: { g: 'Page', p: 'Project' },
        cap: 100,
        returns: ['id', 'ordinal'],
        bodySha256: 'd3d75c0baab36cab211a3367400bbdb49c579140ce0e312bd122bc069b02e353',
    },
    // Sub-phase 4.1f (decision 347; migration `20270107120000_page_search_vectors`):
    // page bodies and page comments, bounded as decision 250 bounds the items'.
    {
        name: 'search_page_contents',
        argTypes: 'text, boolean, text[], integer',
        caller: 'src/app-layer/repositories/PageSearchVectorRepository.ts',
        tables: { s: 'PageSearchVector', g: 'Page', p: 'Project', c: 'Comment' },
        cap: 1000,
        returns: ['pageId', 'commentId', 'rank', 'bounded'],
        bodySha256: 'e10c8c199268b18a4a0536707b8685a4df233d70b0c8a1fab69a5591480612d3',
        candidates: { bound: 2000, walkWindow: 50000, largeWorkspace: 100000, denseSample: 2000, denseMatches: 100 },
        planSettings: true,
    },
    // Sub-phase 4.4b (decision 452; migration `20270111120200_attachment_search`):
    // the names of live, listed attachments of items and items' comments, one
    // row per item (its best attachment), bounded as decision 250 bounds the items'.
    {
        name: 'search_attachment_names',
        argTypes: 'text, boolean, text[], integer',
        caller: 'src/app-layer/repositories/SearchVectorRepository.ts',
        tables: { s: 'AttachmentSearchVector', a: 'Attachment', w: 'WorkItem', p: 'Project', c: 'Comment' },
        cap: 1000,
        returns: ['attachmentId', 'workItemId', 'pageId', 'commentId', 'rank', 'bounded'],
        bodySha256: 'e51a195bde9e765e872f18e0b6a282984571e431f0fd8cfc46653bd2a0cc13fa',
        candidates: { bound: 2000, walkWindow: 50000, largeWorkspace: 100000, denseSample: 2000, denseMatches: 100 },
        planSettings: true,
    },
    // 4.4c (decision 452): the same over the names of live, listed attachments
    // of pages and page comments, one row per page (its best attachment), under
    // the page tree's visibility. A function of its own, so the item function's
    // body and hash stand (`docs/search.md`, "Page attachments (4.4c)").
    {
        name: 'search_page_attachment_names',
        argTypes: 'text, boolean, text[], integer',
        caller: 'src/app-layer/repositories/SearchVectorRepository.ts',
        tables: { s: 'AttachmentSearchVector', a: 'Attachment', g: 'Page', p: 'Project', c: 'Comment' },
        cap: 1000,
        returns: ['attachmentId', 'pageId', 'commentId', 'rank', 'bounded'],
        bodySha256: 'fd2af2f6967f6a0009ce10500b95bab3c0689dc8a7ab104d7d5daa5f2c12507b',
        candidates: { bound: 2000, walkWindow: 50000, largeWorkspace: 100000, denseSample: 2000, denseMatches: 100 },
        planSettings: true,
    },
];

/** One `CREATE FUNCTION search_…` as written in a migration. */
export interface SearchDefinerDefinition {
    name: string;
    /** The parameter list, as written. */
    params: string;
    /** The `RETURNS TABLE (…)` column list, as written. */
    returns: string;
    /** Everything between the closing `)` of RETURNS TABLE and `AS $fn$`: language, volatility, SECURITY DEFINER, SET. */
    attributes: string;
    /** The body between the `$fn$` delimiters, exactly. */
    body: string;
}

const DEFINITION = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(search_\w+)\s*\(([\s\S]*?)\)\s*RETURNS\s+TABLE\s*\(([^)]*)\)([\s\S]*?)\bAS\s+\$fn\$([\s\S]*?)\$fn\$\s*;/g;

/** Every search function a migration's SQL defines, in order. */
export function definitionsIn(sql: string): SearchDefinerDefinition[] {
    return [...sql.matchAll(DEFINITION)].map((m) => ({ name: m[1]!, params: m[2]!, returns: m[3]!, attributes: m[4]!, body: m[5]! }));
}

/** Any `CREATE FUNCTION search_…` header, matched or not by {@link DEFINITION} (so an unparsable one is not missed). */
export function definitionHeadersIn(sql: string): string[] {
    return [...sql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(search_\w+)/g)].map((m) => m[1]!);
}

export function bodySha256(body: string): string {
    return createHash('sha256').update(body).digest('hex');
}

/** The SQL with its comments blanked, so a check never matches inside one. */
function codeOnly(sql: string): string {
    return sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, ' ');
}

/**
 * Every way the body of `spec`'s function could stop isolating, as sentences;
 * empty when it holds. `params`, `returns` and `attributes` come from the
 * header (a migration's, or the catalogue's equivalents).
 */
export function definerProblems(spec: SearchDefinerSpec, def: Pick<SearchDefinerDefinition, 'params' | 'returns' | 'attributes' | 'body'>): string[] {
    const problems: string[] = [];
    const body = codeOnly(def.body);
    const attributes = codeOnly(def.attributes);

    // ── The header ───────────────────────────────────────────────────
    if (!/\bSECURITY\s+DEFINER\b/i.test(attributes)) problems.push('not SECURITY DEFINER');
    if (!new RegExp(`\\bSET\\s+search_path\\s*=\\s*${SEARCH_DEFINER_SEARCH_PATH.replace(/ /g, '\\s*')}\\s*(\\n|$)`, 'i').test(attributes)) {
        problems.push(`search_path is not fixed to ${SEARCH_DEFINER_SEARCH_PATH}`);
    }
    if (/\bLEAKPROOF\b/i.test(attributes) && !/\bNOT\s+LEAKPROOF\b/i.test(attributes)) problems.push('marked LEAKPROOF');
    const configured = [...attributes.matchAll(/\bSET\s+(\w+)\s*(?:=|\bTO\b)\s*([^\n]*)/gi)].map((m) => ({ name: m[1]!.toLowerCase(), value: m[2]!.trim() }));
    for (const s of configured) {
        if (s.name === 'search_path') continue;
        if (s.name === 'plan_cache_mode' && spec.planSettings && s.value === 'force_custom_plan') continue;
        if (s.name === 'jit' && spec.planSettings && s.value === 'off') continue;
        problems.push(`sets ${s.name} = ${s.value}`);
    }
    if (spec.planSettings && !configured.some((s) => s.name === 'plan_cache_mode')) problems.push('does not set plan_cache_mode = force_custom_plan');
    if (spec.planSettings && !configured.some((s) => s.name === 'jit')) problems.push('does not set jit = off');
    const paramNames = def.params.split(',').map((p) => p.trim().split(/\s+/)[0]!).filter(Boolean);
    for (const name of paramNames) if (/tenant/i.test(name)) problems.push(`takes the workspace as an argument (${name})`);
    if (!paramNames.includes('p_limit')) problems.push('has no p_limit parameter');
    if (!paramNames.includes('p_all_projects') || !paramNames.includes('p_project_ids')) problems.push('does not take the visibility input (p_all_projects, p_project_ids)');
    const returned = def.returns.split(',').map((c) => c.trim().split(/\s+/)[0]!.replace(/"/g, ''));
    if (returned.join(',') !== spec.returns.join(',')) problems.push(`returns ${returned.join(', ')}, not ${spec.returns.join(', ')}`);

    // ── The workspace, from app.tenant_id and nowhere else ───────────
    const settings = [...body.matchAll(/current_setting\s*\(([^)]*)\)/g)].map((m) => m[1]!.replace(/\s+/g, ' ').trim());
    if (settings.length !== 1 || settings[0] !== "'app.tenant_id', true") problems.push('does not read app.tenant_id exactly once (current_setting)');
    if (!/\bv_tenant\s+text\s*:=\s*NULLIF\s*\(\s*current_setting\s*\(\s*'app\.tenant_id'\s*,\s*true\s*\)\s*,\s*''\s*\)\s*;/.test(body)) {
        problems.push("does not bind v_tenant := NULLIF(current_setting('app.tenant_id', true), '')");
    }
    const guard = body.search(/\bIF\s+v_tenant\s+IS\s+NULL\s+THEN\s+RETURN\s*;\s*END\s+IF\s*;/);
    const query = body.search(/\bRETURN\s+QUERY\b/);
    if (guard < 0 || query < 0 || guard > query) problems.push('does not return nothing before its query when app.tenant_id is unset');
    if ((body.match(/\bRETURN\s+QUERY\b/g) ?? []).length !== 1) problems.push('has not exactly one RETURN QUERY');
    if (/:=/.test(body.replace(/\bv_tenant\s+text\s*:=/, ''))) problems.push('assigns a variable other than v_tenant');
    for (const m of body.matchAll(/"tenantId"\s*=\s*([^\s)]+)/g)) {
        const rhs = m[1]!;
        if (rhs !== 'v_tenant' && !/^[a-z]\."tenantId"$/.test(rhs)) problems.push(`compares a workspace with ${rhs}`);
    }
    if (/\$\d/.test(body)) problems.push('reads a positional argument ($n)');

    // ── The tables: schema-qualified, each tied to the workspace ─────
    const read = [...body.matchAll(/\b(FROM|JOIN)\s+(public\.)?"(\w+)"\s+([a-z])\b/g)].map((m) => ({ kw: m[1]!, schema: m[2], table: m[3]!, alias: m[4]! }));
    for (const r of read) if (!r.schema) problems.push(`reads "${r.table}" without its schema`);
    const aliases = Object.fromEntries(read.map((r) => [r.alias, r.table]));
    if (JSON.stringify(Object.entries(aliases).sort()) !== JSON.stringify(Object.entries(spec.tables).sort())) {
        problems.push(`reads ${JSON.stringify(aliases)}, not ${JSON.stringify(spec.tables)}`);
    }
    const anchor = read[0];
    if (!anchor || anchor.kw !== 'FROM') problems.push('reads no table first with FROM');
    else if (!new RegExp(`\\b${anchor.alias}\\."tenantId"\\s*=\\s*v_tenant\\b`).test(body)) problems.push(`does not filter ${anchor.alias}."tenantId" = v_tenant`);
    for (const r of read.slice(1)) {
        if (!new RegExp(`\\b${r.alias}\\."tenantId"\\s*=\\s*(v_tenant\\b|[a-z]\\."tenantId")`).test(body)) problems.push(`reads ${r.table} without tying its workspace`);
    }

    // ── Liveness and visibility ──────────────────────────────────────
    const flat = body.replace(/\s+/g, ' ');
    for (const [alias, table] of Object.entries(spec.tables)) {
        if (table === 'WorkItem' && !flat.includes(`${alias}."deletedAt" IS NULL`)) problems.push(`does not filter ${alias}."deletedAt" (the item)`);
        if (table === 'Page' && !flat.includes(`${alias}."deletedAt" IS NULL`)) problems.push(`does not filter ${alias}."deletedAt" (the page)`);
        if (table === 'Project' && !flat.includes(`${alias}."deletedAt" IS NULL AND ${alias}."archivedAt" IS NULL`)) problems.push(`does not filter ${alias}."deletedAt" and "archivedAt" (the project)`);
        if (
            table === 'Comment' &&
            !flat.includes(`(s."commentId" IS NULL OR EXISTS (SELECT 1 FROM public."Comment" ${alias} WHERE ${alias}."id" = s."commentId" AND ${alias}."tenantId" = v_tenant AND ${alias}."deletedAt" IS NULL))`)
        ) {
            problems.push(`does not filter ${alias}."deletedAt" (the comment)`);
        }
    }
    const projectAlias = Object.entries(spec.tables).find(([, t]) => t === 'Project')?.[0];
    const itemAlias = Object.entries(spec.tables).find(([, t]) => t === 'WorkItem')?.[0];
    const pageAlias = Object.entries(spec.tables).find(([, t]) => t === 'Page')?.[0];
    const visibleColumn = itemAlias ? `${itemAlias}."projectId"` : pageAlias ? `${pageAlias}."projectId"` : `${projectAlias}."id"`;
    if (!flat.includes(`(p_all_projects IS TRUE OR ${visibleColumn} = ANY (COALESCE(p_project_ids, '{}'::text[])))`)) problems.push('does not apply project visibility');
    // A page (4.1a): a workspace page, or one of a live, unarchived project in the visibility input; nothing else.
    if (
        pageAlias &&
        !flat.includes(
            `(${pageAlias}."projectId" IS NULL OR (${projectAlias}."deletedAt" IS NULL AND ${projectAlias}."archivedAt" IS NULL AND (p_all_projects IS TRUE OR ${pageAlias}."projectId" = ANY (COALESCE(p_project_ids, '{}'::text[])))))`,
        )
    ) {
        problems.push('does not keep a page to the workspace\'s tree or a live, visible project\'s');
    }
    if ((spec.tables.s === 'SearchVector' || spec.tables.s === 'PageSearchVector' || spec.tables.s === 'AttachmentSearchVector') && !flat.includes(`s."configName" = 'islestone_bg_en'`)) {
        problems.push('does not name the configuration');
    }
    // An attachment's name (4.4b): only a live, listed attachment, in the walk and in the full match.
    const attachmentAlias = Object.entries(spec.tables).find(([, t]) => t === 'Attachment')?.[0];
    if (attachmentAlias) {
        const live = `${attachmentAlias}."deletedAt" IS NULL AND ${attachmentAlias}."placement" = 'LISTED'`;
        if (flat.split(live).length - 1 !== 2) problems.push('does not keep both the walk and the full match to live, listed attachments');
        const join = `JOIN public."Attachment" ${attachmentAlias} ON ${attachmentAlias}."id" = s."attachmentId" AND ${attachmentAlias}."tenantId" = s."tenantId"`;
        if (flat.split(join).length - 1 !== 2) problems.push("does not join each vector's attachment in its workspace");
    }

    // ── The bound ────────────────────────────────────────────────────
    // Every LIMIT is either the cap on what is returned (once, the last
    // clause of the query) or, for a function with a candidate bound
    // (decision 250), the walk's literal one-past-the-bound.
    const limits = [...flat.matchAll(/\bLIMIT\s+(LEAST\(GREATEST\(COALESCE\(p_limit, 0\), 0\), \d+\)|\d+|\S+)/g)].map((m) => m[1]!);
    const caps = limits.filter((l) => l.startsWith('LEAST('));
    const capped = caps.length === 1 && new RegExp(`LIMIT ${escapeRegExp(caps[0]!)}\\s*;`).test(flat) ? /(\d+)\)$/.exec(caps[0]!) : null;
    if (!capped) problems.push('is not bounded by LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 0), <cap>)');
    else if (Number(capped[1]) !== spec.cap) problems.push(`caps at ${capped[1]}, not ${spec.cap}`);
    const others = limits.filter((l) => !l.startsWith('LEAST('));
    if (spec.candidates === undefined) {
        for (const l of others) problems.push(`has another LIMIT ${l}`);
    } else {
        const { bound: c, walkWindow, largeWorkspace, denseSample, denseMatches } = spec.candidates;
        const expected = [largeWorkspace, denseSample, walkWindow, c + 1, c + 1].map(String);
        if (JSON.stringify(others) !== JSON.stringify(expected)) problems.push(`does not walk as pinned (LIMIT ${others.join(', ') || 'none'}, not ${expected.join(', ')})`);
        const count = (needle: string) => flat.split(needle).length - 1;
        // The vectors' parent: a work item (`search_item_contents`) or, from 4.1f, a page (`search_page_contents`).
        // A page's attachments too (4.4c, `search_page_attachment_names`): the function reads a page and no item.
        const page = pageAlias !== undefined && itemAlias === undefined;
        const vectors = spec.tables.s ?? 'SearchVector';
        const parent = page ? 'g' : 'w';
        const parentKey = page ? 'pageId' : 'workItemId';
        const projectJoin = page
            ? 'LEFT JOIN public."Project" p ON p."id" = g."projectId" AND p."tenantId" = g."tenantId"'
            : 'JOIN public."Project" p ON p."id" = w."projectId" AND p."tenantId" = w."tenantId"';
        // Every read of the vectors names the workspace and the configuration before the next read.
        const reads = flat.split(`FROM public."${vectors}" s`).slice(1);
        if (reads.some((after) => !after.includes(`s."tenantId" = v_tenant AND s."configName" = 'islestone_bg_en'`))) {
            problems.push(`reads "${vectors}" without the workspace and the configuration`);
        }
        // The walk and the full match each carry every predicate (the full match's parent predicates in `live`).
        for (const [needle, what] of [
            [`s."lexemes" @@ websearch_to_tsquery('islestone_bg_en', p_query)`, 'the match'],
            [projectJoin, 'the project, joined in its workspace,'],
            [`${parent}."deletedAt" IS NULL`, page ? "the page's deletedAt" : "the item's deletedAt"],
            ['(s."commentId" IS NULL OR EXISTS (SELECT 1 FROM public."Comment" c WHERE c."id" = s."commentId" AND c."tenantId" = v_tenant AND c."deletedAt" IS NULL))', 'the comment\'s deletedAt'],
            ['p."deletedAt" IS NULL AND p."archivedAt" IS NULL', 'the project\'s liveness'],
            [`(p_all_projects IS TRUE OR ${parent}."projectId" = ANY (COALESCE(p_project_ids, '{}'::text[])))`, 'project visibility'],
            ['ORDER BY s."updatedAt" DESC, s."id" DESC LIMIT 2001'.replace('2001', String(c + 1)), 'newest first, one past the bound'],
        ] as const) {
            if (count(needle) !== 2) problems.push(`does not apply ${what} to both the walk and the full match`);
        }
        // The walk joins the parent in its workspace; the full match only the live, visible parents of the workspace.
        const parentJoin = page
            ? 'JOIN public."Page" g ON g."id" = s."pageId" AND g."tenantId" = s."tenantId"'
            : 'JOIN public."WorkItem" w ON w."id" = s."workItemId" AND w."tenantId" = s."tenantId"';
        if (count(parentJoin) !== 1) problems.push(`does not join the walk's ${page ? 'page' : 'item'} in its workspace`);
        const liveParents = page
            ? `FROM public."Page" g LEFT JOIN public."Project" p ON p."id" = g."projectId" AND p."tenantId" = g."tenantId" WHERE g."tenantId" = v_tenant AND g."deletedAt" IS NULL`
            : `FROM public."WorkItem" w JOIN public."Project" p ON p."id" = w."projectId" AND p."tenantId" = w."tenantId" WHERE w."tenantId" = v_tenant AND w."deletedAt" IS NULL`;
        if (!flat.includes(liveParents) || !flat.includes(`FROM matched s JOIN live l ON l."id" = s."${parentKey}"`)) {
            problems.push(`does not keep the full match to the workspace's live, visible ${page ? 'pages' : 'items'}`);
        }
        if (!flat.includes(`ORDER BY s."updatedAt" DESC, s."id" DESC LIMIT ${walkWindow}) s`)) problems.push('does not walk the newest vectors first (s."updatedAt", s."id")');
        if (!flat.includes(`count(*) >= ${largeWorkspace} AS "large"`) || !flat.includes(`count(*) >= ${denseMatches} AS "dense"`)) problems.push('does not gate the walk on the workspace\'s size and the query\'s density');
        if (!flat.includes(`WHERE (SELECT count(*) FROM recent) > ${c}`) || !flat.includes(`WHERE (SELECT count(*) FROM recent) <= ${c}`)) problems.push(`does not fall back to every match when the walk holds ${c} or fewer`);
        if (!flat.includes(`(count(*) OVER ()) > ${c} AS "bounded"`)) problems.push(`does not say when more than ${c} candidates matched ("bounded")`);
        if (!flat.includes(`WHERE r."recency" <= ${c}`)) problems.push(`ranks more than ${c} candidates`);
    }

    return problems;
}
