/**
 * Webhooks end to end (sub-phase 5.2c; owner decisions 653 to 658), on an
 * isolated workspace: its owner adds a webhook in Settings → Webhooks, sees
 * the signing secret once, sends a test, and finds the test waiting in the
 * webhook's Delivery log with its signed body. No worker runs beside the E2E
 * server, so the delivery stays Waiting: what is held here is the product's
 * path to the queue, the secret shown once, and the log.
 */
import { expect, test } from './fixtures';

test.describe('Webhooks', () => {
    test('add a webhook, see its secret once, send a test, read it in the delivery log', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(120_000);
        const slug = isolatedTenant.tenantSlug;
        const main = page.getByRole('main');

        await page.goto(`/t/${slug}/settings`);
        await main.getByRole('link', { name: 'Manage webhooks' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/settings/webhooks$`));

        await main.getByRole('button', { name: 'Webhook', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Add a webhook' });
        await dialog.getByLabel(/Name/).fill('Orders feed');
        await dialog.getByLabel(/URL/).fill('https://hooks.example.com/islestone?token=abc');
        await dialog.getByRole('checkbox', { name: /work_item\.created/ }).click();
        const made = page.waitForResponse((r) => r.url().endsWith(`/api/t/${slug}/webhooks`) && r.request().method() === 'POST');
        await dialog.getByRole('button', { name: 'Add webhook' }).click();
        expect((await made).status()).toBe(201);

        const shown = page.getByTestId('webhook-secret');
        await expect(shown).toBeVisible();
        const secret = ((await shown.textContent()) ?? '').match(/whsec_[A-Za-z0-9+/=]+/)?.[0];
        expect(secret).toBeTruthy();
        await page.getByRole('button', { name: 'Done' }).click();
        await expect(shown).toBeHidden();
        const row = main.getByRole('region', { name: /Orders feed/ });
        await expect(row).toBeVisible();
        // The list shows the host; neither the secret nor the URL's query is on the page.
        const html = await page.content();
        expect(html).not.toContain(secret!);
        expect(html).not.toContain('token=abc');

        const tested = page.waitForResponse((r) => /\/webhooks\/[^/]+\/test$/.test(r.url()) && r.request().method() === 'POST');
        await row.getByRole('button', { name: 'Send a test to Orders feed' }).click();
        expect((await tested).status()).toBe(202);

        await row.getByRole('link', { name: 'Delivery log of Orders feed' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/settings/webhooks/[^/]+$`));
        const testRow = main.getByRole('row').filter({ hasText: 'webhook.test' });
        await expect(testRow).toBeVisible({ timeout: 20_000 });
        await expect(testRow).toContainText(/Waiting|Sending/);
    });
});
