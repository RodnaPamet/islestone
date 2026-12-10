/** @jest-environment jsdom */

/**
 * A completed checklist record's PDF on its page (sub-phase 4.5c; decisions
 * 463, 474 and 551): "Preparing the PDF…" while the jobs may still file it,
 * read again every `PDF_POLL_MS`; a sentence once none will be made, and no
 * more reads; the filed PDF as a file row made by Islestone, downloaded from
 * the read route, never removable; a held PDF with "Allow this file" and
 * "Check again" only as the server offers them, each sent to the files'
 * routes and followed by a read of the record. No axe violations.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/checklists/records/w-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { PDF_POLL_MS, RecordPdf } from '@/components/checklists/record/RecordPdf';
import type { AttachmentData } from '@/lib/files/attachments';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const PDF: AttachmentData = {
    id: 'pdf-1',
    fileName: 'Night closing – Friday close.pdf',
    byteCount: 48_000,
    contentType: 'application/pdf',
    state: 'available',
    held: null,
    preview: 'pdf',
    thumbnail: false,
    imageWidth: null,
    imageHeight: null,
    createdAt: '2026-12-10T18:00:00.000Z',
    createdBy: null,
    commentId: null,
    removable: false,
    allowed: false,
    allowable: false,
    recheckable: false,
};

afterEach(() => jest.useRealTimers());

describe("a checklist record's PDF", () => {
    it('says it is being prepared and reads the record again while it is', async () => {
        jest.useFakeTimers();
        const refresh = jest.fn();
        const { container } = renderWorkspace(<RecordPdf record={{ pdf: null, pdfPreparing: true }} refresh={refresh} />);
        expect(screen.getByRole('status')).toHaveTextContent('Preparing the PDF…');
        act(() => {
            jest.advanceTimersByTime(PDF_POLL_MS * 2);
        });
        expect(refresh).toHaveBeenCalledTimes(2);
        jest.useRealTimers();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('says none was made once none will be, and reads nothing more', () => {
        jest.useFakeTimers();
        const refresh = jest.fn();
        renderWorkspace(<RecordPdf record={{ pdf: null, pdfPreparing: false }} refresh={refresh} />);
        expect(screen.getByRole('status')).toHaveTextContent('No PDF was made for this checklist record.');
        act(() => {
            jest.advanceTimersByTime(PDF_POLL_MS * 3);
        });
        expect(refresh).not.toHaveBeenCalled();
    });

    it('shows the filed PDF made by Islestone, with its download, and no removal', async () => {
        jest.useFakeTimers();
        const refresh = jest.fn();
        const { container } = renderWorkspace(<RecordPdf record={{ pdf: PDF, pdfPreparing: false }} refresh={refresh} />);
        const list = screen.getByRole('list', { name: "The checklist record's PDF" });
        expect(within(list).getByText(PDF.fileName)).toBeInTheDocument();
        expect(within(list).getByText(/Islestone/)).toBeInTheDocument();
        expect(within(list).getByRole('link', { name: `Download ${PDF.fileName}` })).toHaveAttribute('href', '/api/t/acme/files/pdf-1?as=download');
        expect(within(list).queryByRole('button', { name: /Remove/ })).toBeNull();
        act(() => {
            jest.advanceTimersByTime(PDF_POLL_MS * 2);
        });
        expect(refresh).not.toHaveBeenCalled();
        jest.useRealTimers();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('reads the record again while the PDF is being checked', () => {
        jest.useFakeTimers();
        const refresh = jest.fn();
        renderWorkspace(<RecordPdf record={{ pdf: { ...PDF, state: 'checking', preview: null }, pdfPreparing: false }} refresh={refresh} />);
        act(() => {
            jest.advanceTimersByTime(PDF_POLL_MS);
        });
        expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('a PDF that could not be checked offers "Check again" and, for an Owner, "Allow this file", then reads the record again', async () => {
        const fetched = installFetch({ 'POST /files/pdf-1/recheck': { body: { queued: true } } });
        const refresh = jest.fn();
        const held = { ...PDF, state: 'held' as const, held: 'unchecked' as const, preview: null, allowable: true, recheckable: true };
        renderWorkspace(<RecordPdf record={{ pdf: held, pdfPreparing: false }} refresh={refresh} />);
        expect(await screen.findByRole('button', { name: `Allow ${PDF.fileName}` })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: `Check ${PDF.fileName} again` }));
        await waitFor(() => expect(fetched.calls.some((c) => c.method === 'POST' && c.path === '/files/pdf-1/recheck')).toBe(true));
        await waitFor(() => expect(refresh).toHaveBeenCalled());
    });

    it('offers neither where the server does not', async () => {
        const held = { ...PDF, state: 'held' as const, held: 'unchecked' as const, preview: null };
        renderWorkspace(<RecordPdf record={{ pdf: held, pdfPreparing: false }} refresh={jest.fn()} />);
        expect(await screen.findByText(PDF.fileName)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Allow|again/ })).toBeNull();
    });
});
