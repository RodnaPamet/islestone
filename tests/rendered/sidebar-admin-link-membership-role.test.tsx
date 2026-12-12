/**
 * The sidebar's Settings link (the gear) follows the membership's OWN role, as
 * the edge's admin gate does (inflect-compliance owner decision 2026-10-30,
 * #4581 B).
 *
 * A custom role can grant `admin.view` on a Member or Viewer membership. The
 * edge reads the membership's own role and refuses that person's admin API
 * calls, so the gear would lead to pages that could not load or save. It
 * needs both: the key, and a membership the edge admits (OWNER or ADMIN). In
 * Islestone the gear opens Settings (`mayOpenSettings` in nav-config.ts).
 *
 * Copied from inflect-compliance at 5528464fc54a8681956f3b9ce23ca9c075f0420e
 * (sub-phase 1.7): Islestone's roles, and the gear's Settings target.
 *
 * Since 5.2a (owner decision 651) a member who may not open Settings but holds
 * an `api_keys` key is led by the same gear to Settings → API keys, the one
 * Settings page with a gate of its own; so "does not open Settings" now reads
 * "the gear does not lead to /settings", and where it leads is asserted.
 */
import * as React from 'react';
import { render } from '@testing-library/react';

jest.mock('next/navigation', () => ({
    useParams: () => ({ tenantSlug: 'acme' }),
    useSearchParams: () => new URLSearchParams(),
    useSelectedLayoutSegment: () => null,
    useSelectedLayoutSegments: () => [],
    usePathname: () => '/t/acme/my-work',
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
}));

jest.mock('next-intl', () => ({
    useTranslations: () => (key: string) => key,
    useLocale: () => 'en',
}));

import type { Role } from '@prisma/client';

import { SidebarContent } from '@/components/layout/SidebarNav';
import { KeyboardShortcutProvider } from '@/lib/hooks/use-keyboard-shortcut';
import { TenantProvider, type TenantContextValue } from '@/lib/tenant-context-provider';
import { getPermissionsForRole, type PermissionSet } from '@/lib/permissions';

import { makeRequestContext } from '../helpers/make-context';

function tenant(role: Role, appPermissions: PermissionSet, membershipRole: Role | undefined): TenantContextValue {
    return {
        userId: 'user-1',
        tenantId: 'tenant-1',
        tenantSlug: 'acme',
        tenantName: 'Acme',
        role,
        membershipRole,
        permissions: makeRequestContext(role).permissions,
        appPermissions,
    };
}

/** Where the gear leads, or `null` when there is none. */
function gearTarget(value: TenantContextValue): string | null {
    const { container, unmount } = render(
        <KeyboardShortcutProvider>
            <TenantProvider value={value}>
                <SidebarContent user={{ name: 'Ada' }} onLogout={() => {}} />
            </TenantProvider>
        </KeyboardShortcutProvider>,
    );
    const gear = container.querySelector('[data-testid="nav-settings-icon"]');
    const target = gear === null ? null : gear.getAttribute('href');
    unmount();
    return target;
}

const SETTINGS = '/t/acme/settings';
const API_KEYS = '/t/acme/settings/api-keys';

/** Where the gear leads when Settings itself is not open: API keys for a holder of `api_keys.create`, else nowhere. */
function withoutSettings(perms: PermissionSet): string | null {
    return perms.api_keys.create || perms.api_keys.manage ? API_KEYS : null;
}

/** `base`'s own keys, with `admin.view` granted, as a custom role stores them. */
function withAdminView(base: Role): PermissionSet {
    const set = getPermissionsForRole(base);
    return { ...set, admin: { ...set.admin, view: true } };
}

describe('the sidebar Settings link', () => {
    test.each(['OWNER', 'ADMIN'] as Role[])('shows for a built-in %s', (role) => {
        expect(gearTarget(tenant(role, getPermissionsForRole(role), role))).toBe(SETTINGS);
    });

    test('leads a built-in MEMBER to Settings → API keys only (decision 651)', () => {
        expect(gearTarget(tenant('MEMBER', getPermissionsForRole('MEMBER'), 'MEMBER'))).toBe(API_KEYS);
    });

    test.each(['VIEWER', 'GUEST'] as Role[])('does not show for a built-in %s', (role) => {
        expect(gearTarget(tenant(role, getPermissionsForRole(role), role))).toBeNull();
    });

    test.each(['MEMBER', 'VIEWER'] as Role[])(
        'does not open Settings for a %s membership whose custom role grants admin.view',
        (membershipRole) => {
            for (const base of ['ADMIN', 'MEMBER', 'VIEWER'] as Role[]) {
                const perms = withAdminView(base);
                expect({ base, target: gearTarget(tenant(base, perms, membershipRole)) }).toEqual({
                    base,
                    target: withoutSettings(perms),
                });
            }
        },
    );

    test('shows for an ADMIN membership whose custom role on a Viewer base grants admin.view', () => {
        expect(gearTarget(tenant('VIEWER', withAdminView('VIEWER'), 'ADMIN'))).toBe(SETTINGS);
    });

    test('does not open Settings for an ADMIN membership whose custom role switches admin.view off', () => {
        const set = getPermissionsForRole('ADMIN');
        expect(gearTarget(tenant('ADMIN', { ...set, admin: { ...set.admin, view: false } }, 'ADMIN'))).toBe(API_KEYS);
        const noKeys = { ...set, admin: { ...set.admin, view: false }, api_keys: { create: false, manage: false } };
        expect(gearTarget(tenant('ADMIN', noKeys, 'ADMIN'))).toBeNull();
    });

    test('does not open Settings when the membership role is unknown', () => {
        expect(gearTarget(tenant('OWNER', getPermissionsForRole('OWNER'), undefined))).toBe(API_KEYS);
    });
});
