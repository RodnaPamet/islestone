/**
 * Settings → Import end to end (sub-phase 5.5a; owner decisions 724, 728 and
 * 741), on an isolated workspace: its owner opens Import from the Settings
 * landing page, uploads a CSV, sees what the file holds and the columns the
 * import suggests, maps it into a new project, saves the mapping and asks for
 * the dry run. No worker runs beside the E2E server, so the import stays
 * "Checking the file"; the chunks, counts and undo are the integration
 * suite's (tests/integration/import-csv.test.ts).
 */
import { expect, test } from './fixtures';

const CSV = ['Issue key,Summary,Status,Priority', 'HBR-1,Lay the keel,To Do,High', 'HBR-2,Raise the mast,Done,Low', 'HBR-3,Rig the sails,In Progress,'].join('\r\n');

test.describe('Settings → Import', () => {
    test('upload a CSV, map it into a new project, check the file', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(120_000);
        const slug = isolatedTenant.tenantSlug;
        const team = await page.request.post(`/api/t/${slug}/teams`, { data: { name: 'Harbour team' } });
        expect(team.status()).toBe(201);
        const main = page.getByRole('main');

        await page.goto(`/t/${slug}/settings`);
        await main.getByRole('link', { name: 'Open imports' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/settings/import$`));
        await expect(main.getByText('No imports yet.')).toBeVisible();

        const uploaded = page.waitForResponse((r) => r.url().includes(`/api/t/${slug}/imports/csv`) && r.request().method() === 'POST');
        await main.getByLabel('Choose a CSV file to import').setInputFiles({ name: 'harbour.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV, 'utf8') });
        expect((await uploaded).status()).toBe(201);
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/settings/import/[^/]+$`));
        const importId = page.url().split('/').pop()!;

        // What the file holds, and the columns the import suggests from its header.
        await expect(main.getByText('3 rows, 4 columns', { exact: false })).toBeVisible();
        await expect(main.getByRole('combobox', { name: 'What column Summary becomes' })).toContainText('Title');
        await expect(main.getByRole('combobox', { name: 'What column Issue key becomes' })).toContainText('Source key');

        // Into a new project with the file's own prefix, so its keys are kept.
        await main.locator('#import-target-team').click();
        await page.getByRole('option', { name: 'Harbour team' }).click();
        await main.locator('#import-target-name').fill('Harbour');
        await main.locator('#import-target-prefix').fill('hbr');
        await expect(main.locator('#import-target-prefix')).toHaveValue('HBR');
        await main.locator('#import-default-type').click();
        await page.getByRole('option').first().click();

        const saved = page.waitForResponse((r) => r.url().endsWith(`/imports/${importId}/mapping`) && r.request().method() === 'PUT');
        await main.getByRole('button', { name: 'Save mapping' }).click();
        const savedRes = await saved;
        expect(savedRes.status()).toBe(200);
        // Every act names the version it read.
        expect(savedRes.request().headers()['if-match']).toMatch(/^"\d+"$/);
        await expect(page.getByText('Mapping saved.', { exact: false })).toBeVisible();

        const checked = page.waitForResponse((r) => r.url().endsWith(`/imports/${importId}/dry-run`) && r.request().method() === 'POST');
        await main.getByRole('button', { name: 'Check the file' }).click();
        expect((await checked).status()).toBe(200);
        await expect(main.getByText('Checking the file…')).toBeVisible();

        // The list shows it, and nothing has been written to the workspace.
        await page.goto(`/t/${slug}/settings/import`);
        await expect(main.getByTestId('import-row')).toHaveCount(1);
        await expect(main.getByTestId('import-row')).toContainText('Checking the file');
        const projects = (await (await page.request.get(`/api/t/${slug}/projects`)).json()) as Array<{ keyPrefix: string }>;
        expect(projects.some((p) => p.keyPrefix === 'HBR')).toBe(false);
    });
});
