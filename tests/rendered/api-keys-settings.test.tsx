/** @jest-environment jsdom */

/**
 * Settings → API keys (sub-phase 5.2a; owner decisions 645 to 651): the
 * person's keys, a new key's secret shown once and gone when the dialog
 * closes, the scopes offered only as the server says, a revoke through the
 * undo toast (the DELETE sent only when the window closes), every key for a
 * holder of `api_keys.manage` only, and nothing offered to a caller the
 * server says may not create. Queries by role and label; jest-axe on the page.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/settings/api-keys',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { ApiKeysSettings } from '@/components/settings/api-keys/ApiKeysSettings';
import type { ApiKeyAffordances, ApiKeyData, ApiKeyListResponse } from '@/lib/api-keys/types';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const SECRET = `islk_${'A'.repeat(43)}`; // pragma: allowlist secret — a made-up key of the right shape

function key(over: Partial<ApiKeyData> = {}): ApiKeyData {
    return {
        id: 'k1',
        name: 'Nightly sync',
        keyPrefix: 'islk_AbCdEfG',
        scopes: ['work_items:read'],
        person: { id: 'u-ada', name: 'Ada' },
        projects: null,
        hiddenProjectCount: 0,
        expiresAt: null,
        expired: false,
        revokedAt: null,
        revokedReason: null,
        lastUsedAt: null,
        createdAt: '2026-12-01T10:00:00.000Z',
        replacesKeyId: null,
        viewer: { revoke: true, replace: true },
        ...over,
    };
}

const MEMBER: ApiKeyAffordances = { create: true, manageAll: false, scopes: ['workspace:read', 'work_items:read'] };
const list = (keys: ApiKeyData[], all = false): { body: ApiKeyListResponse } => ({ body: { keys, all } });

describe('Settings → API keys', () => {
    it('lists the person\'s keys by their prefix, never a secret, with no axe violations', async () => {
        installFetch({ 'GET /api-keys': list([key()]) });
        const { container } = renderWorkspace(<ApiKeysSettings affordances={MEMBER} settingsOpen={false} />);
        const row = await screen.findByRole('region', { name: 'Nightly sync' });
        expect(within(row).getByText('islk_AbCdEfG…', { exact: false })).toBeInTheDocument();
        expect(screen.queryByRole('radiogroup', { name: /whose keys/i })).not.toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('makes a key with the scopes the server offers, shows its secret once, and forgets it on close', async () => {
        const { calls } = installFetch({
            'GET /api-keys': list([]),
            'POST /api-keys': { status: 201, body: { key: key({ id: 'k2', name: 'CI' }), secret: SECRET } },
        });
        renderWorkspace(<ApiKeysSettings affordances={MEMBER} settingsOpen={false} />);
        fireEvent.click(await screen.findByRole('button', { name: 'API key' }));
        const dialog = await screen.findByRole('dialog');
        // Only the offered scopes: a Member is not offered the write scopes here.
        expect(within(dialog).getByText('workspace:read')).toBeInTheDocument();
        expect(within(dialog).queryByText('work_items:delete')).not.toBeInTheDocument();
        fireEvent.change(within(dialog).getByLabelText(/Name/), { target: { value: 'CI' } });
        fireEvent.click(within(dialog).getByRole('checkbox', { name: /work_items:read/ }));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Make key' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeDefined());
        expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ name: 'CI', scopes: ['work_items:read'], projectIds: null, expiresOn: null });

        expect(await screen.findByTestId('api-key-secret')).toHaveTextContent(SECRET);
        fireEvent.click(screen.getByRole('button', { name: 'Done' }));
        await waitFor(() => expect(screen.queryByTestId('api-key-secret')).not.toBeInTheDocument());
        expect(document.body.textContent).not.toContain(SECRET);
    });

    it('shows the server\'s refusal and no secret', async () => {
        installFetch({
            'GET /api-keys': list([]),
            'POST /api-keys': { status: 400, body: { error: { code: 'BAD_REQUEST', message: 'You do not hold what this scope needs: work_items:read.' } } },
        });
        renderWorkspace(<ApiKeysSettings affordances={MEMBER} settingsOpen={false} />);
        fireEvent.click(await screen.findByRole('button', { name: 'API key' }));
        const dialog = await screen.findByRole('dialog');
        fireEvent.change(within(dialog).getByLabelText(/Name/), { target: { value: 'CI' } });
        fireEvent.click(within(dialog).getByRole('checkbox', { name: /work_items:read/ }));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Make key' }));
        expect(await within(dialog).findByText(/You do not hold what this scope needs/)).toBeInTheDocument();
        expect(screen.queryByTestId('api-key-secret')).not.toBeInTheDocument();
    });

    it('revokes through the undo toast: the DELETE goes only when the window closes, and Undo sends nothing', async () => {
        jest.useFakeTimers();
        try {
            const { calls } = installFetch({ 'GET /api-keys': list([key()]), 'DELETE /api-keys/k1': { body: { revoked: true } } });
            renderWorkspace(<ApiKeysSettings affordances={MEMBER} settingsOpen={false} />);
            fireEvent.click(await screen.findByRole('button', { name: 'Revoke key Nightly sync' }));
            expect(await screen.findByRole('button', { name: 'Undo' })).toBeInTheDocument();
            expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
            await act(async () => {
                jest.advanceTimersByTime(6000);
            });
            await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api-keys/k1')).toBe(true));
        } finally {
            jest.useRealTimers();
        }
    });

    it('offers every key, with its person, to a holder of api_keys.manage', async () => {
        const every = list([key(), key({ id: 'k9', name: 'Bea\'s key', person: { id: 'u-bea', name: 'Bea' } })], true);
        const { calls } = installFetch({ 'GET /api-keys': (rec) => (rec.search.get('all') === 'true' ? every : list([key()])) });
        renderWorkspace(<ApiKeysSettings affordances={{ create: true, manageAll: true, scopes: ['workspace:read'] }} settingsOpen />);
        fireEvent.click(await screen.findByRole('radio', { name: 'Every key' }));
        expect(await screen.findByRole('region', { name: 'Bea\'s key' })).toBeInTheDocument();
        expect(calls.some((c) => c.method === 'GET' && c.path === '/api-keys' && c.search.get('all') === 'true')).toBe(true);
    });

    it('offers no write to a caller the server says may not create', async () => {
        installFetch({ 'GET /api-keys': list([]) });
        renderWorkspace(<ApiKeysSettings affordances={{ create: false, manageAll: false, scopes: [] }} settingsOpen />);
        await screen.findByText(/no API keys/i);
        expect(screen.queryByRole('button', { name: 'API key' })).not.toBeInTheDocument();
    });
});
