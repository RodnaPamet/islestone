/** @jest-environment jsdom */

/**
 * Settings → Electrical design (sub-phase 4.6a; owner decision 411): the
 * switch reads the workspace's setting, is sent on the version read
 * (`If-Match`, none while nothing is saved), says what turning it off keeps,
 * and offers no write to a caller the server says may not manage. Queries by
 * role and label; jest-axe on the page.
 */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/settings/electrical-design',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { ElectricalDesignSettings } from '@/components/settings/ElectricalDesignSettings';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

describe('Settings → Electrical design', () => {
    it('reads off, says what turning it off keeps, with no axe violations', async () => {
        installFetch({ 'GET /electrical-design-settings': { body: { enabled: false, version: 0 } } });
        const { container } = renderWorkspace(<ElectricalDesignSettings title="Electrical design" manage />);
        expect(screen.getByRole('heading', { level: 1, name: 'Electrical design' })).toBeInTheDocument();
        const toggle = await screen.findByRole('switch', { name: 'Offer electrical design' });
        expect(toggle).not.toBeChecked();
        expect(screen.getByText(/Turning it off makes nothing disappear/)).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('turns it on with no version while nothing is saved, and off on the version read', async () => {
        const { calls } = installFetch({
            'GET /electrical-design-settings': { body: { enabled: false, version: 0 } },
            'PUT /electrical-design-settings': { body: { enabled: true, version: 1 } },
        });
        renderWorkspace(<ElectricalDesignSettings title="Electrical design" manage />);
        fireEvent.click(await screen.findByRole('switch', { name: 'Offer electrical design' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toBeDefined());
        const put = calls.find((c) => c.method === 'PUT')!;
        expect(put.body).toEqual({ enabled: true });
        expect(put.ifMatch ?? null).toBeNull();
    });

    it('sends the version it read', async () => {
        const { calls } = installFetch({
            'GET /electrical-design-settings': { body: { enabled: true, version: 4 } },
            'PUT /electrical-design-settings': { body: { enabled: false, version: 5 } },
        });
        renderWorkspace(<ElectricalDesignSettings title="Electrical design" manage />);
        const toggle = await screen.findByRole('switch', { name: 'Offer electrical design' });
        expect(toggle).toBeChecked();
        fireEvent.click(toggle);
        await waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toBeDefined());
        const put = calls.find((c) => c.method === 'PUT')!;
        expect(put.body).toEqual({ enabled: false });
        expect(put.ifMatch).toBe('"4"');
    });

    it('offers no write to a caller who may not manage', async () => {
        const { calls } = installFetch({ 'GET /electrical-design-settings': { body: { enabled: true, version: 2 } } });
        renderWorkspace(<ElectricalDesignSettings title="Electrical design" manage={false} />);
        const toggle = await screen.findByRole('switch', { name: 'Offer electrical design' });
        expect(toggle).toBeDisabled();
        expect(screen.getByText('Only an admin can change this setting.')).toBeInTheDocument();
        fireEvent.click(toggle);
        expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    });
});
