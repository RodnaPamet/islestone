/** @jest-environment jsdom */

/**
 * A page's Attachments section and a held file's two acts (sub-phase 4.4c;
 * docs/porting/maps/4.4.md, "Attachments on items, comments and pages" and
 * "Rules no decision names (4.4c, as built)"; decisions 456, 462 and 520):
 * the page's files are read, downloaded and removed through the page's own
 * routes; "Attach files", "Allow this file" and "Check again" are shown only
 * where the server's answer offers them; an allowance asks for a reason of at
 * least ten characters before anything is sent; and no axe violations.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/pages/p-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import PageAttachmentsPanel from '@/components/pages/PageAttachmentsPanel';
import { __resetPendingUndoToastsForTest } from '@/components/ui/hooks/use-toast-with-undo';
import { AttachmentsPanel } from '@/components/work-items/attachments/AttachmentsPanel';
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
        createdBy: { id: 'u-ada', name: 'Ada Lovelace' },
        commentId: null,
        removable: true,
        allowed: false,
        allowable: false,
        recheckable: false,
        ...over,
    };
}

const HELD = file('bad', { fileName: 'bad.zip', state: 'held', held: 'quarantined', contentType: 'application/zip', preview: null });
const nameOf = () => 'Ada Lovelace';

beforeEach(() => __resetPendingUndoToastsForTest());

describe("a page's Attachments section", () => {
    it("lists the page's files through the page's own routes, with no axe violations", async () => {
        installFetch({
            'GET /pages/p-1/attachments': {
                body: { attachments: [file('plan'), file('photo', { fileName: 'photo.png', contentType: 'image/png', preview: 'image', thumbnail: true })], embedded: [], viewer: { attach: true, attachToComment: true } },
            },
        });
        const { container } = renderWorkspace(<PageAttachmentsPanel pageId="p-1" nameOf={nameOf} />);
        const list = await screen.findByRole('list', { name: 'Attachments' });
        const rows = within(list).getAllByRole('listitem');
        expect(rows).toHaveLength(2);
        expect(within(rows[0]!).getByRole('link', { name: 'Download plan.pdf' })).toHaveAttribute('href', '/api/t/acme/pages/p-1/files/plan?as=download');
        expect(rows[1]!.querySelector('img')).toHaveAttribute('src', '/api/t/acme/pages/p-1/files/photo?as=thumbnail');
        expect(screen.getByRole('button', { name: 'Attach files' })).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('offers no "Attach files" and no "Remove" to a reader', async () => {
        installFetch({
            'GET /pages/p-1/attachments': { body: { attachments: [file('plan', { removable: false })], embedded: [], viewer: { attach: false, attachToComment: false } } },
        });
        renderWorkspace(<PageAttachmentsPanel pageId="p-1" nameOf={nameOf} />);
        await screen.findByText('plan.pdf');
        expect(screen.queryByRole('button', { name: 'Attach files' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument();
    });
});

describe('a held file', () => {
    it('offers neither act unless the server says so, and never a download', async () => {
        installFetch({ 'GET /work-items/wi-1/attachments': { body: { attachments: [HELD], viewer: { attach: true, attachToComment: true } } } });
        renderWorkspace(<AttachmentsPanel workItemId="wi-1" />);
        await screen.findByText('bad.zip');
        expect(screen.queryByRole('button', { name: 'Allow bad.zip' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Check bad.zip again' })).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Download bad.zip' })).not.toBeInTheDocument();
    });

    it('"Allow this file" asks for a reason, then sends it to the item route', async () => {
        const fetched = installFetch({
            'GET /work-items/wi-1/attachments': { body: { attachments: [{ ...HELD, allowable: true, recheckable: true }], viewer: { attach: true, attachToComment: true } } },
            'POST /files/bad/allow': { body: { allowed: true } },
        });
        renderWorkspace(<AttachmentsPanel workItemId="wi-1" />);
        fireEvent.click(await screen.findByRole('button', { name: 'Allow bad.zip' }));
        const dialog = await screen.findByRole('dialog');
        const reason = within(dialog).getByLabelText('Reason');

        // Too short: said in the dialog, nothing sent.
        fireEvent.change(reason, { target: { value: 'fine' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Allow this file' }));
        expect(await within(dialog).findByText('Give a reason of at least 10 characters.')).toBeInTheDocument();
        expect(fetched.calls.some((c) => c.method === 'POST')).toBe(false);

        fireEvent.change(reason, { target: { value: 'A signed installer from our own vendor.' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Allow this file' }));
        await waitFor(() => expect(fetched.calls.find((c) => c.method === 'POST' && c.path === '/files/bad/allow')?.body).toEqual({ reason: 'A signed installer from our own vendor.' }));
    });

    it("\"Check again\" on a page's file goes to the page's route", async () => {
        const fetched = installFetch({
            'GET /pages/p-1/attachments': { body: { attachments: [{ ...HELD, held: 'unchecked', recheckable: true }], embedded: [], viewer: { attach: true, attachToComment: true } } },
            'POST /pages/p-1/files/bad/recheck': { body: { queued: true } },
        });
        renderWorkspace(<PageAttachmentsPanel pageId="p-1" nameOf={nameOf} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Check bad.zip again' }));
        await waitFor(() => expect(fetched.calls.some((c) => c.method === 'POST' && c.path === '/pages/p-1/files/bad/recheck')).toBe(true));
        // An Owner's act is not offered here: the server did not say so.
        expect(screen.queryByRole('button', { name: 'Allow bad.zip' })).not.toBeInTheDocument();
    });

    it('an allowed file is downloaded and never previewed', async () => {
        installFetch({
            'GET /work-items/wi-1/attachments': {
                body: { attachments: [file('ok', { fileName: 'ok.png', contentType: 'image/png', preview: null, allowed: true })], viewer: { attach: true, attachToComment: true } },
            },
        });
        renderWorkspace(<AttachmentsPanel workItemId="wi-1" />);
        expect(await screen.findByRole('link', { name: 'Download ok.png' })).toBeInTheDocument();
        expect(screen.getByText('Allowed by an owner without a clean malware check. Download only.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Preview ok.png' })).not.toBeInTheDocument();
    });
});
