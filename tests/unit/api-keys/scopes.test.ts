/**
 * API key scopes (sub-phase 5.2a; owner decisions 645 and 647; ADR 0020): a
 * closed list mapped to fixed permission keys, and a key's set the
 * intersection of its person's and its scopes', never wider than either.
 */
import { API_KEY_SCOPES, SCOPE_PERMISSIONS, coarseFlagsForKey, knownScopes, permissionsForKey, scopeListProblem } from '@/lib/api-keys/scopes';
import { PERMISSION_SCHEMA, getPermissionsForRole, type PermissionSet } from '@/lib/permissions';
import type { Role } from '@prisma/client';

const ROLES: Role[] = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER', 'GUEST'];

function granted(set: PermissionSet): string[] {
    return (Object.keys(PERMISSION_SCHEMA) as (keyof PermissionSet)[]).flatMap((d) =>
        PERMISSION_SCHEMA[d].filter((a) => (set[d] as Record<string, boolean>)[a]).map((a) => `${d}.${a}`),
    );
}

describe('the scope list', () => {
    it('is closed, with no wildcard', () => {
        expect(API_KEY_SCOPES).toEqual(['workspace:read', 'work_items:read', 'work_items:write', 'comments:write', 'work_items:delete']);
        expect(scopeListProblem(['*'])).toMatch(/Unknown scope/);
        expect(scopeListProblem(['work_items:*'])).toMatch(/Unknown scope/);
        expect(scopeListProblem([])).toMatch(/at least one/);
        expect(scopeListProblem(['workspace:read', 'workspace:read'])).toMatch(/twice/);
        expect(scopeListProblem(['workspace:read'])).toBeNull();
    });

    it('no scope maps to an admin, API key, integration, automation-building or person-only key', () => {
        const all = Object.values(SCOPE_PERMISSIONS).flat();
        for (const key of all) {
            expect(key).not.toMatch(/^(admin|api_keys|integrations|billing|agents)\./);
            expect(['automations.manage', 'time.track', 'time.approve', 'time.rates', 'workload.time_off', 'workload.manage', 'analytics.people']).not.toContain(key);
        }
    });

    it('drops a stored scope it no longer knows', () => {
        expect(knownScopes(['work_items:read', 'retired:scope', 'workspace:read'])).toEqual(['workspace:read', 'work_items:read']);
    });
});

describe('a key\'s permission set', () => {
    it('is never wider than its person\'s or its scopes\', for every role and every scope list', () => {
        const lists: string[][] = [];
        for (let mask = 1; mask < 1 << API_KEY_SCOPES.length; mask += 1) lists.push(API_KEY_SCOPES.filter((_, i) => mask & (1 << i)));
        for (const role of ROLES) {
            const person = getPermissionsForRole(role);
            const personKeys = new Set(granted(person));
            for (const scopes of lists) {
                const scopeKeys = new Set(scopes.flatMap((s) => SCOPE_PERMISSIONS[s as keyof typeof SCOPE_PERMISSIONS]));
                const key = granted(permissionsForKey(person, scopes));
                for (const k of key) {
                    expect({ role, scopes, k, person: personKeys.has(k), scope: scopeKeys.has(k as never) }).toEqual({ role, scopes, k, person: true, scope: true });
                }
                expect(key.sort()).toEqual([...personKeys].filter((k) => scopeKeys.has(k as never)).sort());
            }
        }
    });

    it('a Viewer\'s key with every scope still reads only', () => {
        const set = permissionsForKey(getPermissionsForRole('VIEWER'), [...API_KEY_SCOPES]);
        expect(granted(set).sort()).toEqual(['cycles.view', 'projects.view', 'work_items.view']);
        expect(coarseFlagsForKey(set)).toEqual({ canRead: true, canWrite: false, canAdmin: false, canExport: false });
    });

    it('a Guest\'s key holds nothing (decision 204)', () => {
        const set = permissionsForKey(getPermissionsForRole('GUEST'), [...API_KEY_SCOPES]);
        expect(granted(set)).toEqual([]);
        expect(coarseFlagsForKey(set).canRead).toBe(false);
    });

    it('never holds canAdmin or canExport, even for an Owner with every scope', () => {
        const set = permissionsForKey(getPermissionsForRole('OWNER'), [...API_KEY_SCOPES]);
        expect(coarseFlagsForKey(set)).toEqual({ canRead: true, canWrite: true, canAdmin: false, canExport: false });
        expect(set.admin.manage).toBe(false);
        expect(set.api_keys.create).toBe(false);
    });
});
