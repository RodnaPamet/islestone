/**
 * The Automations page end to end (sub-phase 5.1b), on an isolated workspace:
 * open it from the sidebar, start a rule from a template, create it in the
 * builder, find it in the Rules tab and open its sheet, test it (a dry run
 * that writes nothing), and find the Execution log and Analytics tabs.
 * Archiving goes through the undo toast.
 *
 * No worker runs beside the E2E server, so no event is dispatched and the log
 * stays empty here; the executions themselves are proved by
 * tests/integration/automations.test.ts and automations-page.test.ts.
 */
import { expect, test } from './fixtures';

test.describe('automations', () => {
    test('create a rule from a template, open it, test it and archive it', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        await page.goto(`/t/${slug}/my-work`);
        await page.getByRole('navigation').getByRole('link', { name: 'Automations' }).first().click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/automations$`));
        const main = page.getByRole('main');

        await main.getByRole('button', { name: 'Templates' }).click();
        await page.getByRole('button', { name: 'Use Tell the assignee about new comments' }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue('Tell the assignee about new comments');
        const created = page.waitForResponse((r) => r.url().endsWith('/automation-rules') && r.request().method() === 'POST');
        await dialog.getByRole('button', { name: 'Create' }).click();
        expect((await created).status()).toBe(201);

        // The new rule opens in its sheet, and is listed.
        await expect(page).toHaveURL(/\?rule=/);
        const sheet = page.getByTestId('automation-rule-sheet');
        await expect(sheet.getByText('Automation, the workspace\'s own user: never you or anyone else.')).toBeVisible();
        await sheet.getByRole('button', { name: 'Test' }).click();
        await expect(sheet.getByText('No execution to test the filter on yet.')).toBeVisible();
        await expect(sheet.getByText('Nothing was written.')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(main.getByTestId('automation-rules-table').getByRole('button', { name: 'Tell the assignee about new comments' })).toBeVisible();

        // The other two tabs.
        await main.getByRole('link', { name: 'Execution log' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/automations/executions$`));
        await expect(page.getByRole('main').getByText('No executions yet.')).toBeVisible();
        await page.getByRole('main').getByRole('link', { name: 'Analytics' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/automations/analytics$`));

        // Archive through the undo toast: the DELETE leaves when the toast's time is up.
        await page.goto(`/t/${slug}/automations`);
        await page.getByRole('main').getByTestId('automation-rules-table').getByRole('button', { name: 'Tell the assignee about new comments' }).click();
        const archived = page.waitForResponse((r) => /\/automation-rules\/[^/]+$/.test(r.url()) && r.request().method() === 'DELETE', { timeout: 15_000 });
        await page.getByTestId('automation-rule-sheet').getByRole('button', { name: 'Archive' }).click();
        expect((await archived).status()).toBe(200);
    });
});
