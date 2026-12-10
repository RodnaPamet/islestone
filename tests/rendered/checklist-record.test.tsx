/** @jest-environment jsdom */

/**
 * A record's check card in the browser (sub-phase 4.5b; decisions 470,
 * 472 and 476): the three results as large radio buttons, saved as they are
 * chosen; a Fail that needs a work item opens the dialog instead of saving;
 * what a result still owes is listed; another person's result met by this
 * person's choice is shown with both, never overwritten; a read-only card
 * (a signed section, a finished record) offers no change. Queries by
 * role and label; jest-axe on each state.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/checklists/records/w-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { CheckCard, type CheckCardProps } from '@/components/checklists/record/CheckCard';
import type { ChecklistRecordCheckData, ChecklistRecordResultData } from '@/lib/checklists/record-types';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const CHECK: ChecklistRecordCheckData = {
    id: 'chk-1',
    checkKey: 'k1',
    title: 'Keys returned',
    guidance: 'Count them against the log.',
    evidenceRequired: false,
    failNeedsWorkItem: false,
    notApplicableAllowed: true,
    workItemTypeId: null,
    result: null,
};
const RESULT: ChecklistRecordResultData = {
    id: 'res-1',
    value: 'PASSED',
    remark: null,
    workItem: null,
    workItemOpenedHere: false,
    recordedByUserId: 'u-ada',
    recordedAt: '2027-01-13T10:00:00.000Z',
    version: 1,
    evidence: { available: 0, checking: 0, held: 0 },
    gaps: [],
};

function renderCard(over: Partial<CheckCardProps> = {}) {
    const props: CheckCardProps = {
        recordId: 'w-1',
        check: CHECK,
        readOnly: false,
        saving: false,
        retrying: false,
        conflict: null,
        nameOf: (id) => (id === 'u-ada' ? 'Ada' : 'Former member'),
        onSave: jest.fn(),
        onFailureItem: jest.fn(),
        onKeepTheirs: jest.fn(),
        ...over,
    };
    const view = renderWorkspace(
        <ul>
            <CheckCard {...props} />
        </ul>,
    );
    return { ...view, props };
}

describe('a checklist record\'s check card', () => {
    beforeEach(() => {
        installFetch({ 'GET /checklist-records/w-1/results/chk-1/attachments': { body: { checkResultId: null, attachments: [], viewer: { attach: false } } } });
    });

    it('offers the three results and saves the one chosen, with no remark on a first answer', async () => {
        const { props, container } = renderCard();
        const group = screen.getByRole('radiogroup', { name: 'Result of Keys returned' });
        expect(within(group).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Passed', 'Failed', 'Not applicable']);
        fireEvent.click(within(group).getByRole('radio', { name: 'Passed' }));
        expect(props.onSave).toHaveBeenCalledWith({ value: 'PASSED' });
        expect(await axe(container)).toHaveNoViolations();
    });

    it('leaves out Not applicable where the check forbids it', () => {
        renderCard({ check: { ...CHECK, notApplicableAllowed: false } });
        expect(screen.queryByRole('radio', { name: 'Not applicable' })).toBeNull();
    });

    it('opens the failure item\'s dialog for a Fail that needs a work item, and saves nothing yet', () => {
        const { props } = renderCard({ check: { ...CHECK, failNeedsWorkItem: true } });
        expect(screen.getByText('A Fail opens a work item')).toBeTruthy();
        fireEvent.click(screen.getByRole('radio', { name: 'Failed' }));
        expect(props.onFailureItem).toHaveBeenCalledWith(null);
        expect(props.onSave).not.toHaveBeenCalled();
    });

    it('shows who recorded a result and what it still owes', async () => {
        const { container } = renderCard({ check: { ...CHECK, evidenceRequired: true, result: { ...RESULT, gaps: ['EVIDENCE_REQUIRED'] } } });
        expect(screen.getByRole('radio', { name: 'Passed' }).getAttribute('aria-checked')).toBe('true');
        expect(within(screen.getByRole('list', { name: 'What Keys returned still needs' })).getByText('Evidence is needed.')).toBeTruthy();
        expect(screen.getByText(/^Ada, /)).toBeTruthy();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('shows a conflict with both values and lets the person keep theirs or use their own', () => {
        const { props } = renderCard({ check: { ...CHECK, result: RESULT }, conflict: { mine: { value: 'FAILED' } } });
        const alert = screen.getByRole('alert');
        expect(alert.textContent).toContain('Ada recorded Passed while you chose Failed.');
        fireEvent.click(within(alert).getByRole('button', { name: 'Keep theirs' }));
        expect(props.onKeepTheirs).toHaveBeenCalled();
        fireEvent.click(within(alert).getByRole('button', { name: 'Use mine' }));
        expect(props.onSave).toHaveBeenCalledWith({ value: 'FAILED' });
    });

    it('offers no change when read-only, and shows the remark as text', async () => {
        const { props, container } = renderCard({ readOnly: true, check: { ...CHECK, result: { ...RESULT, remark: 'All eight on the hook.' } } });
        for (const radio of screen.getAllByRole('radio')) expect((radio as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(screen.getByRole('radio', { name: 'Failed' }));
        expect(props.onSave).not.toHaveBeenCalled();
        expect(screen.getByText('All eight on the hook.')).toBeTruthy();
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('says when a result is saving or waiting to be sent again', () => {
        const { rerender, props } = renderCard({ saving: true });
        expect(screen.getByRole('status').textContent).toBe('Saving…');
        rerender(
            <ul>
                <CheckCard {...props} saving={false} retrying />
            </ul>,
        );
        expect(screen.getByRole('status').textContent).toBe('Not saved yet. Trying again…');
    });

    it("held evidence offers \"Allow this file\" and \"Check again\" as the server says (decision 551), and reads the evidence again after", async () => {
        const held = {
            id: 'ev-1',
            fileName: 'supplier-form.zip',
            byteCount: 4096,
            contentType: null,
            state: 'held',
            held: 'quarantined',
            preview: null,
            thumbnail: false,
            imageWidth: null,
            imageHeight: null,
            createdAt: '2027-01-13T10:00:00.000Z',
            createdBy: { id: 'u-ada', name: 'Ada' },
            commentId: null,
            removable: false,
            allowed: false,
            allowable: true,
            recheckable: true,
        };
        const fetched = installFetch({
            'GET /checklist-records/w-1/results/chk-1/attachments': { body: { checkResultId: 'res-1', attachments: [held], viewer: { attach: false } } },
            'POST /files/ev-1/recheck': { body: { queued: true } },
        });
        renderCard({ readOnly: true, check: { ...CHECK, result: { ...RESULT, evidence: { available: 0, checking: 0, held: 1 } } } });
        fireEvent.click(screen.getByRole('button', { name: /evidence/i }));
        expect(await screen.findByRole('button', { name: 'Allow supplier-form.zip' })).toBeInTheDocument();
        const reads = () => fetched.calls.filter((c) => c.method === 'GET' && c.path === '/checklist-records/w-1/results/chk-1/attachments').length;
        const before = reads();
        fireEvent.click(screen.getByRole('button', { name: 'Check supplier-form.zip again' }));
        await waitFor(() => expect(fetched.calls.some((c) => c.method === 'POST' && c.path === '/files/ev-1/recheck')).toBe(true));
        await waitFor(() => expect(reads()).toBeGreaterThan(before));
    });
});
