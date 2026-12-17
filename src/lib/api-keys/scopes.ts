/**
 * The API key scopes (sub-phase 5.2a; owner decision 647; ADR 0020): a closed
 * list, no wildcard, each mapped to fixed permission keys.
 *
 * A key acts for the member who made it (decision 645). Its permission set on
 * every request is the INTERSECTION of the member's own set, read again on that
 * request (their custom role included), and the keys its scopes map to
 * (`permissionsForKey`). So a key never holds more than its person, and never
 * more than its scopes; a narrowed role narrows every key the person made.
 *
 * What a scope may never reach: an `admin.*` key, `api_keys.*`, a person-only
 * act's keys (`time.track`, `workload.time_off`, reviews' responses are asked
 * of `actsAsPerson` anyway), `integrations.*` (a key never configures egress)
 * and `automations.manage`. `tests/unit/api-keys/scopes.test.ts` holds that.
 *
 * Client-safe: the Settings page lists the scopes from here. ADR 0006 rule 2:
 * a scope is written in the UI word (`work_items:read`), and its label is a
 * `settings.apiKeys.scope.*` copy key.
 */
import type { PermissionSet } from '@/lib/permissions';
import { PERMISSION_SCHEMA } from '@/lib/permissions';
import type { PermissionKey } from '@/lib/security/permission-key';

/** The scopes, in the order the form lists them. */
export const API_KEY_SCOPES = ['workspace:read', 'work_items:read', 'work_items:write', 'comments:write', 'work_items:delete'] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/**
 * Each scope's permission keys (decision 647). `workspace:read` reads the
 * workspace's configuration (projects, teams and their statuses, types,
 * labels, cycles, milestones, custom fields, members); `work_items:read` reads
 * work items with their relations, links and comments; the write scopes are
 * 5.2b's, mapped now so a key made today keeps meaning the same thing.
 */
export const SCOPE_PERMISSIONS: Readonly<Record<ApiKeyScope, readonly PermissionKey[]>> = {
    'workspace:read': ['projects.view', 'cycles.view'],
    'work_items:read': ['work_items.view'],
    'work_items:write': ['work_items.view', 'work_items.create', 'work_items.edit', 'work_items.assign'],
    'comments:write': ['work_items.view', 'work_items.comment'],
    'work_items:delete': ['work_items.view', 'work_items.delete'],
};

/** The scopes that write (a key holding one is charged the write budget and gets `canWrite`). */
export const WRITE_SCOPES: ReadonlySet<ApiKeyScope> = new Set<ApiKeyScope>(['work_items:write', 'comments:write', 'work_items:delete']);

export function isApiKeyScope(value: string): value is ApiKeyScope {
    return (API_KEY_SCOPES as readonly string[]).includes(value);
}

/** The stored scopes a key still names, in the list's order; an unknown one is dropped. */
export function knownScopes(stored: readonly string[]): ApiKeyScope[] {
    return API_KEY_SCOPES.filter((s) => stored.includes(s));
}

/** Why a requested scope list is refused, or null: empty, unknown, or repeated. */
export function scopeListProblem(requested: readonly string[]): string | null {
    if (requested.length === 0) return 'Choose at least one scope.';
    const unknown = requested.filter((s) => !isApiKeyScope(s));
    if (unknown.length > 0) return `Unknown scope: ${unknown.join(', ')}.`;
    if (new Set(requested).size !== requested.length) return 'A scope is listed twice.';
    return null;
}

/** The permission keys a set of scopes maps to. */
export function scopePermissionKeys(scopes: readonly string[]): Set<PermissionKey> {
    const out = new Set<PermissionKey>();
    for (const scope of knownScopes(scopes)) for (const key of SCOPE_PERMISSIONS[scope]) out.add(key);
    return out;
}

/**
 * The key's permission set: every action false but those both the member's own
 * set holds and the key's scopes map to (decision 645). Never wider than either.
 */
export function permissionsForKey(member: PermissionSet, scopes: readonly string[]): PermissionSet {
    const allowed = scopePermissionKeys(scopes);
    const out = {} as Record<string, Record<string, boolean>>;
    for (const domain of Object.keys(PERMISSION_SCHEMA) as (keyof PermissionSet)[]) {
        const held = member[domain] as Record<string, boolean>;
        out[domain] = Object.fromEntries(
            PERMISSION_SCHEMA[domain].map((action) => [action, held[action] === true && allowed.has(`${domain}.${action}` as PermissionKey)]),
        );
    }
    return out as unknown as PermissionSet;
}

/**
 * The key's coarse flags (the map's rule 13): `canRead` when it reads anything,
 * `canWrite` when its intersected set holds a work-item write key, `canAdmin`
 * and `canExport` never. inflect-compliance's coarse raise is not ported.
 */
export function coarseFlagsForKey(set: PermissionSet): { canRead: boolean; canWrite: boolean; canAdmin: boolean; canExport: boolean } {
    const w = set.work_items;
    return {
        canRead: set.projects.view || set.cycles.view || w.view,
        canWrite: w.create || w.edit || w.assign || w.comment || w.delete,
        canAdmin: false,
        canExport: false,
    };
}
