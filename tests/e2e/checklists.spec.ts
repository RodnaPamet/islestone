/**
 * Checklists end to end (sub-phase 4.5a; decisions 467, 468 and 479), on an
 * isolated workspace: from a project's page open its checklists, create one
 * with two checks, reorder them, save it as version 2 and read the editor's
 * words and versions list; see a project's checklist on the Checklists page
 * beside a workspace checklist; archive it.
 *
 * Checklist records (4.5b; decisions 468 to 476), on a phone-sized viewport: start
 * one from a project's Records tab, record a Pass, move it onto a newer
 * version of its checklist; on a record whose other results are already in,
 * open a work item from a Fail, sign the section off as its named signer and
 * complete it; and find a completed record read-only after its checklist
 * changes, on its failure item's page and on the Records tab.
 *
 * Each test does one part of the flow within the default 30 s, starting from
 * what the API sets up (issue #220: under four workers one test carrying the
 * whole flow ran past its budget).
 */
import type { APIRequestContext } from '@playwright/test';

import { expect, test } from './fixtures';

/** A team and the Depot project (DEP), and with `workspaceChecklist` the workspace's Fire drill. */
async function seed(api: APIRequestContext, slug: string, opts: { workspaceChecklist?: boolean } = {}): Promise<{ projectId: string }> {
    const base = `/api/t/${slug}`;
    const team = await api.post(`${base}/teams`, { data: { name: 'Site team' } });
    expect(team.status()).toBe(201);
    const teamId = ((await team.json()) as { id: string }).id;
    const project = await api.post(`${base}/projects`, { data: { teamId, name: 'Depot', keyPrefix: 'DEP' } });
    expect(project.status()).toBe(201);
    const projectId = ((await project.json()) as { id: string }).id;
    if (opts.workspaceChecklist) {
        const workspace = await api.post(`${base}/checklists`, { data: { name: 'Fire drill', sections: [{ title: 'Before', checks: [{ title: 'Exits clear' }] }] } });
        expect(workspace.status()).toBe(201);
    }
    return { projectId };
}

type ChecklistMade = { id: string; current: { sections: Array<{ sectionKey: string; checks: Array<{ checkKey: string; title: string }> }> } };

/** The Handover section: signed off by the workspace's owner. */
function keysSection(ownerUserId: string, checks: Array<Record<string, unknown>>, sectionKey?: string) {
    return { ...(sectionKey ? { sectionKey } : {}), title: 'Keys', signOffRequired: true, defaultSignerUserId: ownerUserId, checks };
}

type RecordMade = { id: string; sections: Array<{ id: string; checks: Array<{ id: string; title: string }> }> };

/** The Handover checklist (Keys returned, Logbook signed with a failure item, Alarm set) and a record of it, started through the API. */
async function startedRecord(api: APIRequestContext, slug: string, projectId: string, ownerUserId: string): Promise<{ checklist: ChecklistMade; record: RecordMade }> {
    const base = `/api/t/${slug}`;
    const made = await api.post(`${base}/projects/${projectId}/checklists`, {
        data: { name: 'Handover', sections: [keysSection(ownerUserId, [{ title: 'Keys returned' }, { title: 'Logbook signed', failNeedsWorkItem: true }, { title: 'Alarm set' }])] },
    });
    expect(made.status()).toBe(201);
    const checklist = ((await made.json()) as { checklist: ChecklistMade }).checklist;
    const start = await api.post(`${base}/checklist-records`, { data: { checklistId: checklist.id, projectId } });
    expect(start.status()).toBe(201);
    return { checklist, record: (await start.json()) as RecordMade };
}

/** A check's first result, through the API. */
async function recordResult(api: APIRequestContext, slug: string, record: RecordMade, title: string, body: Record<string, unknown>) {
    const check = record.sections[0]!.checks.find((c) => c.title === title)!;
    const result = await api.put(`/api/t/${slug}/checklist-records/${record.id}/results/${check.id}`, { data: body });
    expect(result.status()).toBe(200);
}

test.describe('checklists', () => {
    test("create a project's checklist, reorder its checks and save a new version", async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        await seed(page.request, slug);

        await page.goto(`/t/${slug}/projects/DEP`);
        await page.getByRole('main').getByRole('link', { name: 'Checklists' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/projects/DEP/checklists$`));
        const main = page.getByRole('main');
        await main.getByRole('button', { name: 'Checklist' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/projects/DEP/checklists/new$`));

        await main.getByRole('textbox', { name: 'Name' }).fill('Handover');
        await main.getByRole('textbox', { name: 'Section 1' }).fill('Keys');
        await main.getByRole('textbox', { name: 'Check 1' }).fill('Keys returned');
        await main.getByRole('button', { name: 'Check', exact: true }).click();
        await main.getByRole('textbox', { name: 'Check 2' }).fill('Logbook signed');
        const created = page.waitForResponse((r) => r.url().endsWith('/checklists') && r.request().method() === 'POST');
        await main.getByRole('button', { name: 'Create checklist' }).click();
        expect((await created).status()).toBe(201);
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/checklists/[^/]+$`));
        await expect(main.getByText('Version 1: Handover')).toBeVisible();

        // Reorder by keyboard-reachable buttons and save the next version.
        await main.getByRole('button', { name: 'Move check 2 up' }).click();
        await expect(page.getByRole('status').filter({ hasText: 'moved to position 1 of 2' })).toHaveCount(1);
        await expect(main.getByRole('textbox', { name: 'Check 1' })).toHaveValue('Logbook signed');
        const saved = page.waitForResponse((r) => /\/checklists\/[^/]+$/.test(r.url()) && r.request().method() === 'PUT');
        await main.getByRole('button', { name: 'Save as a new version' }).click();
        expect((await saved).status()).toBe(200);
        await expect(page.getByText('Saved as version 2. Checklist records already started stay on version 1 until someone moves them.')).toBeVisible();
        await expect(main.getByText('Version 2: Handover')).toBeVisible();
    });

    test("list a project's checklist beside a workspace checklist and archive it from the editor", async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const { projectId } = await seed(page.request, slug, { workspaceChecklist: true });
        const made = await page.request.post(`/api/t/${slug}/projects/${projectId}/checklists`, {
            data: { name: 'Handover', sections: [{ title: 'Keys', checks: [{ title: 'Keys returned' }, { title: 'Logbook signed' }] }] },
        });
        expect(made.status()).toBe(201);

        // The Checklists page lists both scopes.
        await page.goto(`/t/${slug}/checklists`);
        const table = page.getByRole('main').locator('#checklists-table');
        await expect(table.getByRole('link', { name: 'Handover' })).toBeVisible();
        await expect(table.getByRole('link', { name: 'Fire drill' })).toBeVisible();
        await expect(table.getByText('Depot')).toBeVisible();

        // Archive it from the editor.
        await table.getByRole('link', { name: 'Handover' }).click();
        await page.getByRole('main').getByRole('button', { name: 'Archive' }).click();
        const archived = page.waitForResponse((r) => r.url().endsWith('/archive') && r.request().method() === 'POST');
        await page.getByRole('button', { name: 'Archive checklist' }).click();
        expect((await archived).status()).toBe(200);
        await expect(page.getByRole('main').getByText('This checklist is archived: restore it to change it.')).toBeVisible();
    });

    test('start a checklist record on a phone, record a Pass and move the record onto a new version', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const base = `/api/t/${slug}`;
        const api = page.request;
        const { projectId } = await seed(api, slug);
        const made = await api.post(`${base}/projects/${projectId}/checklists`, {
            data: { name: 'Handover', sections: [keysSection(isolatedTenant.ownerUserId, [{ title: 'Keys returned' }, { title: 'Logbook signed', failNeedsWorkItem: true }])] },
        });
        expect(made.status()).toBe(201);
        const checklist = ((await made.json()) as { checklist: ChecklistMade }).checklist;

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`/t/${slug}/projects/DEP/checklists`);
        await page.getByRole('navigation', { name: 'Checklists and records' }).getByRole('link', { name: 'Records' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/projects/DEP/checklists/records$`));
        await page.getByRole('main').getByRole('button', { name: 'Checklist record', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Start a checklist record' });
        await dialog.locator('#record-checklist').click();
        await page.getByRole('option', { name: 'Handover' }).click();
        const started = page.waitForResponse((r) => r.url().endsWith('/checklist-records') && r.request().method() === 'POST');
        await dialog.getByRole('button', { name: 'Start checklist record' }).click();
        expect((await started).status()).toBe(201);
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/checklists/records/[^/]+$`));
        const main = page.getByRole('main');
        await expect(main.getByText('0 of 2 checks recorded')).toBeVisible();

        // A Pass is saved as it is chosen; nothing scrolls sideways on a phone.
        const saveOf = () => page.waitForResponse((r) => /\/results\/[^/]+$/.test(r.url()) && r.request().method() === 'PUT');
        let saved = saveOf();
        await main.getByRole('radiogroup', { name: 'Result of Keys returned' }).getByRole('radio', { name: 'Passed' }).click();
        expect((await saved).status()).toBe(200);
        await expect(main.getByText('1 of 2 checks recorded')).toBeVisible();
        await expect(page.getByTestId('save-state')).toHaveText('All results saved');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

        // A new version of the checklist (one more check): the record offers the move, and its result is carried.
        const [keys, logbook] = checklist.current.sections[0]!.checks;
        const next = await api.put(`${base}/projects/${projectId}/checklists/${checklist.id}`, {
            headers: { 'If-Match': '"1"' },
            data: {
                name: 'Handover',
                sections: [
                    keysSection(
                        isolatedTenant.ownerUserId,
                        [{ checkKey: keys!.checkKey, title: 'Keys returned' }, { checkKey: logbook!.checkKey, title: 'Logbook signed', failNeedsWorkItem: true }, { title: 'Alarm set' }],
                        checklist.current.sections[0]!.sectionKey,
                    ),
                ],
            },
        });
        expect(next.status()).toBe(200);
        await page.reload();
        await expect(main.getByText('Version 2 of this checklist has been published.')).toBeVisible();
        await main.getByRole('button', { name: 'Move to version 2' }).click();
        const moveDialog = page.getByRole('dialog', { name: 'Move to version 2' });
        await expect(moveDialog.getByText('1 result is carried')).toBeVisible();
        await expect(moveDialog.getByText('1 new check', { exact: true })).toBeVisible();
        const moved = page.waitForResponse((r) => r.url().endsWith('/move') && r.request().method() === 'POST');
        await moveDialog.getByRole('button', { name: 'Move to version 2' }).click();
        expect((await moved).status()).toBe(200);
        await expect(main.getByText('1 of 3 checks recorded')).toBeVisible();

        saved = saveOf();
        await main.getByRole('radiogroup', { name: 'Result of Alarm set' }).getByRole('radio', { name: 'Not applicable' }).click();
        expect((await saved).status()).toBe(200);
        await expect(main.getByText('2 of 3 checks recorded')).toBeVisible();
    });

    test('on a phone, open an item from a Fail, sign the section off and complete the record', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const api = page.request;
        const { projectId } = await seed(api, slug);
        const { record } = await startedRecord(api, slug, projectId, isolatedTenant.ownerUserId);
        // Its Pass and Not applicable are already in, through the API.
        await recordResult(api, slug, record, 'Keys returned', { value: 'PASSED' });
        await recordResult(api, slug, record, 'Alarm set', { value: 'NOT_APPLICABLE' });

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`/t/${slug}/checklists/records/${record.id}`);
        const main = page.getByRole('main');
        await expect(main.getByText('2 of 3 checks recorded')).toBeVisible();

        // A Fail that needs a work item opens the dialog; the result and the item are saved together.
        await main.getByRole('radiogroup', { name: 'Result of Logbook signed' }).getByRole('radio', { name: 'Failed' }).click();
        const failDialog = page.getByRole('dialog', { name: 'Failed check' });
        await expect(failDialog.getByRole('textbox', { name: 'Title' })).toHaveValue('Failed: Logbook signed');
        const saved = page.waitForResponse((r) => /\/results\/[^/]+$/.test(r.url()) && r.request().method() === 'PUT');
        await failDialog.getByRole('button', { name: 'Save result and open item' }).click();
        expect((await saved).status()).toBe(200);
        await expect(main.getByRole('link', { name: /DEP-1/ })).toBeVisible();
        await expect(main.getByText('3 of 3 checks recorded')).toBeVisible();

        // The named signer signs the section off, then the record completes.
        const signed = page.waitForResponse((r) => r.url().endsWith('/sign') && r.request().method() === 'POST');
        await main.getByRole('button', { name: 'Sign off section 1' }).click();
        expect((await signed).status()).toBe(200);
        await expect(main.getByText(/^Signed off by /)).toBeVisible();
        await page.getByTestId('record-footer').getByRole('button', { name: 'Complete' }).click();
        const completed = page.waitForResponse((r) => r.url().endsWith('/complete') && r.request().method() === 'POST');
        await page.getByRole('button', { name: 'Complete checklist record' }).click();
        expect((await completed).status()).toBe(200);
        await expect(main.getByText(/^Completed by /)).toBeVisible();
        await expect(main.getByRole('radiogroup', { name: 'Result of Keys returned' }).getByRole('radio', { name: 'Failed' })).toBeDisabled();
    });

    test('a completed record stays as it was when its checklist changes, and its failure item and the Records tab show it', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const base = `/api/t/${slug}`;
        const api = page.request;
        const { projectId } = await seed(api, slug);
        const { checklist, record } = await startedRecord(api, slug, projectId, isolatedTenant.ownerUserId);
        // Recorded, signed off and completed through the API, with a failure item opened from the Fail.
        const types = (await (await api.get(`${base}/work-item-types`)).json()) as Array<{ id: string }>;
        await recordResult(api, slug, record, 'Keys returned', { value: 'PASSED' });
        await recordResult(api, slug, record, 'Alarm set', { value: 'NOT_APPLICABLE' });
        await recordResult(api, slug, record, 'Logbook signed', { value: 'FAILED', workItem: { create: { typeId: types[0]!.id, title: 'Failed: Logbook signed' } } });
        const sign = await api.post(`${base}/checklist-records/${record.id}/sign-offs/${record.sections[0]!.id}/sign`);
        expect(sign.status()).toBe(200);
        const version = ((await sign.json()) as { version: number }).version;
        const complete = await api.post(`${base}/checklist-records/${record.id}/complete`, { headers: { 'If-Match': `"${version}"` } });
        expect(complete.status()).toBe(200);

        // The checklist changes: the completed record stays as it was, and offers no move.
        const keys = checklist.current.sections[0]!.checks[0]!;
        const changed = await api.put(`${base}/projects/${projectId}/checklists/${checklist.id}`, {
            headers: { 'If-Match': '"1"' },
            data: { name: 'Handover', sections: [keysSection(isolatedTenant.ownerUserId, [{ checkKey: keys.checkKey, title: 'Keys handed back' }], checklist.current.sections[0]!.sectionKey)] },
        });
        expect(changed.status()).toBe(200);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`/t/${slug}/checklists/records/${record.id}`);
        const main = page.getByRole('main');
        await expect(main.getByText(/^Completed by /)).toBeVisible();
        await expect(main.getByText('Keys returned')).toBeVisible();
        await expect(main.getByRole('radiogroup', { name: 'Result of Keys returned' }).getByRole('radio', { name: 'Failed' })).toBeDisabled();
        // Its PDF (4.5c) is made by the worker, which does not run beside the E2E server: the page says it is being prepared.
        await expect(main.getByRole('region', { name: 'PDF' }).getByRole('status')).toHaveText('Preparing the PDF…');
        await expect(main.getByRole('button', { name: /Move to version/ })).toHaveCount(0);

        // The failure item says where it was opened from.
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(`/t/${slug}/work-items/DEP-1`);
        const section2 = page.getByRole('main').getByRole('region', { name: 'Checklist records' });
        await expect(section2.getByText('Opened from')).toBeVisible();
        await expect(section2.getByRole('link', { name: 'Logbook signed in Handover' })).toBeVisible();

        // The Records tab lists it as Completed.
        await page.goto(`/t/${slug}/checklists/records`);
        const table = page.getByRole('main').locator('#records-table');
        await expect(table.getByRole('link', { name: 'Handover' })).toBeVisible();
        await expect(table.getByText('Completed')).toBeVisible();
    });

    test('drag a check above another in the editor, beside the Move buttons', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const made = await page.request.post(`/api/t/${slug}/checklists`, { data: { name: 'Drill', sections: [{ title: 'Before', checks: [{ title: 'Exits clear' }, { title: 'Alarm tested' }] }] } });
        expect(made.status()).toBe(201);
        const id = ((await made.json()) as { checklist: { id: string } }).checklist.id;
        await page.goto(`/t/${slug}/checklists/${id}`);
        const main = page.getByRole('main');
        await expect(main.getByRole('textbox', { name: 'Check 1' })).toHaveValue('Exits clear');
        await main.getByTitle('Drag check 2 to move it').dragTo(main.getByRole('textbox', { name: 'Check 1' }), { targetPosition: { x: 20, y: 2 } });
        await expect(main.getByRole('textbox', { name: 'Check 1' })).toHaveValue('Alarm tested');
        await expect(page.getByRole('status').filter({ hasText: 'moved to position 1 of 2' })).toHaveCount(1);
    });
});
