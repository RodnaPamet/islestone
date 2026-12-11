/**
 * An electrical design canvas end to end (sub-phase 4.6a; `docs/electrical.md`),
 * on an isolated workspace: with the workspace's setting off, "New canvas"
 * offers no kind; turned on, it offers the Solar single-line diagram, which
 * opens drawn (five symbols and four conductors, each bound at both ends),
 * with the palette and inspector beside it and the starter's address dropped;
 * a symbol placed from the palette is inspected and its value typed; and a
 * reload shows what was stored. Every request the page makes goes to the
 * app's own origin (decisions 382 and 383).
 */
import type { Page } from '@playwright/test';

import { expect, test } from './fixtures';

const regionOf = (page: Page) => page.getByRole('region', { name: 'Canvas', exact: true });

test.describe('electrical design', () => {
    test('the setting offers the Solar single-line diagram, which opens drawn, takes a symbol and keeps it', async ({ authedPage: page, isolatedTenant, baseURL }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const appOrigin = new URL(baseURL ?? 'http://127.0.0.1:3100').origin;
        const outside: string[] = [];
        page.on('request', (request) => {
            const url = request.url();
            if (url.startsWith('data:') || url.startsWith('blob:')) return;
            if (new URL(url).origin !== appOrigin) outside.push(url);
        });

        await test.step('off: "New canvas" offers no kind', async () => {
            await page.goto(`/t/${slug}/pages`);
            await page.getByRole('main').getByRole('button', { name: 'Canvas', exact: true }).click();
            const dialog = page.getByRole('dialog', { name: 'New canvas', exact: true });
            await expect(dialog.getByRole('button', { name: 'Create canvas', exact: true })).toBeVisible();
            await expect(dialog.getByRole('radio')).toHaveCount(0);
            await dialog.getByRole('button', { name: 'Cancel' }).click();
        });

        await test.step('turned on in Settings', async () => {
            await page.goto(`/t/${slug}/settings/electrical-design`);
            const toggle = page.getByRole('switch', { name: 'Offer electrical design' });
            await expect(toggle).not.toBeChecked();
            const saved = page.waitForResponse((r) => r.url().endsWith('/electrical-design-settings') && r.request().method() === 'PUT');
            await toggle.click();
            expect((await saved).status()).toBe(200);
            await expect(toggle).toBeChecked();
        });

        let pageId = '';
        await test.step('the Solar single-line diagram opens drawn, with its palette', async () => {
            await page.goto(`/t/${slug}/pages`);
            await page.getByRole('main').getByRole('button', { name: 'Canvas', exact: true }).click();
            const dialog = page.getByRole('dialog', { name: 'New canvas', exact: true });
            await dialog.getByRole('radio', { name: /^Solar single-line diagram/ }).click();
            await dialog.getByLabel(/Title/).fill('Roof system');
            const created = page.waitForResponse((r) => r.url().endsWith('/pages') && r.request().method() === 'POST');
            await dialog.getByRole('button', { name: 'Create canvas', exact: true }).click();
            const response = await created;
            expect(response.status()).toBe(201);
            const body = (await response.json()) as { id: string; canvasKind: string };
            expect(body.canvasKind).toBe('ELECTRICAL_DESIGN');
            pageId = body.id;
            await expect(page.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
            await expect(regionOf(page).locator('.tl-container')).toBeVisible({ timeout: 30_000 });
            // Five symbols and four conductors; the starter leaves the address once drawn.
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(9, { timeout: 15_000 });
            await expect(page).toHaveURL(new RegExp(`/t/${slug}/pages/${pageId}$`));
            for (const designation of ['PV1', 'INV1', 'DB1', 'M1', 'GRID']) {
                await expect(regionOf(page).locator('.tl-shape').filter({ hasText: designation })).toHaveCount(1);
            }
            await expect(page.getByRole('complementary', { name: 'Electrical design' })).toBeVisible();
        });

        await test.step('a symbol placed from the palette is inspected and takes a typed value', async () => {
            const panel = page.getByRole('complementary', { name: 'Electrical design' });
            await panel.getByRole('button', { name: 'Fuse', exact: true }).click();
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(10);
            const inspector = panel.getByRole('region', { name: 'Fuse' });
            await inspector.getByLabel('Designation').fill('F1');
            await inspector.getByLabel('Designation').press('Enter');
            await expect(regionOf(page).locator('.tl-shape').filter({ hasText: 'F1' })).toHaveCount(1);
        });

        await test.step('a reload shows what was stored', async () => {
            await expect(async () => {
                await page.reload();
                await expect(regionOf(page).locator('.tl-container')).toBeVisible({ timeout: 30_000 });
                await expect(regionOf(page).locator('.tl-shape')).toHaveCount(10, { timeout: 5_000 });
                await expect(regionOf(page).locator('.tl-shape').filter({ hasText: 'F1' })).toHaveCount(1, { timeout: 5_000 });
            }).toPass({ timeout: 60_000 });
        });

        expect(outside).toEqual([]);
    });
});
