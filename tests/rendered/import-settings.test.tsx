/** @jest-environment jsdom */

/**
 * Settings → Import (sub-phase 5.5a; docs/imports.md, "Settings → Import";
 * owner decisions 731 to 733 and 738): the imports list and its CSV button
 * only for a caller the server lets start one; an import's page offering
 * exactly the acts its `viewer` names, each sent on the import's version;
 * "What the import will do" from the dry run; "Undo import" behind a typed
 * confirmation of the project's key. Queries by role and label; jest-axe.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/settings/import',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { ImportSettings } from '@/components/settings/import/ImportSettings';
import { ImportView } from '@/components/settings/import/ImportView';
import type { WorkImportDto, WorkImportListItem, WorkImportViewer } from '@/lib/import/types';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const NONE: WorkImportViewer = { setMapping: false, setPeople: false, dryRun: false, import: false, stop: false, resume: false, cancel: false, undo: false, importAgain: false };

const MAPPING = {
    version: 1 as const,
    target: { kind: 'new' as const, teamId: 'team1', name: 'Pumps', keyPrefix: 'PMP' },
    columns: [{ target: 'title' as const }, { target: 'status' as const }],
    statuses: {},
    types: {},
    defaultTypeId: 'type1',
    priorities: {},
    defaults: {},
};

function dto(over: Partial<WorkImportDto> = {}): WorkImportDto {
    return {
        id: 'imp1',
        sourceKind: 'CSV',
        status: 'CHECKED',
        version: 4,
        createdAt: '2026-12-17T09:00:00.000Z',
        checkedAt: '2026-12-17T09:01:00.000Z',
        importStartedAt: null,
        completedAt: null,
        undoneAt: null,
        undoUntil: null,
        failureCode: null,
        file: { fileName: 'pumps.csv', encoding: 'windows-1251', encodingCertain: false, delimiter: ';', headers: ['Summary', 'Status'], rowCount: 3, bytes: 120 },
        sample: [['Fix the pump', 'Done']],
        columnValues: { '1': ['Done'] },
        suggested: [{ target: 'title' }, { target: 'status' }],
        mapping: MAPPING,
        dryRun: {
            counts: { WORK_ITEM: { CREATED: 2, REFUSED: 1 } },
            refused: { TITLE_MISSING: 1 },
            notes: {},
            keys: { kept: 0, renumbered: 0 },
            rows: 3,
            blocking: 0,
            values: { statuses: ['done'], types: [], priorities: [] },
        },
        outcome: null,
        progress: null,
        startedBy: { id: 'u-ada', name: 'Ada' },
        actingUser: { id: 'u-ada', name: 'Ada' },
        previousImportId: null,
        project: null,
        undoConfirmation: null,
        viewer: { ...NONE, setMapping: true, dryRun: true, import: true, cancel: true },
        ...over,
    };
}

const CONFIG_READS = {
    'GET /teams': { body: [{ id: 'team1', name: 'Field', key: 'FLD' }] },
    'GET /projects': { body: [] },
    'GET /work-item-types': { body: [{ id: 'type1', name: 'Task', archivedAt: null }] },
    'GET /users/assignable': { body: { members: [] } },
};

describe('Settings → Import', () => {
    const item: WorkImportListItem = {
        id: 'imp1',
        sourceKind: 'CSV',
        status: 'COMPLETED',
        fileName: 'pumps.csv',
        createdAt: '2026-12-17T09:00:00.000Z',
        completedAt: '2026-12-17T09:05:00.000Z',
        startedBy: { id: 'u-ada', name: 'Ada' },
        created: 2,
        refused: 1,
    };

    it('lists the imports and offers the CSV import to a caller who may start one, with no axe violations', async () => {
        installFetch({ 'GET /imports': { body: { imports: [item] } } });
        const { container } = renderWorkspace(<ImportSettings title="Import" mayStart />);
        expect(await screen.findByText('pumps.csv', { exact: false })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'CSV import' })).toBeInTheDocument();
        expect(screen.getByLabelText('Choose a CSV file to import')).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('offers no import to a caller the server says may not start one', async () => {
        installFetch({ 'GET /imports': { body: { imports: [] } } });
        renderWorkspace(<ImportSettings title="Import" mayStart={false} />);
        expect(await screen.findByText('No imports yet.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'CSV import' })).not.toBeInTheDocument();
    });

    it("shows what the import will do and sends Import on the import's version", async () => {
        const { calls } = installFetch({
            ...CONFIG_READS,
            'GET /imports/imp1': { body: dto() },
            'POST /imports/imp1/import': { body: dto({ status: 'IMPORTING', version: 5, viewer: { ...NONE, stop: true }, progress: { done: 0, total: 3 } }) },
        });
        const { container } = renderWorkspace(<ImportView importId="imp1" />);
        const check = await screen.findByRole('region', { name: 'What the import will do' });
        expect(within(check).getByText(/3 rows read/)).toBeInTheDocument();
        expect(screen.getByText(/guessed/)).toBeInTheDocument();
        expect(within(check).queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
        fireEvent.click(within(check).getByRole('button', { name: 'Import' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeDefined());
        const post = calls.find((c) => c.method === 'POST')!;
        expect(post.path).toBe('/imports/imp1/import');
        expect(post.ifMatch).toBe('"4"');
        expect(await axe(container)).toHaveNoViolations();
    });

    it('offers nothing the viewer does not name', async () => {
        installFetch({ ...CONFIG_READS, 'GET /imports/imp1': { body: dto({ viewer: NONE }) } });
        renderWorkspace(<ImportView importId="imp1" />);
        const check = await screen.findByRole('region', { name: 'What the import will do' });
        expect(within(check).queryAllByRole('button')).toHaveLength(0);
        expect(screen.queryByRole('button', { name: 'Save mapping' })).not.toBeInTheDocument();
    });

    it("undoes an import only after the project's key is typed, sending it on the version", async () => {
        const completed = dto({
            status: 'COMPLETED',
            version: 9,
            completedAt: '2026-12-17T09:05:00.000Z',
            undoUntil: '2027-01-16',
            outcome: { counts: { WORK_ITEM: { CREATED: 2, REFUSED: 1 } }, refused: { TITLE_MISSING: 1 }, peopleGone: 0 },
            project: { id: 'p1', keyPrefix: 'PMP', name: 'Pumps' },
            undoConfirmation: 'PMP',
            viewer: { ...NONE, undo: true, importAgain: true },
        });
        const { calls } = installFetch({
            ...CONFIG_READS,
            'GET /imports/imp1': { body: completed },
            'POST /imports/imp1/undo': { body: { ...completed, status: 'UNDOING', version: 10, viewer: NONE } },
        });
        renderWorkspace(<ImportView importId="imp1" />);
        const outcome = await screen.findByRole('region', { name: 'What the import did' });
        expect(within(outcome).getByRole('button', { name: 'Download refused rows' })).toBeInTheDocument();
        fireEvent.click(within(outcome).getByRole('button', { name: 'Undo import' }));
        const dialog = await screen.findByRole('dialog');
        const confirm = within(dialog).getByRole('button', { name: 'Undo import' });
        expect(confirm).toBeDisabled();
        fireEvent.change(within(dialog).getByLabelText(/Type PMP/), { target: { value: 'PMP' } });
        fireEvent.click(confirm);
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeDefined());
        const post = calls.find((c) => c.method === 'POST')!;
        expect(post).toMatchObject({ path: '/imports/imp1/undo', ifMatch: '"9"', body: { confirmation: 'PMP' } });
    });
});

describe("an item's imported changes (decision 730)", () => {
    it('loads on demand under the Activity: the source key, then a page of changes and "Show more changes"', async () => {
        const change = (id: string, field: string) => ({ id, occurredAt: '2026-11-02T10:00:00.000Z', who: 'Ana', field, from: 'Open', to: 'Done', sourceKind: 'CSV' as const });
        const { calls } = installFetch({
            'GET /work-items/wi1/imported-changes': { body: { changes: [change('c1', 'Status')], next: 'c1', source: { sourceKind: 'CSV', sourceKey: 'PMP-7' } } },
        });
        const { LazyImportedChanges } = await import('@/components/work-items/detail/lazy-page-panels');
        const { container } = renderWorkspace(<LazyImportedChanges workItemId="wi1" />);
        const region = await screen.findByRole('region', { name: 'From the import' });
        expect(within(region).getByText('Imported from CSV as PMP-7')).toBeInTheDocument();
        expect(await within(region).findByText(/In CSV: Status from Open to Done/)).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
        fireEvent.click(within(region).getByRole('button', { name: 'Show more changes' }));
        await waitFor(() => expect(calls.some((c) => c.path === '/work-items/wi1/imported-changes' && c.search.get('after') === 'c1')).toBe(true));
    });

    it('shows nothing for an item no import made', async () => {
        const { calls } = installFetch({ 'GET /work-items/wi2/imported-changes': { body: { changes: [], next: null, source: null } } });
        const { LazyImportedChanges } = await import('@/components/work-items/detail/lazy-page-panels');
        const { container } = renderWorkspace(<LazyImportedChanges workItemId="wi2" />);
        await waitFor(() => expect(calls.some((c) => c.path === '/work-items/wi2/imported-changes')).toBe(true));
        await new Promise((r) => setTimeout(r, 50));
        expect(screen.queryByRole('region', { name: 'From the import' })).not.toBeInTheDocument();
        expect(container.textContent).toBe('');
    });
});
