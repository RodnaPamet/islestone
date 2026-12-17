/** @jest-environment jsdom */

/**
 * Checklists in the browser (sub-phase 4.5a; decisions 467, 468 and 479):
 * the list with each checklist's scope and version; "Checklist" only where
 * the server offers it; the editor's sections and checks, moved with "Move
 * up" and "Move down" and announced; a save naming the version it was based
 * on, keys kept, and saying which version it wrote; a viewer the server does
 * not let change the checklist sees it read-only. Queries by role and label;
 * jest-axe on both pages.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

const mockReplace = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: mockReplace, prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/checklists',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { ChecklistEditor } from '@/components/checklists/ChecklistEditor';
import { ChecklistsView } from '@/components/checklists/ChecklistsView';
import type { ChecklistData, ChecklistSummary } from '@/lib/checklists/types';

import { deferred, installFetch, MEMBERS, renderWorkspace } from '../helpers/work-items-harness';

const SUMMARY: ChecklistSummary = {
    id: 'cl-1',
    projectId: null,
    name: 'Opening',
    currentVersionNumber: 3,
    recipientListId: null,
    archived: false,
    createdByUserId: 'u-ada',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
};
const PROJECT_ONE: ChecklistSummary = { ...SUMMARY, id: 'cl-2', projectId: 'proj-1', name: 'Handover', currentVersionNumber: 1 };

const CHECKLIST: ChecklistData = {
    ...SUMMARY,
    current: {
        number: 3,
        name: 'Opening',
        description: null,
        contentHash: 'a'.repeat(64),
        createdByUserId: 'u-ada',
        createdAt: '2026-12-01T10:00:00.000Z',
        sections: [
            {
                sectionKey: 's1',
                title: 'Outside',
                signOffRequired: false,
                defaultSignerUserId: null,
                checks: [
                    { checkKey: 'k1', title: 'Gate locked', guidance: null, evidenceRequired: false, failNeedsWorkItem: false, notApplicableAllowed: true, workItemTypeId: null },
                    { checkKey: 'k2', title: 'Lights on', guidance: 'All four', evidenceRequired: true, failNeedsWorkItem: false, notApplicableAllowed: true, workItemTypeId: null },
                ],
            },
        ],
    },
};

const routes = () => ({
    'GET /checklists': { body: [SUMMARY, PROJECT_ONE] },
    'GET /checklists/cl-1': { body: CHECKLIST },
    'GET /checklists/cl-1/versions': {
        body: [{ number: 3, name: 'Opening', contentHash: 'a'.repeat(64), sectionCount: 1, checkCount: 2, createdByUserId: 'u-ada', createdAt: '2026-12-01T10:00:00.000Z' }],
    },
    'GET /recipient-lists': { body: [] },
    'GET /users/assignable': { body: MEMBERS },
});

describe('the Checklists page', () => {
    it("lists each checklist with its scope and version, and offers a new one when the server does, with no axe violations", async () => {
        installFetch(routes());
        const { container } = renderWorkspace(
            <ChecklistsView scope={{ kind: 'all' }} tabsBase="/checklists" title="Checklists" description="d" projects={[{ id: 'proj-1', name: 'Depot', keyPrefix: 'DEP' }]} newHref="/checklists/new" />,
        );
        const table = await screen.findByTestId('checklists-table');
        expect(await within(table).findByRole('link', { name: 'Opening' })).toHaveAttribute('href', '/t/acme/checklists/cl-1');
        expect(within(table).getByText('Depot')).toBeInTheDocument();
        expect(within(table).getByText('Version 3')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Checklist' })).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('offers no new checklist when the server does not', async () => {
        installFetch(routes());
        renderWorkspace(<ChecklistsView scope={{ kind: 'all' }} tabsBase="/checklists" title="Checklists" description="d" />);
        await screen.findByTestId('checklists-table');
        expect(screen.queryByRole('button', { name: 'Checklist' })).toBeNull();
    });
});

describe('the checklist editor', () => {
    it('moves a check, announces it, and saves the next version with the keys kept and If-Match', async () => {
        const saved: ChecklistData = { ...CHECKLIST, currentVersionNumber: 4, current: { ...CHECKLIST.current, number: 4 } };
        const { calls } = installFetch({ ...routes(), 'PUT /checklists/cl-1': { body: { checklist: saved, versionSaved: true } } });
        const { container } = renderWorkspace(<ChecklistEditor initial={CHECKLIST} project={null} canManage types={[]} />);
        expect(await screen.findByRole('textbox', { name: 'Check 1' })).toHaveValue('Gate locked');
        fireEvent.click(screen.getByRole('button', { name: 'Move check 1 down' }));
        expect(screen.getByRole('status')).toHaveTextContent('Check "Gate locked" moved to position 2 of 2.');
        expect(screen.getByRole('textbox', { name: 'Check 1' })).toHaveValue('Lights on');
        fireEvent.click(screen.getByRole('button', { name: 'Save as a new version' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toBeDefined());
        const put = calls.find((c) => c.method === 'PUT')!;
        expect(put.ifMatch).toContain('3');
        const body = put.body as { sections: Array<{ sectionKey: string; checks: Array<{ checkKey: string }> }> };
        expect(body.sections[0]!.sectionKey).toBe('s1');
        expect(body.sections[0]!.checks.map((c) => c.checkKey)).toEqual(['k2', 'k1']);
        expect(await screen.findByText('Saved as version 4. Checklist records already started stay on version 3 until someone moves them.')).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('adds a section with one check, sent without keys', async () => {
        const { calls } = installFetch({ ...routes(), 'PUT /checklists/cl-1': { body: { checklist: CHECKLIST, versionSaved: false } } });
        renderWorkspace(<ChecklistEditor initial={CHECKLIST} project={null} canManage types={[]} />);
        await screen.findByRole('textbox', { name: 'Section 1' });
        fireEvent.click(screen.getByRole('button', { name: 'Section' }));
        fireEvent.change(screen.getByRole('textbox', { name: 'Section 2' }), { target: { value: 'Inside' } });
        const checkInputs = screen.getAllByRole('textbox', { name: 'Check 1' });
        fireEvent.change(checkInputs[1]!, { target: { value: 'Alarm set' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save as a new version' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toBeDefined());
        const body = calls.find((c) => c.method === 'PUT')!.body as { sections: Array<{ sectionKey?: string; title: string; checks: Array<{ checkKey?: string; title: string }> }> };
        expect(body.sections[1]).toMatchObject({ title: 'Inside', checks: [{ title: 'Alarm set' }] });
        expect(body.sections[1]!.sectionKey).toBeUndefined();
        expect(body.sections[1]!.checks[0]!.checkKey).toBeUndefined();
        expect(await screen.findByText('Nothing in the checklist changed: version 3 stays current.')).toBeInTheDocument();
    });

    it("shows the checklist archived from the archive's answer, before the re-read comes back (issue #220)", async () => {
        // The first read answers at once; every later read of the checklist is held,
        // so only the archive's own answer can show it archived.
        let reads = 0;
        const held = deferred<{ body: ChecklistData }>();
        const { calls } = installFetch({
            ...routes(),
            'GET /checklists/cl-1': () => (++reads === 1 ? { body: CHECKLIST } : held.promise),
            'POST /checklists/cl-1/archive': { body: { ...SUMMARY, archived: true } },
        });
        renderWorkspace(<ChecklistEditor initial={CHECKLIST} project={null} canManage types={[]} />);
        await screen.findByRole('textbox', { name: 'Check 1' });
        await waitFor(() => expect(reads).toBe(1));
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Archive checklist' }));
        expect(await screen.findByText('This checklist is archived: restore it to change it.')).toBeInTheDocument();
        expect(calls.filter((c) => c.method === 'POST' && c.path === '/checklists/cl-1/archive')).toHaveLength(1);
        expect(reads).toBeGreaterThan(1);
        held.resolve({ body: { ...CHECKLIST, archived: true } });
    });

    it('is read-only for a viewer the server does not let change it', async () => {
        installFetch(routes());
        renderWorkspace(<ChecklistEditor initial={CHECKLIST} project={null} canManage={false} types={[]} />);
        expect(await screen.findByRole('textbox', { name: 'Check 1' })).toBeDisabled();
        expect(screen.getByText('You can read this checklist but not change it.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Save as a new version' })).toBeNull();
        expect(screen.queryByRole('button', { name: /^Move check/ })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();
        expect(await screen.findByText('Version 3: Opening')).toBeInTheDocument();
    });
});
