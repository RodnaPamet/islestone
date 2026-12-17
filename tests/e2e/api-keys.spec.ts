/**
 * API keys end to end (sub-phase 5.2a; owner decisions 641 to 651), on an
 * isolated workspace: its owner makes a key in Settings → API keys, sees the
 * secret once, calls the public API with it (and is refused on the internal
 * API with it), then revokes it through the undo toast, after which the key
 * is refused.
 */
import { expect, test } from './fixtures';

test.describe('API keys', () => {
    test('make a key, see its secret once, call the public API, revoke it', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(120_000);
        const slug = isolatedTenant.tenantSlug;
        const main = page.getByRole('main');

        await page.goto(`/t/${slug}/settings`);
        await main.getByRole('link', { name: 'Manage API keys' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/settings/api-keys$`));
        await expect(main.getByText('No API keys yet.')).toBeVisible();

        await main.getByRole('button', { name: 'API key', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Make an API key' });
        await dialog.getByLabel('Name').fill('Nightly sync');
        await dialog.getByRole('checkbox', { name: /workspace:read/ }).click();
        const made = page.waitForResponse((r) => r.url().endsWith(`/api/t/${slug}/api-keys`) && r.request().method() === 'POST');
        await dialog.getByRole('button', { name: 'Make key' }).click();
        expect((await made).status()).toBe(201);

        const shown = page.getByTestId('api-key-secret');
        await expect(shown).toBeVisible();
        const secret = ((await shown.textContent()) ?? '').match(/islk_[A-Za-z0-9_-]{43}/)?.[0];
        expect(secret).toBeTruthy();
        await page.getByRole('button', { name: 'Done' }).click();
        await expect(shown).toBeHidden();
        // Gone from the page once the dialog closes: the list shows its prefix only.
        await expect(main.getByRole('region', { name: 'Nightly sync' })).toBeVisible();
        expect(await page.content()).not.toContain(secret!);

        // The key reads its workspace through the public API, and is refused on the internal one.
        const ws = await page.request.get('/api/v1/workspace', { headers: { authorization: `Bearer ${secret}` } });
        expect(ws.status()).toBe(200);
        expect(((await ws.json()) as { slug: string }).slug).toBe(slug);
        const internal = await page.request.get(`/api/t/${slug}/projects`, { headers: { authorization: `Bearer ${secret}` } });
        expect(internal.status()).toBe(401);
        const spec = await page.request.get('/api/v1/openapi.json');
        expect(spec.status()).toBe(200);
        expect(((await spec.json()) as { openapi: string }).openapi).toBe('3.1.0');

        // Revoke through the undo toast: the DELETE goes when the window closes.
        const revoked = page.waitForResponse((r) => /\/api-keys\/[^/]+$/.test(r.url()) && r.request().method() === 'DELETE', { timeout: 20_000 });
        await main.getByRole('button', { name: 'Revoke key Nightly sync' }).click();
        await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
        expect((await revoked).status()).toBe(200);

        const after = await page.request.get('/api/v1/workspace', { headers: { authorization: `Bearer ${secret}` } });
        expect(after.status()).toBe(401);
    });
});
