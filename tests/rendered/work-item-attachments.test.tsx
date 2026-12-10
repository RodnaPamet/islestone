/** @jest-environment jsdom */

/**
 * The detail's Attachments section (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Attachments on items, comments and pages"; decisions 453, 456 and 460):
 * each file's state as the server says it (checking, held, available), a
 * download and a preview only for an available file, "Attach files" and
 * "Remove" only where the server's answer offers them, a removal through the
 * undo toast (nothing sent until its window closes, Undo puts the row back),
 * the read polled while a file is being checked, and no axe violations. The
 * comments panel offers "Attach files" while writing only where the server
 * says so, and lists a comment's files under it.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/work-items/ISL-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

jest.mock('@/components/pages/editor/ItemTextEditor', () => ({
    __esModule: true,
    default: ({ label, onChange }: { label: string; onChange: (doc: unknown) => void }) => (
        <textarea aria-label={label} onChange={(e) => onChange({ type: 'doc', content: [{ type: 'paragraph', content: e.target.value ? [{ type: 'text', text: e.target.value }] : [] }] })} />
    ),
}));

import { __resetPendingUndoToastsForTest } from '@/components/ui/hooks/use-toast-with-undo';
import { AttachmentsPanel } from '@/components/work-items/attachments/AttachmentsPanel';
import { extensionOf } from '@/components/work-items/attachments/AttachmentList';
import { CHECKING_POLL_MS } from '@/components/work-items/data/use-attachments';
import { CommentsPanel } from '@/components/work-items/detail/collab-panels';
import type { AttachmentData } from '@/lib/files/attachments';

import { installFetch, MEMBERS, renderWorkspace, textDoc } from '../helpers/work-items-harness';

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

const FILES = [
    file('plan'),
    file('photo', { fileName: 'photo.png', contentType: 'image/png', preview: 'image', thumbnail: true }),
    file('new', { fileName: 'new.docx', state: 'checking', contentType: null, preview: null }),
    file('bad', { fileName: 'bad.exe', state: 'held', held: 'quarantined', contentType: 'application/x-msdownload', preview: null }),
];

function routes(attachments: AttachmentData[], viewer = { attach: true, attachToComment: true }) {
    return installFetch({
        'GET /work-items/wi-1/attachments': { body: { attachments, viewer } },
        'GET /users/assignable': { body: MEMBERS },
        'GET /work-items/wi-1/comments': {
            body: {
                items: [
                    {
                        id: 'c-1',
                        workItemId: 'wi-1',
                        authorUserId: 'u-bob',
                        body: textDoc('See the drawing.'),
                        editedAt: null,
                        createdAt: '2026-11-02T10:00:00.000Z',
                        attachments: [file('drawing', { commentId: 'c-1', removable: false })],
                    },
                ],
                pageInfo: { hasNextPage: false },
            },
        },
    });
}

beforeEach(() => __resetPendingUndoToastsForTest());
afterEach(() => jest.useRealTimers());

describe('the Attachments section', () => {
    it('shows each file by its state, with no axe violations', async () => {
        routes(FILES.slice(0, 2).concat(FILES.slice(3)));
        const { container } = renderWorkspace(<AttachmentsPanel workItemId="wi-1" />);
        const list = await screen.findByRole('list', { name: 'Attachments' });
        const rows = within(list).getAllByRole('listitem');
        expect(rows).toHaveLength(3);

        const plan = rows[0]!;
        expect(within(plan).getByText('plan.pdf')).toBeInTheDocument();
        expect(within(plan).getByRole('link', { name: 'Download plan.pdf' })).toHaveAttribute('href', '/api/t/acme/files/plan?as=download');
        expect(within(plan).getByRole('button', { name: 'Preview plan.pdf' })).toBeInTheDocument();

        // An image shows its thumbnail from the read route.
        expect(rows[1]!.querySelector('img')).toHaveAttribute('src', '/api/t/acme/files/photo?as=thumbnail');

        // A held file is named, never offered for download or preview.
        const bad = rows[2]!;
        expect(within(bad).getByText(/the malware check found something/)).toBeInTheDocument();
        expect(within(bad).queryByRole('link')).toBeNull();
        expect(within(bad).queryByRole('button', { name: /Preview/ })).toBeNull();

        expect(screen.getByRole('button', { name: 'Attach files' })).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('offers no attach or remove where the server does not', async () => {
        routes([file('plan', { removable: false })], { attach: false, attachToComment: false });
        renderWorkspace(<AttachmentsPanel workItemId="wi-1" />, { role: 'VIEWER', userId: 'u-viewer' });
        const list = await screen.findByRole('list', { name: 'Attachments' });
        expect(within(list).queryByRole('button', { name: /Remove/ })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Attach files' })).toBeNull();
    });

    it('says when nothing is attached, and how to attach', async () => {
        routes([]);
        renderWorkspace(<AttachmentsPanel workItemId="wi-1" />);
        expect(await screen.findByText('No files attached. Choose files or drop them here.')).toBeInTheDocument();
    });

    it('removes a file through the undo toast: nothing is sent, and Undo puts it back', async () => {
        const { calls } = routes([file('plan')]);
        renderWorkspace(<AttachmentsPanel workItemId="wi-1" />);
        const list = await screen.findByRole('list', { name: 'Attachments' });
        fireEvent.click(within(list).getByRole('button', { name: 'Remove plan.pdf' }));
        await waitFor(() => expect(screen.queryByRole('list', { name: 'Attachments' })).toBeNull());
        expect(await screen.findByText('Removed plan.pdf')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
        expect(await screen.findByText('plan.pdf')).toBeInTheDocument();
        expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    });

    it('reads the list again while a file is being checked, and stops once it is not', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
        let answers = 0;
        installFetch({
            'GET /work-items/wi-1/attachments': () => {
                answers += 1;
                return { body: { attachments: [answers === 1 ? FILES[2]! : file('new', { fileName: 'new.docx' })], viewer: { attach: true, attachToComment: true } } };
            },
            'GET /users/assignable': { body: MEMBERS },
        });
        renderWorkspace(<AttachmentsPanel workItemId="wi-1" />);
        await act(async () => {
            await jest.advanceTimersByTimeAsync(10);
        });
        expect(screen.getByText('Checking for malware…')).toBeInTheDocument();
        await act(async () => {
            await jest.advanceTimersByTimeAsync(CHECKING_POLL_MS + 10);
        });
        expect(screen.queryByText('Checking for malware…')).toBeNull();
        expect(screen.getByRole('link', { name: 'Download new.docx' })).toBeInTheDocument();
        const after = answers;
        await act(async () => {
            await jest.advanceTimersByTimeAsync(CHECKING_POLL_MS * 3);
        });
        expect(answers).toBe(after);
    });
});

describe("a comment's files", () => {
    it("lists a comment's files under it, and offers Attach files while writing where the server says so", async () => {
        routes([]);
        renderWorkspace(<CommentsPanel workItemId="wi-1" />);
        const files = await screen.findByRole('list', { name: "Files attached to Bob Builder's comment" });
        expect(within(files).getByText('drawing.pdf')).toBeInTheDocument();
        expect(within(files).queryByRole('button', { name: /Remove/ })).toBeNull();

        expect(screen.queryByRole('button', { name: 'Attach files' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'New comment' }));
        expect(await screen.findByRole('button', { name: 'Attach files' })).toBeInTheDocument();
    });
});

describe('a file without a thumbnail', () => {
    it('shows its extension in capitals, or nothing', () => {
        expect(extensionOf('report.final.docx')).toBe('DOCX');
        expect(extensionOf('archive.tar.gz')).toBe('GZ');
        expect(extensionOf('README')).toBe('');
        expect(extensionOf('.env')).toBe('');
        expect(extensionOf('trailing.')).toBe('');
    });
});
