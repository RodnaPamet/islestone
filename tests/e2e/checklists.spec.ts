/**
 * Checklists end to end (sub-phase 4.5a; decisions 467, 468 and 479), on an
 * isolated workspace: from a project's page open its checklists, create one
 * with two checks, reorder them, save it as version 2 and read the editor's
 * words and versions list; see it on the Checklists page beside a workspace
 * checklist; archive it. Walkthroughs are 4.5b's.
 */
import type { APIRequestContext } from '@playwright/test';

import { expect, test } from './fixtures';

async function seed(api: APIRequestContext, slug: string) {
    const base = `/api/t/${slug}`;
    const team = await api.post(`${base}/teams`, { data: { name: 'Site team' } });
    expect(team.status()).toBe(201);
    const teamId = ((await team.json()) as { id: string }).id;
    const project = await api.post(`${base}/projects`, { data: { teamId, name: 'Depot', keyPrefix: 'DEP' } });
    expect(project.status()).toBe(201);
    const workspace = await api.post(`${base}/checklists`, { data: { name: 'Fire drill', sections: [{ title: 'Before', checks: [{ title: 'Exits clear' }] }] } });
    expect(workspace.status()).toBe(201);
}

test.describe('checklists', () => {
    test("create a project's checklist, reorder its checks, save a new version and archive it", async ({ authedPage: page, isolatedTenant }) => {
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
        await expect(page.getByText('Saved as version 2. Walkthroughs already started stay on version 1 until someone moves them.')).toBeVisible();
        await expect(main.getByText('Version 2: Handover')).toBeVisible();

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
});
