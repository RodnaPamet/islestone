/** @jest-environment jsdom */

/**
 * Settings → Files (sub-phase 4.4a; owner decision 453): storage used against
 * the total, the two File limits typed in megabytes (empty for the
 * deployment's ceiling), the switch and intake email's attachments, each
 * write sent on the version read (`If-Match`, none while nothing is saved),
 * and no write offered to a caller the server says may not manage. Queries by
 * role and label; jest-axe on the page.
 */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/settings/files',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { FileSettings, parseMegabytes } from '@/components/settings/FileSettings';
import type { FileSettingsData, FileUsageData } from '@/lib/files/types';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const MB = 1_048_576;

const SETTINGS: FileSettingsData = {
    maxFileBytes: null,
    maxWorkspaceBytes: 2048 * MB,
    attachmentsOn: true,
    intakeEmailAttachments: true,
    version: 3,
    ceilings: { maxFileBytes: 100 * MB, maxWorkspaceBytes: 10240 * MB },
    effective: { maxFileBytes: 100 * MB, maxWorkspaceBytes: 2048 * MB },
};

const USAGE: FileUsageData = { byteCount: 512 * MB, reservedByteCount: 0, maxWorkspaceBytes: 2048 * MB, storageConfigured: true, scannerConfigured: true };

describe('parseMegabytes', () => {
    it('reads empty as the ceiling, whole megabytes as bytes, and refuses anything else', () => {
        expect(parseMegabytes('')).toBeNull();
        expect(parseMegabytes('  ')).toBeNull();
        expect(parseMegabytes('25')).toBe(25 * MB);
        for (const bad of ['0', '-1', '1.5', 'ten', '1e3', '9999999999']) expect(parseMegabytes(bad)).toBe('invalid');
    });
});

describe('Settings → Files', () => {
    it('shows storage used and the limits in force, with no axe violations', async () => {
        installFetch({ 'GET /file-settings': { body: SETTINGS }, 'GET /file-usage': { body: USAGE } });
        const { container } = renderWorkspace(<FileSettings title="Files" manage />);
        expect(screen.getByRole('heading', { level: 1, name: 'Files' })).toBeInTheDocument();
        expect(await screen.findByTestId('files-usage')).toHaveTextContent('512.0 MB of 2048.0 MB used.');
        expect(await screen.findByLabelText('Largest file (MB)')).toHaveValue('');
        expect(screen.getByLabelText('Workspace total (MB)')).toHaveValue('2048');
        expect(await axe(container)).toHaveNoViolations();
    });

    it('saves the limits on the version read; an emptied field sends the ceiling (null)', async () => {
        const { calls } = installFetch({ 'GET /file-settings': { body: SETTINGS }, 'GET /file-usage': { body: USAGE }, 'PUT /file-settings': { body: { ...SETTINGS, version: 4 } } });
        renderWorkspace(<FileSettings title="Files" manage />);
        fireEvent.change(await screen.findByLabelText('Largest file (MB)'), { target: { value: '25' } });
        fireEvent.change(screen.getByLabelText('Workspace total (MB)'), { target: { value: '' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toBeDefined());
        const put = calls.find((c) => c.method === 'PUT')!;
        expect(put.body).toEqual({ maxFileBytes: 25 * MB, maxWorkspaceBytes: null, attachmentsOn: true, intakeEmailAttachments: true });
        expect(put.ifMatch).toBe('"3"');
    });

    it('refuses a limit that is not a whole number of megabytes and sends nothing', async () => {
        const { calls } = installFetch({ 'GET /file-settings': { body: SETTINGS }, 'GET /file-usage': { body: USAGE } });
        renderWorkspace(<FileSettings title="Files" manage />);
        fireEvent.change(await screen.findByLabelText('Largest file (MB)'), { target: { value: '1.5' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
        expect(await screen.findByText(/Enter a whole number of megabytes/)).toBeInTheDocument();
        expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    });

    it('turns new attachments off with no If-Match while nothing is saved', async () => {
        const { calls } = installFetch({ 'GET /file-settings': { body: { ...SETTINGS, maxWorkspaceBytes: null, version: 0 } }, 'GET /file-usage': { body: USAGE }, 'PUT /file-settings': { body: { ...SETTINGS, version: 1 } } });
        renderWorkspace(<FileSettings title="Files" manage />);
        fireEvent.click(await screen.findByRole('switch', { name: 'Allow new attachments' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toBeDefined());
        const put = calls.find((c) => c.method === 'PUT')!;
        expect(put.body).toEqual({ maxFileBytes: null, maxWorkspaceBytes: null, attachmentsOn: false, intakeEmailAttachments: true });
        expect(put.ifMatch).toBeNull();
    });

    it('shows the server\'s refusal as it words it', async () => {
        installFetch({
            'GET /file-settings': { body: SETTINGS },
            'GET /file-usage': { body: USAGE },
            'PUT /file-settings': { status: 400, body: { error: { code: 'BAD_REQUEST', message: 'The per-file limit is above what this deployment allows.', details: { reason: 'FILE_LIMIT_ABOVE_CEILING' } } } },
        });
        renderWorkspace(<FileSettings title="Files" manage />);
        fireEvent.change(await screen.findByLabelText('Largest file (MB)'), { target: { value: '500' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
        expect(await screen.findByText('The per-file limit is above what this deployment allows.')).toBeInTheDocument();
    });

    it('offers no write to a caller the server says may not manage, and says why', async () => {
        installFetch({ 'GET /file-settings': { body: SETTINGS }, 'GET /file-usage': { body: { ...USAGE, storageConfigured: false } } });
        renderWorkspace(<FileSettings title="Files" manage={false} />);
        expect(screen.getByText('Only an Owner or Admin changes these settings.')).toBeInTheDocument();
        expect(await screen.findByLabelText('Largest file (MB)')).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'Save limits' })).not.toBeInTheDocument();
        expect(screen.getByRole('switch', { name: 'Allow new attachments' })).toBeDisabled();
        expect(screen.getByText(/no file storage/)).toBeInTheDocument();
    });
});
