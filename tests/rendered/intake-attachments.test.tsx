/** @jest-environment jsdom */

/**
 * An intake request's Attachments section (sub-phase 4.4d; docs/porting/maps/4.4.md,
 * "Intake (4.4d; decision 455)" and "Rules no decision names (4.4d, as built)"):
 * the request's files are listed, previewed and downloaded through the
 * request's own routes, a file the email brought is "From the email", nothing
 * is offered to remove, allow or check again, an empty request shows no
 * section, and no axe violations.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/intake',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import RequestAttachments from '@/components/intake/RequestAttachments';
import type { AttachmentData } from '@/lib/files/attachments';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

function file(id: string, over: Partial<AttachmentData> = {}): AttachmentData {
    return {
        id,
        fileName: `${id}.pdf`,
        byteCount: 2048,
        contentType: 'application/pdf',
        state: 'available',
        held: null,
        preview: 'pdf',
        thumbnail: false,
        imageWidth: null,
        imageHeight: null,
        createdAt: '2026-12-01T10:00:00.000Z',
        createdBy: null,
        commentId: null,
        removable: false,
        allowed: false,
        allowable: false,
        recheckable: false,
        ...over,
    };
}

describe("an intake request's files", () => {
    it("lists them through the request's own routes, the email's as \"From the email\", with no axe violations", async () => {
        installFetch({
            'GET /intake/requests/r-1/attachments': {
                body: { attachments: [file('invoice'), file('photo', { fileName: 'photo.png', contentType: 'image/png', preview: 'image', thumbnail: true })] },
            },
        });
        const { container } = renderWorkspace(<RequestAttachments requestId="r-1" />);
        const list = await screen.findByRole('list', { name: 'Files of this request' });
        const rows = within(list).getAllByRole('listitem');
        expect(rows).toHaveLength(2);
        expect(within(rows[0]!).getByRole('link', { name: 'Download invoice.pdf' })).toHaveAttribute('href', '/api/t/acme/intake/requests/r-1/files/invoice?as=download');
        expect(rows[1]!.querySelector('img')).toHaveAttribute('src', '/api/t/acme/intake/requests/r-1/files/photo?as=thumbnail');
        expect(within(rows[0]!).getByText(/From the email/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Remove|Allow|Check .* again/ })).not.toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('a held file is held, with no download and no act', async () => {
        installFetch({
            'GET /intake/requests/r-1/attachments': { body: { attachments: [file('bad', { fileName: 'bad.zip', state: 'held', held: 'quarantined', preview: null })] } },
        });
        renderWorkspace(<RequestAttachments requestId="r-1" />);
        await screen.findByText('bad.zip');
        expect(screen.queryByRole('link', { name: 'Download bad.zip' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Allow bad.zip' })).not.toBeInTheDocument();
    });

    it('shows no section for a request with no files', async () => {
        const fetched = installFetch({ 'GET /intake/requests/r-1/attachments': { body: { attachments: [] } } });
        renderWorkspace(<RequestAttachments requestId="r-1" />);
        await waitFor(() => expect(fetched.calls.some((c) => c.path === '/intake/requests/r-1/attachments')).toBe(true));
        await waitFor(() => expect(screen.queryByText('Loading the files…')).not.toBeInTheDocument());
        expect(screen.queryByRole('heading', { name: 'Attachments' })).not.toBeInTheDocument();
    });
});
