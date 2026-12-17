/**
 * The workspace sidebar's navigation: what it lists, in what order, behind
 * which gate. Written fresh for Islestone (sub-phase 1.7); the roadmap
 * forbids porting inflect-compliance's compliance list, and ADR 0006 fixes
 * the words (My Work, Inbox, Projects, Views, Settings).
 *
 * `NAV_PATHS` is the one list of the shell's routes. The command palette's
 * navigation rows read it, so the sidebar and the palette cannot disagree
 * about where My Work is. A route added here also goes in
 * `MAIN_PAGES` (`@/lib/nav/page-segregation`) and in `common.sections`
 * (the back affordance's labels); the page-segregation guard holds the first.
 *
 * This module imports no component (the icons are leaf SVG modules), so the
 * palette can share it without a cycle.
 */
import type { Role } from '@prisma/client';
import { useTranslations } from 'next-intl';

import { Bell, CalendarRefresh, SquareCheck, ChartArea2, Gauge6, Timer2, EnvelopeArrowRight, Folder, GridLayoutRows, InputField, MarketingTarget, Page2, UserCheck, Views, Workflow } from '@inflect/ui/components/ui/icons/nucleo';
import { membershipOpensAdminConsole } from '@/lib/auth/edge-admin-roles';
import type { PermissionSet } from '@/lib/permissions';
import { usePendingIntakeCount } from '@/components/intake/data/intake-data';
import { usePermissions, useTenantContext, useTenantHref } from '@/lib/tenant-context-provider';

import type { NavGlyph } from './nav-item';

/** Every page the shell links to, relative to `/t/<slug>`. */
export const NAV_PATHS = {
    myWork: '/my-work',
    inbox: '/inbox',
    // Sub-phase 3.4b: one sidebar entry, Time, over My time; 3.4c adds Timesheets, 3.4d Time totals.
    time: '/time',
    timesheets: '/time/timesheets',
    timeTotals: '/time/totals',
    workItems: '/work-items',
    projects: '/projects',
    cycles: '/cycles',
    intake: '/intake',
    forms: '/forms',
    views: '/views',
    // Decision 222: one sidebar entry, Roadmap, over three pages: the Roadmap
    // page (3.2c, the entry's landing page), Goals and Initiatives (3.2b).
    // `ROADMAP_AREA` marks the entry current on every page under it.
    roadmap: '/roadmap',
    goals: '/roadmap/goals',
    initiatives: '/roadmap/initiatives',
    // Sub-phase 3.5a (decision 297): the Workload page, people by weeks.
    workload: '/workload',
    // Sub-phase 3.6a (decision 324): the Analytics page; from 3.6d its dashboards.
    analytics: '/analytics',
    // Sub-phase 4.1a (decision 341): Workspace pages, the workspace's page tree.
    pages: '/pages',
    // Sub-phase 4.5a (decision 479): the Checklists page; its Records tab with 4.5b.
    checklists: '/checklists',
    // Sub-phase 5.1b: the Automations page (rules), its Execution log and Analytics tabs.
    automations: '/automations',
    automationExecutions: '/automations/executions',
    automationAnalytics: '/automations/analytics',
    settings: '/settings',
} as const;

/** The Time entry's area: every page under it (3.4b; Timesheets and Time totals join it). */
export const TIME_AREA = '/time';

/** The Roadmap entry's area: every page under it (decision 222). */
export const ROADMAP_AREA = '/roadmap';

/**
 * Whether the sidebar shows the Pages entry (sub-phase 4.1a). Built and held
 * back in 4.1a while a page held nothing editable; turned on by 4.1b with the
 * editor (docs/porting/maps/4.1.md, "Split"). The entry itself is below.
 */
export const PAGES_IN_SIDEBAR = true;

/** The Pages entry's area: every page under it (a page's own URL is `/pages/<id>`, 4.1a). */
export const PAGES_AREA = '/pages';

/** The Automations entry's area: its three tabs (5.1b). */
export const AUTOMATIONS_AREA = '/automations';

/** The Analytics entry's area: every page under it (3.6a; 3.6d's dashboards join it). */
export const ANALYTICS_AREA = '/analytics';

export type NavRouteKey = keyof typeof NAV_PATHS;

/**
 * Whether the signed-in member may open Settings: the `admin.view` key, on a
 * membership whose OWN built-in role opens the admin console (a custom role
 * granting `admin.view` to a Member does not). The sidebar's gear, the
 * palette row and the page itself ask the same two questions; the page asks
 * them on the server.
 */
export function mayOpenSettings(perms: PermissionSet, membershipRole: Role | undefined): boolean {
    return perms.admin.view === true && membershipOpensAdminConsole(membershipRole);
}

/** Settings → API keys (5.2a, decision 651): the one Settings page with a gate of its own. */
export const SETTINGS_API_KEYS_PATH = '/settings/api-keys';

/**
 * Whether the signed-in member may open Settings → API keys (5.2a; decision
 * 651; the map's rule 28): `api_keys.create` (their own keys) or
 * `api_keys.manage` (every key). No membership-role term: the key routes sit
 * at `/api/t/<slug>/api-keys`, outside `/admin`. Never a widened
 * `mayOpenSettings`; the page asks the same on the server.
 */
export function mayOpenApiKeySettings(perms: PermissionSet): boolean {
    return perms.api_keys?.create === true || perms.api_keys?.manage === true;
}

/**
 * Where the gear and the palette's Settings row lead (5.2a, decision 651):
 * Settings under `mayOpenSettings`, else Settings → API keys under
 * `mayOpenApiKeySettings`, else nowhere (no gear, no row).
 */
export function settingsLandingOf(perms: PermissionSet, membershipRole: Role | undefined): string | null {
    if (mayOpenSettings(perms, membershipRole)) return NAV_PATHS.settings;
    if (mayOpenApiKeySettings(perms)) return SETTINGS_API_KEYS_PATH;
    return null;
}

export interface NavItemDef {
    /** Which route this is; its test id is `nav-<key>`. */
    key: NavRouteKey;
    href: string;
    label: string;
    icon: NavGlyph;
    badge?: string | number;
    /** Accessible description of what `badge` counts (see NavItem). */
    badgeLabel?: string;
    /** If set, the item is shown only when this is strictly `true` (fail-closed). */
    visible?: boolean;
    /** The path prefix the item is current under, when wider than `href` (the Roadmap entry's three pages). */
    activePrefix?: string;
}

export interface NavSectionDef {
    title?: string;
    items: NavItemDef[];
}

/**
 * The sidebar's sections.
 *
 *   (untitled)   My Work, Inbox, Time (3.4b) — the member's own work, notifications and time
 *   Workspace    Work items, Projects, Cycles (2.5a), Roadmap (3.2b), Workload (3.5a), Analytics (3.6a), Intake and Forms (2.6a), Views
 *
 * Settings is the footer gear, not a row. Work items (the workspace-wide
 * list and board) and Projects arrived with 2.3; the Inbox unread badge
 * arrives with 2.7.
 */
export function useNavSections(): NavSectionDef[] {
    const tenantHref = useTenantHref();
    const t = useTranslations('nav');
    const perms = usePermissions();
    // Sub-phase 2.6a: Intake for readers of intake, with the count of new
    // requests (owner decision 95); the page asks the key on the server.
    const readsIntake = perms.intake?.view === true;
    const pending = usePendingIntakeCount(readsIntake).data?.total ?? 0;

    const sections: NavSectionDef[] = [
        {
            items: [
                { key: 'myWork', href: tenantHref(NAV_PATHS.myWork), label: t('myWork'), icon: UserCheck },
                { key: 'inbox', href: tenantHref(NAV_PATHS.inbox), label: t('inbox'), icon: Bell },
                // Sub-phase 3.4b (decision 265): the person's own time, for holders of time.track
                // (and, from 3.4c, those who approve weeks), current on every page under /time.
                {
                    key: 'time',
                    href: tenantHref(timeLandingOf(perms)),
                    label: t('time'),
                    icon: Timer2,
                    visible: mayOpenTimeOf(perms),
                    activePrefix: tenantHref(TIME_AREA),
                },
            ],
        },
        {
            title: t('workspace'),
            items: [
                // Each workspace row shows to a holder of the key its page asks on the
                // server. Every workspace-wide role holds them; a GUEST holds none until
                // 8.4 (owner decision 204), so its sidebar is My Work and Inbox.
                { key: 'workItems', href: tenantHref(NAV_PATHS.workItems), label: t('workItems'), icon: GridLayoutRows, visible: perms.work_items?.view === true },
                { key: 'projects', href: tenantHref(NAV_PATHS.projects), label: t('projects'), icon: Folder, visible: perms.projects?.view === true },
                // Sub-phase 2.5a (`cycles.view`).
                { key: 'cycles', href: tenantHref(NAV_PATHS.cycles), label: t('cycles'), icon: CalendarRefresh, visible: perms.cycles?.view === true },
                // Decision 222 (`goals.view`): the Roadmap page (3.2c), Goals and Initiatives (3.2b).
                {
                    key: 'roadmap',
                    href: tenantHref(NAV_PATHS.roadmap),
                    label: t('roadmap'),
                    icon: MarketingTarget,
                    visible: perms.goals?.view === true,
                    activePrefix: tenantHref(ROADMAP_AREA),
                },
                // Sub-phase 3.5a (decisions 297 and 298: `workload.view`): people by weeks.
                { key: 'workload', href: tenantHref(NAV_PATHS.workload), label: t('workload'), icon: Gauge6, visible: perms.workload?.view === true },
                // Sub-phase 3.6a (decisions 324 and 329: `analytics.view`): counts and the fixed charts.
                {
                    key: 'analytics',
                    href: tenantHref(NAV_PATHS.analytics),
                    label: t('analytics'),
                    icon: ChartArea2,
                    visible: perms.analytics?.view === true,
                    activePrefix: tenantHref(ANALYTICS_AREA),
                },
                {
                    key: 'intake',
                    href: tenantHref(NAV_PATHS.intake),
                    label: t('intake'),
                    icon: EnvelopeArrowRight,
                    visible: readsIntake,
                    ...(pending > 0 ? { badge: pending, badgeLabel: t('intakeBadge', { count: pending }) } : {}),
                },
                // Sub-phase 4.1a (decision 339: `pages.view`): Workspace pages, shown since 4.1b.
                {
                    key: 'pages',
                    href: tenantHref(NAV_PATHS.pages),
                    label: t('pages'),
                    icon: Page2,
                    visible: PAGES_IN_SIDEBAR && mayReadPagesOf(perms),
                    activePrefix: tenantHref(PAGES_AREA),
                },
                // Sub-phase 4.5a (decisions 467 and 479: `checklists.view`): the Checklists page.
                { key: 'checklists', href: tenantHref(NAV_PATHS.checklists), label: t('checklists'), icon: SquareCheck, visible: perms.checklists?.view === true, activePrefix: tenantHref(NAV_PATHS.checklists) },
                // Sub-phase 5.1b (decision 616: `automations.view`): rules, the execution log and analytics.
                {
                    key: 'automations',
                    href: tenantHref(NAV_PATHS.automations),
                    label: t('automations'),
                    icon: Workflow,
                    visible: perms.automations?.view === true,
                    activePrefix: tenantHref(AUTOMATIONS_AREA),
                },
                // Every member who sees projects may send a request through an open form.
                { key: 'forms', href: tenantHref(NAV_PATHS.forms), label: t('forms'), icon: InputField, visible: perms.projects?.view === true },
                { key: 'views', href: tenantHref(NAV_PATHS.views), label: t('views'), icon: Views, visible: perms.views?.view === true },
            ],
        },
    ];

    // DEFENSE-IN-DEPTH: the server resolves permissions per request, and
    // each page asserts its own; this filter keeps a gated row off the
    // sidebar. Fail-closed: an item with `visible` set shows only when it is
    // strictly `true`, so a permission bag missing a key hides the row.
    return sections
        .map((section) => ({
            ...section,
            items: section.items.filter((item) => item.visible === undefined || item.visible === true),
        }))
        .filter((section) => section.items.length > 0);
}

/** Whether the current member may open Settings (see `mayOpenSettings`). */
export function useMayOpenSettings(): boolean {
    const perms = usePermissions();
    const { membershipRole } = useTenantContext();
    return mayOpenSettings(perms, membershipRole);
}

/** Where the current member's gear and palette row lead, or null (see `settingsLandingOf`). */
export function useSettingsLanding(): string | null {
    const perms = usePermissions();
    const { membershipRole } = useTenantContext();
    return settingsLandingOf(perms, membershipRole);
}

/**
 * The Time entry's rule (3.4b): a holder of `time.track` or `time.approve`,
 * and from 3.4d of `time.view` (Time totals). The pages ask the same on the
 * server.
 */
export function mayOpenTimeOf(perms: PermissionSet): boolean {
    return perms.time?.track === true || perms.time?.approve === true || perms.time?.view === true;
}

/** Where the Time entry opens: My time for whoever records or approves time, else Time totals (a `time.view` holder alone, 3.4d). */
export function timeLandingOf(perms: PermissionSet): string {
    return perms.time?.track === true || perms.time?.approve === true ? NAV_PATHS.time : NAV_PATHS.timeTotals;
}

/**
 * Pages' rule (4.1a, decision 339): a holder of `pages.view`, the key every
 * page route takes. The Pages entry and (4.1f) the palette's Pages group ask it.
 */
export function mayReadPagesOf(perms: PermissionSet): boolean {
    return perms.pages?.view === true;
}

/** Whether the current member may open the Time entry (`mayOpenTimeOf`). */
export function useMayOpenTime(): boolean {
    return mayOpenTimeOf(usePermissions());
}
