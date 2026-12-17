/**
 * Canonical parent resolver.
 *
 * Copied from inflect-compliance `src/lib/nav/canonical-parents.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (sub-phase 1.7); the resolver is
 * kept and the map, which named the compliance routes, starts empty.
 *
 * Maps each route in `SUBPAGES` to the page the back affordance
 * should fall back to when no in-tab referrer is available (cold load,
 * fresh tab, deep link, history-cleared session).
 *
 * Convention: the canonical parent is the route one structural step up
 * from the subpage in the IA — NOT necessarily the URL parent. A nested
 * subpage like `/projects/[projectId]/items/[itemId]` falls back to
 * `/projects/[projectId]` (its parent entity), not `/projects`, because the
 * member's mental-model parent is the project page.
 *
 * Patterns are written in the `[param]` form. The resolver normalises a
 * runtime pathname via `normalizePathname` (RQ4-1) before lookup.
 *
 * Labels are CONTEXTUAL — they name the destination ("Back to Projects").
 * Labels are static English; localisation threading is a follow-up — the
 * strings are short and consistent so the upgrade is mechanical.
 */
import { normalizePathname } from './page-segregation';

export interface CanonicalParent {
    /** Pattern relative to `/t/[tenantSlug]` — joined at render time. */
    href: string;
    /** Trailing portion of the affordance label: "Back to <label>". */
    label: string;
}

/**
 * Subpage pattern → canonical parent. Phase 2 brought the first subpages
 * (a project's page and a work item's page, sub-phase 2.3); each new one
 * gets its parent here, and `tests/guards/back-affordance-no-cycles.test.ts` walks
 * the map.
 */
const PARENT_MAP: Record<string, CanonicalParent> = {
    // Sub-phase 2.3. A work item's page falls back to the workspace list (its
    // project is in the URL only by key, so the list is the stable parent).
    '/work-items/[workItemKey]': { href: '/work-items', label: 'Work items' },
    '/projects/[projectKey]': { href: '/projects', label: 'Projects' },
    // Sub-phase 2.5a.
    '/cycles/[cycleId]': { href: '/cycles', label: 'Cycles' },
    // Sub-phase 2.5b. A project's milestones fall back to the project; one
    // milestone to its project's milestones.
    '/projects/[projectKey]/milestones': { href: '/projects/[projectKey]', label: 'Project' },
    '/projects/[projectKey]/milestones/[milestoneId]': { href: '/projects/[projectKey]/milestones', label: 'Milestones' },
    // Sub-phase 2.6a.
    '/projects/[projectKey]/intake': { href: '/intake', label: 'Intake' },
    '/forms/[formId]': { href: '/forms', label: 'Forms' },
    '/settings/intake': { href: '/settings', label: 'Settings' },
    // Decision 55. Each Settings section falls back to Settings; a team's
    // workflow to the teams list.
    '/settings/teams': { href: '/settings', label: 'Settings' },
    '/settings/teams/[teamId]': { href: '/settings/teams', label: 'Teams' },
    '/settings/work-item-types': { href: '/settings', label: 'Settings' },
    // Sub-phase 2.4b-b: a type's fields fall back to the types list.
    '/settings/work-item-types/[typeId]': { href: '/settings/work-item-types', label: 'Work item types' },
    // Sub-phase 2.8c: a type's default review steps fall back to the types list.
    '/settings/work-item-types/[typeId]/review-steps': { href: '/settings/work-item-types', label: 'Work item types' },
    '/settings/labels': { href: '/settings', label: 'Settings' },
    '/settings/projects': { href: '/settings', label: 'Settings' },
    '/settings/project-templates': { href: '/settings', label: 'Settings' },
    // Sub-phase 2.7c.
    '/inbox/preferences': { href: '/inbox', label: 'Inbox' },
    '/settings/notifications': { href: '/settings', label: 'Settings' },
    // Sub-phase 2.7e. A project's lists fall back to the project.
    '/settings/recipient-lists': { href: '/settings', label: 'Settings' },
    '/settings/api-keys': { href: '/settings', label: 'Settings' },
    // Sub-phase 5.2c: a webhook's delivery log falls back to the webhooks.
    '/settings/webhooks': { href: '/settings', label: 'Settings' },
    '/settings/webhooks/[webhookId]': { href: '/settings/webhooks', label: 'Webhooks' },
    // Sub-phase 5.4a: Settings → Chat falls back to Settings; a member's chat accounts to the notification preferences.
    '/settings/chat': { href: '/settings', label: 'Settings' },
    '/account/chat': { href: '/inbox/preferences', label: 'Notification preferences' },
    '/projects/[projectKey]/recipient-lists': { href: '/projects/[projectKey]', label: 'Project' },
    // Sub-phase 3.2b: a goal's page falls back to Goals, an initiative's to Initiatives.
    '/roadmap/goals/[goalId]': { href: '/roadmap/goals', label: 'Goals' },
    '/roadmap/initiatives/[initiativeId]': { href: '/roadmap/initiatives', label: 'Initiatives' },
    // Roadmap 3.1a. A team's working calendar falls back to the calendars page.
    '/settings/working-calendars': { href: '/settings', label: 'Settings' },
    '/settings/calendar-sync': { href: '/settings', label: 'Settings' },
    // Sub-phase 3.4c.
    '/settings/time-tracking': { href: '/settings', label: 'Settings' },
    // Sub-phase 4.1a. A page falls back to Workspace pages (its tree is in its
    // breadcrumb); a project's Pages to the project.
    '/pages/[pageId]': { href: '/pages', label: 'Pages' },
    '/projects/[projectKey]/pages': { href: '/projects/[projectKey]', label: 'Project' },
    // Sub-phase 4.1e: a page's versions fall back to the page.
    '/pages/[pageId]/versions': { href: '/pages/[pageId]', label: 'Page' },
    '/settings/workload': { href: '/settings', label: 'Settings' },
    '/settings/files': { href: '/settings', label: 'Settings' },
    // Sub-phase 4.6a: the workspace's Electrical design setting.
    '/settings/electrical-design': { href: '/settings', label: 'Settings' },
    // Sub-phase 4.6b: the workspace's equipment library.
    '/settings/electrical-equipment': { href: '/settings', label: 'Settings' },
    // Sub-phase 5.5a: imports, and one import falling back to them.
    '/settings/import': { href: '/settings', label: 'Settings' },
    '/settings/import/[importId]': { href: '/settings/import', label: 'Import' },
    '/settings/working-calendars/[teamId]': { href: '/settings/working-calendars', label: 'Working calendars' },
    // Sub-phase 3.6d: a dashboard falls back to the Analytics page.
    '/analytics/dashboards/[dashboardId]': { href: '/analytics', label: 'Analytics' },
    // Sub-phase 4.5a: a checklist and a new workspace one fall back to the
    // Checklists page; a project's checklists to the project.
    '/checklists/[checklistId]': { href: '/checklists', label: 'Checklists' },
    '/checklists/new': { href: '/checklists', label: 'Checklists' },
    '/projects/[projectKey]/checklists': { href: '/projects/[projectKey]', label: 'Project' },
    '/projects/[projectKey]/checklists/new': { href: '/projects/[projectKey]/checklists', label: 'Checklists' },
    // Sub-phase 4.5b: the Records tab and a record's page.
    '/checklists/records': { href: '/checklists', label: 'Checklists' },
    '/checklists/records/[recordId]': { href: '/checklists/records', label: 'Checklist records' },
    '/projects/[projectKey]/checklists/records': { href: '/projects/[projectKey]/checklists', label: 'Checklists' },
};

/**
 * Resolve the canonical parent for a runtime pathname. Returns `null` for
 * a route that is not a known subpage (i.e. main pages and unknown routes).
 *
 * `tenantSlug` is used to expand `/t/[tenantSlug]` into the returned href.
 * Dynamic-segment values in the SUBPAGE's pattern (`[projectId]`, etc.)
 * are inherited from the input pathname when the parent references the
 * SAME segment — so `/t/acme/projects/p1/items/i1` → `/t/acme/projects/p1`,
 * NOT `/t/acme/projects/[projectId]`.
 */
/**
 * PARENT_MAP must stay acyclic (`back-affordance-no-cycles` walks it). The
 * hop cap keeps this function total if a loop is ever introduced, rather
 * than hanging.
 */
const MAX_PARENT_HOPS = 8;

/**
 * True when `referrer` sits BELOW `pathname` in the IA, so following it would
 * make "back" descend.
 *
 * WHY THIS EXISTS. `BackAffordance` prefers the referrer — the page you came
 * from — over the declared parent. Two guards already reject a referrer that
 * is the current page, or a SIBLING of it. Neither rejects a CHILD, so
 * clicking into a sub-page and pressing back returned you to the sub-page:
 *
 *   on /projects/P/settings : referrer /projects/P           -> ascends, fine
 *   on /projects/P          : referrer /projects/P/settings  -> DESCENDS
 *
 * and because the back click itself writes the referrer (NavigationTracker
 * stores the OUTGOING path), the two pages then bounce off each other.
 *
 * TWO CLAUSES, BOTH LOAD-BEARING (inflect-compliance measured both over its
 * route tree):
 *   1. URL containment.
 *   2. IA containment — walk canonical parents up from the referrer looking
 *      for the current page. Catches a page that descends through a
 *      cross-link whose parent is NOT a URL prefix.
 */
export function referrerIsDescendant(
    referrer: string,
    pathname: string,
    tenantSlug: string,
): boolean {
    if (referrer === pathname) return false;
    // 1 — URL containment. The trailing slash stops /projects/web-app
    // from counting as a child of /projects/web.
    if (referrer.startsWith(`${pathname}/`)) return true;
    // 2 — IA containment.
    let cursor = referrer;
    for (let hops = 0; hops < MAX_PARENT_HOPS; hops++) {
        const parent = resolveCanonicalParent(cursor, tenantSlug);
        if (!parent) return false;
        if (parent.href === pathname) return true;
        if (parent.href === cursor) return false;
        cursor = parent.href;
    }
    return false;
}

export function resolveCanonicalParent(
    pathname: string,
    tenantSlug: string,
): CanonicalParent | null {
    const pattern = normalizePathname(pathname);
    if (!pattern) return null;
    const parent = PARENT_MAP[pattern];
    if (!parent) return null;

    const expandedHref = expandDynamicSegments(parent.href, pattern, pathname);
    return {
        href: `/t/${tenantSlug}${expandedHref}`,
        label: parent.label,
    };
}

/**
 * Substitute `[param]` placeholders in the parent's href with the concrete
 * values from the child's pathname. Only segments that appear in BOTH the
 * child pattern and the parent href are substituted.
 */
function expandDynamicSegments(
    parentHref: string,
    childPattern: string,
    childPathname: string,
): string {
    const childPath = childPathname.replace(/^\/t\/[^/]+/, '');
    const childPatSegs = childPattern.split('/').filter(Boolean);
    const childPathSegs = childPath.split('/').filter(Boolean);
    const dynamicValues = new Map<string, string>();
    for (let i = 0; i < childPatSegs.length; i++) {
        const seg = childPatSegs[i];
        const value = childPathSegs[i];
        if (seg && seg.startsWith('[') && seg.endsWith(']') && value) {
            dynamicValues.set(seg, value);
        }
    }
    return parentHref
        .split('/')
        .map((seg) => dynamicValues.get(seg) ?? seg)
        .join('/');
}

export const CANONICAL_PARENT_MAP_INTERNAL = PARENT_MAP;
