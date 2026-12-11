/**
 * An electrical design canvas end to end (sub-phase 4.6a; `docs/electrical.md`),
 * on an isolated workspace: with the workspace's setting off, "New canvas"
 * offers no kind; turned on, it offers the Solar single-line diagram, which
 * opens drawn (five symbols and four conductors, each bound at both ends),
 * with the palette and inspector beside it and the starter's address dropped;
 * a symbol placed from the palette is inspected and its value typed; and a
 * reload shows what was stored. Every request the page makes goes to the
 * app's own origin (decisions 382 and 383).
 *
 * The equipment library (4.6b, decision 413): an entry added in Settings is
 * picked in a string's inspector and its values copied onto the shape; a
 * later change to the entry changes nothing on the canvas until "Update from
 * library" copies it again.
 *
 * The checks (4.6c, decisions 406 and 407): beside the drawing, headed by the
 * fixed notice; the loose fuse is warned about and marked on the canvas; a
 * design basis value typed in the panel is kept with the drawing.
 *
 * The tables and work items (4.6d, decisions 408 and 409): on a project's
 * electrical design canvas drawn from the starter, a title block placed from
 * the palette takes its project; the Tables view lists the string with its
 * input and the bill of materials; the string table downloads as a CSV; a
 * string and a bill of materials line become work items through "Create work
 * items", the string linked to its item (its key drawn under it, and the item
 * naming the canvas) and the line's item placed as an item shape; and the
 * print view shows the title block and both tables.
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

        await test.step('the checks: the notice, the loose fuse warned and marked, a design basis value kept', async () => {
            const panel = page.getByRole('complementary', { name: 'Electrical design' });
            await panel.getByRole('radio', { name: /Checks/ }).click();
            const checks = panel.getByTestId('electrical-checks');
            await expect(checks.getByTestId('electrical-checks-notice')).toContainText('They are not a design verification');
            await expect(checks.getByRole('status')).toContainText('1 warning,');
            await expect(checks.getByRole('region', { name: 'Warnings' }).getByText('Symbol not connected')).toBeVisible();
            await expect(regionOf(page).getByTestId('electrical-marker')).toHaveCount(1);
            const field = checks.getByLabel('Lowest design temperature (°C)');
            await field.fill('-12');
            await field.press('Enter');
            await expect(field).toHaveValue('-12');
            await expect(async () => {
                await page.reload();
                await expect(regionOf(page).locator('.tl-container')).toBeVisible({ timeout: 30_000 });
                await page.getByRole('complementary', { name: 'Electrical design' }).getByRole('radio', { name: /Checks/ }).click();
                await expect(page.getByTestId('electrical-checks').getByLabel('Lowest design temperature (°C)')).toHaveValue('-12', { timeout: 5_000 });
            }).toPass({ timeout: 60_000 });
        });

        expect(outside).toEqual([]);
    });

    test('the equipment library: an entry added in Settings is picked onto a string, and copied again only on "Update from library"', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;

        await test.step('the setting on, and an entry added in Settings', async () => {
            const on = await page.request.put(`/api/t/${slug}/electrical-design-settings`, { data: { enabled: true } });
            expect(on.status()).toBe(200);
            await page.goto(`/t/${slug}/settings/electrical-equipment`);
            await page.getByRole('button', { name: 'Equipment', exact: true }).click();
            const dialog = page.getByRole('dialog', { name: 'Add equipment' });
            await dialog.getByLabel(/^Manufacturer/).fill('Example Solar');
            await dialog.getByLabel(/^Model/).fill('ES-440');
            await dialog.getByLabel('Maximum power (STC) (Wp)').fill('440');
            await dialog.getByLabel('Open-circuit voltage (V)').fill('49,5');
            const created = page.waitForResponse((r) => r.url().endsWith('/electrical-equipment') && r.request().method() === 'POST');
            await dialog.getByRole('button', { name: 'Add equipment' }).click();
            expect((await created).status()).toBe(201);
            await expect(page.getByTestId('settings-equipment-table').getByText('Example Solar')).toBeVisible();
        });

        let entryId = '';
        await test.step('picked in a string\'s inspector, its values copied onto the shape', async () => {
            const made = await page.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title: 'Library SLD', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' } });
            expect(made.status()).toBe(201);
            const { id } = (await made.json()) as { id: string };
            await page.goto(`/t/${slug}/pages/${id}`);
            await expect(page.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
            const panel = page.getByRole('complementary', { name: 'Electrical design' });
            await panel.getByRole('button', { name: 'PV string', exact: true }).click();
            const inspector = panel.getByRole('region', { name: 'PV string' });
            const library = inspector.getByRole('region', { name: 'Equipment library' });
            const read = page.waitForResponse((r) => /\/electrical-equipment\/[^/?]+$/.test(new URL(r.url()).pathname) && r.request().method() === 'GET');
            await library.getByRole('combobox', { name: 'Choose equipment' }).click();
            await page.getByRole('option', { name: 'Example Solar ES-440' }).click();
            entryId = ((await (await read).json()) as { id: string }).id;
            await expect(inspector.getByLabel('Manufacturer')).toHaveValue('Example Solar');
            await expect(inspector.getByLabel('Maximum power (STC) (Wp)')).toHaveValue('440');
            await expect(inspector.getByLabel('Open-circuit voltage (V)')).toHaveValue('49.5');
            await expect(library.getByText('Values copied from Example Solar ES-440.')).toBeVisible();
        });

        await test.step('a change to the entry reaches the drawing only through "Update from library"', async () => {
            const changed = await page.request.patch(`/api/t/${slug}/electrical-equipment/${entryId}`, {
                headers: { 'If-Match': '"1"' },
                data: { manufacturer: 'Example Solar', model: 'ES-440', values: { pmaxWp: 445, vocV: 49.5 } },
            });
            expect(changed.status()).toBe(200);
            const inspector = page.getByRole('complementary', { name: 'Electrical design' }).getByRole('region', { name: 'PV string' });
            await expect(inspector.getByLabel('Maximum power (STC) (Wp)')).toHaveValue('440');
            await inspector.getByRole('button', { name: 'Update from library' }).click();
            await expect(inspector.getByLabel('Maximum power (STC) (Wp)')).toHaveValue('445');
        });
    });

    test('the tables: a title block, the string table and its CSV, work items from a string and a line, and the print view', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const base = `/api/t/${slug}`;
        const on = await page.request.put(`${base}/electrical-design-settings`, { data: { enabled: true } });
        expect(on.status()).toBe(200);
        const team = await page.request.post(`${base}/teams`, { data: { name: 'Install team' } });
        expect(team.status()).toBe(201);
        const teamId = ((await team.json()) as { id: string }).id;
        const project = await page.request.post(`${base}/projects`, { data: { teamId, name: 'Roof', keyPrefix: 'ROOF' } });
        expect(project.status()).toBe(201);
        const projectId = ((await project.json()) as { id: string }).id;
        const made = await page.request.post(`${base}/pages`, { data: { projectId, title: 'Roof system', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' } });
        expect(made.status()).toBe(201);
        const canvasId = ((await made.json()) as { id: string }).id;
        const panel = page.getByRole('complementary', { name: 'Electrical design' });

        await test.step('the starter, and a title block placed from the palette', async () => {
            await page.goto(`/t/${slug}/pages/${canvasId}?starter=solar-sld`);
            await expect(page.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(9, { timeout: 30_000 });
            await panel.getByRole('button', { name: 'Title block', exact: true }).click();
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(10);
            const inspector = panel.getByRole('region', { name: 'Title block' });
            await inspector.getByLabel('Project', { exact: true }).fill('House roof');
            await inspector.getByLabel('Project', { exact: true }).press('Enter');
            await expect(regionOf(page).locator('.tl-shape').filter({ hasText: 'House roof' })).toHaveCount(1);
        });

        await test.step('the Tables view lists the string with its input, and downloads the string table', async () => {
            await panel.getByRole('radio', { name: 'Tables' }).click();
            const strings = panel.getByRole('region', { name: 'String table' });
            await expect(strings.getByTestId('electrical-string-row')).toHaveCount(1);
            await expect(strings.getByTestId('electrical-string-row')).toContainText('INV1 MPPT 1');
            await expect(panel.getByRole('region', { name: 'Bill of materials' }).getByRole('checkbox', { name: 'Choose 1 × Inverter for work items' })).toBeVisible();
            const download = page.waitForEvent('download');
            await strings.getByRole('button', { name: 'Download CSV' }).click();
            expect((await download).suggestedFilename()).toBe('roof-system-string-table.csv');
        });

        await test.step('a string and a line become work items: the string linked, the line placed', async () => {
            await panel.getByRole('checkbox', { name: 'Choose PV1 for work items' }).check();
            await panel.getByRole('checkbox', { name: 'Choose 1 × Inverter for work items' }).check();
            await panel.getByRole('button', { name: 'Create work items (2)' }).click();
            const dialog = page.getByRole('dialog', { name: 'Create work items from shapes' });
            await expect(dialog.getByRole('textbox', { name: 'Title for 1' })).toHaveValue(/^Mount and connect string PV1/);
            await expect(dialog.getByRole('textbox', { name: 'Title for 2' })).toHaveValue(/^Supply 1 × Inverter/);
            const created = page.waitForResponse((r) => r.url().endsWith(`/pages/${canvasId}/canvas/work-items`) && r.request().method() === 'POST');
            await dialog.getByRole('button', { name: 'Create 2 work items' }).click();
            const response = await created;
            expect(response.status()).toBe(201);
            const items = ((await response.json()) as { items: Array<{ key: string; workItemId: string; shapeId?: string; line?: string }> }).items;
            const forString = items.find((i) => i.shapeId !== undefined)!;
            const forLine = items.find((i) => i.line !== undefined)!;
            await expect(regionOf(page).locator('.tl-shape').filter({ hasText: 'PV1' })).toContainText(forString.key, { timeout: 15_000 });
            await expect(regionOf(page).locator('[data-canvas-work-item]').filter({ hasText: forLine.key })).toHaveCount(1, { timeout: 15_000 });
            // The store names the canvas on the linked item ("Mentioned in pages and canvases").
            await expect(async () => {
                const pages = await page.request.get(`${base}/work-items/${forString.workItemId}/pages`);
                expect(pages.status()).toBe(200);
                expect(JSON.stringify(await pages.json())).toContain(canvasId);
            }).toPass({ timeout: 45_000 });
        });

        await test.step('the print view shows the title block and both tables', async () => {
            await expect(async () => {
                await page.goto(`/t/${slug}/pages/${canvasId}/print`);
                await expect(page.getByTestId('electrical-print-title-block')).toContainText('House roof', { timeout: 5_000 });
            }).toPass({ timeout: 45_000 });
            await expect(page.getByRole('heading', { name: 'String table' })).toBeVisible();
            await expect(page.getByRole('heading', { name: 'Bill of materials' })).toBeVisible();
            await expect(page.getByTestId('electrical-print-notice')).toContainText('not a design verification');
        });
    });
});
