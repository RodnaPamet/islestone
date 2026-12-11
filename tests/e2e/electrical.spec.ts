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
 *
 * The array layout and the plan (4.6e, decision 414): a layout placed from the
 * panel is drawn "Not to scale" until the drawing has a scale and the module
 * its size; its modules put in the starter's string show in the string
 * table; "Set scale" measures a line dragged on the canvas and sets the scale
 * from its typed length; "Add underlay" uploads the image as one of the
 * canvas's embedded images (4.4c's path; no worker runs beside the E2E
 * server, so it stays "checking" and is not drawn); and a reload shows the
 * layout and its strings stored.
 *
 * The utility scale (4.6f, decision 400): the palette's "Medium voltage"
 * group places an MV transformer and a ring main unit, the transformer's
 * values are typed in its inspector (its MV winding refused below 1 kV),
 * the checks report both symbols as not connected and judge nothing else on
 * them, and a reload shows them stored.
 *
 * The multi-line view (4.6h, decision 404): a drawing set to Multi-line in
 * the panel draws each live terminal as its cores; a conductor dragged from
 * the string's + core to the inverter's − core is bound core to core and
 * warned "Polarity reversed"; the line style is then locked while a
 * conductor is drawn; and a reload shows it all stored.
 */
import type { Page } from '@playwright/test';

import { expect, test } from './fixtures';

const regionOf = (page: Page) => page.getByRole('region', { name: 'Canvas', exact: true });
// A one-pixel PNG (4.6e's underlay).
const PIXEL = {
    name: 'roof.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==', 'base64'),
};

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

        await test.step('the documentation pack: its print view, and the PDF asked for from the Tables view (4.6g)', async () => {
            await page.goto(`/t/${slug}/pages/${canvasId}/print?view=pack`);
            const pack = page.getByTestId('electrical-pack');
            await expect(pack.getByTestId('electrical-pack-notice')).toContainText('It is not a declaration that the design');
            await expect(pack.getByRole('heading', { name: 'System data' })).toBeVisible();
            await expect(pack.getByTestId('electrical-pack-system')).toContainText('PV modules');
            await expect(pack.getByTestId('electrical-pack-missing')).toBeVisible();

            await page.goto(`/t/${slug}/pages/${canvasId}`);
            await expect(page.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
            await panel.getByRole('radio', { name: 'Tables' }).click();
            const packPanel = panel.getByRole('region', { name: 'Documentation pack' });
            await expect(packPanel.getByTestId('electrical-pack-pdf-state')).toContainText('No PDF yet.');
            await expect(packPanel.getByRole('link', { name: "Open the pack's print view" })).toHaveAttribute('href', `/t/${slug}/pages/${canvasId}/print?view=pack`);
            const asked = page.waitForResponse((r) => r.url().endsWith(`/pages/${canvasId}/electrical-pdf`) && r.request().method() === 'POST');
            await packPanel.getByRole('button', { name: 'Make PDF' }).click();
            expect((await asked).status()).toBe(202);
            // No worker runs beside the E2E server: the PDF stays in preparation.
            await expect(packPanel.getByTestId('electrical-pack-pdf-state')).toContainText('Preparing the PDF');
        });
    });

    test('the array layout and the plan: a layout placed, its modules put in a string, the scale measured, and an underlay uploaded', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const base = `/api/t/${slug}`;
        const on = await page.request.put(`${base}/electrical-design-settings`, { data: { enabled: true } });
        expect(on.status()).toBe(200);
        const made = await page.request.post(`${base}/pages`, { data: { projectId: null, title: 'Roof plan', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' } });
        expect(made.status()).toBe(201);
        const canvasId = ((await made.json()) as { id: string }).id;
        const panel = page.getByRole('complementary', { name: 'Electrical design' });
        const plan = panel.getByRole('region', { name: 'Plan' });
        const layout = regionOf(page).locator('[data-array-layout]');

        await test.step('a layout placed from the panel is drawn not to scale', async () => {
            await page.goto(`/t/${slug}/pages/${canvasId}?starter=solar-sld`);
            await expect(page.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(9, { timeout: 30_000 });
            await plan.getByRole('button', { name: 'Array layout', exact: true }).click();
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(10);
            await expect(layout).toHaveAttribute('data-to-scale', 'no');
            await expect(layout).toContainText('Not to scale');
            await expect(layout.locator('[data-module]')).toHaveCount(12);
        });

        await test.step("its modules are put in the starter's string, and the string table counts them", async () => {
            const inspector = panel.getByRole('region', { name: 'Array layout' });
            await inspector.getByLabel('Designation').fill('Roof A');
            await inspector.getByLabel('Designation').press('Enter');
            await inspector.getByRole('button', { name: 'Put all modules in PV1' }).click();
            await expect(layout.locator('[data-module][data-string^="shape:"]')).toHaveCount(12);
            await expect(inspector.getByRole('grid').getByRole('button', { name: 'Row 1, module 1: PV1' })).toBeVisible();
            await panel.getByRole('radio', { name: 'Tables' }).click();
            await expect(panel.getByTestId('electrical-string-layouts')).toContainText('12 of 10 modules placed on array layouts');
            await panel.getByRole('radio', { name: 'Symbols' }).click();
        });

        await test.step('"Set scale" measures a dragged line and sets the scale from its length; the module size draws it to scale', async () => {
            const tool = plan.getByTestId('electrical-measure-tool');
            await tool.click();
            await expect(tool).toHaveAttribute('aria-pressed', 'true');
            const box = (await regionOf(page).locator('.tl-container').boundingBox())!;
            const y = box.y + 40;
            await page.mouse.move(box.x + 40, y);
            await page.mouse.down();
            await page.mouse.move(box.x + 140, y, { steps: 5 });
            await page.mouse.move(box.x + 240, y, { steps: 5 });
            await page.mouse.up();
            await expect(plan.getByTestId('electrical-measured')).toBeVisible();
            await expect(tool).toHaveAttribute('aria-pressed', 'false');
            const length = plan.getByLabel('Its real length (m)');
            await length.fill('4');
            await length.press('Enter');
            await plan.getByTestId('electrical-apply-scale').click();
            await expect(plan.getByTestId('electrical-scale-status')).toContainText('canvas units are one metre.');
            // The scale is typed over the measured one, and the module given its size.
            const scale = plan.getByLabel('Scale (canvas units per metre)');
            await scale.fill('40');
            await scale.press('Enter');
            await expect(plan.getByTestId('electrical-scale-status')).toHaveText('40 canvas units are one metre.');
            // tldraw's shapes take no pointer events themselves (the canvas hit-tests their geometry),
            // so the layout is selected by a real click inside it, as a person does.
            const face = (await regionOf(page).locator('.tl-shape').filter({ has: page.locator('[data-array-layout]') }).boundingBox())!;
            await page.mouse.click(face.x + 10, face.y + 10);
            const inspector = panel.getByRole('region', { name: 'Array layout' });
            for (const [label, value] of [
                ['Module width (mm)', '1100'],
                ['Module height (mm)', '1700'],
            ] as const) {
                await inspector.getByLabel(label).fill(value);
                await inspector.getByLabel(label).press('Enter');
            }
            await expect(layout).toHaveAttribute('data-to-scale', 'yes');
            await expect(layout).not.toContainText('Not to scale');
        });

        await test.step('"Add underlay" uploads the image as one of the canvas\'s embedded images', async () => {
            const created = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/t/${slug}/pages/${canvasId}/uploads` && r.request().method() === 'POST');
            const sent = page.waitForResponse((r) => new URL(r.url()).pathname.startsWith(`/api/t/${slug}/pages/${canvasId}/uploads/`) && r.request().method() === 'PATCH');
            await plan.getByTestId('electrical-underlay-input').setInputFiles(PIXEL);
            expect((await created).status()).toBe(201);
            const finished = await sent;
            expect(finished.status()).toBe(204);
            const attachmentId = finished.headers()['x-attachment-id'];
            expect(attachmentId).toBeTruthy();
            const files = await page.request.get(`${base}/pages/${canvasId}/attachments`);
            expect(files.status()).toBe(200);
            const listed = (await files.json()) as { attachments: unknown[]; embedded: Array<{ id: string; state: string }> };
            expect(listed.embedded).toEqual([expect.objectContaining({ id: attachmentId, state: 'checking' })]);
            expect(listed.attachments).toEqual([]);
        });

        await test.step('a reload shows the layout, its strings and the scale stored', async () => {
            await expect(async () => {
                await page.reload();
                await expect(regionOf(page).locator('.tl-container')).toBeVisible({ timeout: 30_000 });
                await expect(layout).toHaveAttribute('data-to-scale', 'yes', { timeout: 5_000 });
                await expect(layout.locator('[data-module][data-string^="shape:"]')).toHaveCount(12, { timeout: 5_000 });
                await expect(layout).toContainText('Roof A', { timeout: 5_000 });
            }).toPass({ timeout: 60_000 });
        });
    });

    test('the utility scale: an MV transformer and a ring main unit placed from the palette, typed in the inspector, reported by the checks and kept', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const base = `/api/t/${slug}`;
        const on = await page.request.put(`${base}/electrical-design-settings`, { data: { enabled: true } });
        expect(on.status()).toBe(200);
        const made = await page.request.post(`${base}/pages`, { data: { projectId: null, title: 'MV station', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' } });
        expect(made.status()).toBe(201);
        const canvasId = ((await made.json()) as { id: string }).id;
        const panel = page.getByRole('complementary', { name: 'Electrical design' });

        await test.step('the Medium voltage group places an MV transformer, whose values are typed and bounded', async () => {
            await page.goto(`/t/${slug}/pages/${canvasId}`);
            await expect(page.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
            await expect(panel.getByText('Medium voltage', { exact: true })).toBeVisible();
            await panel.getByRole('button', { name: 'MV transformer', exact: true }).click();
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(1);
            const inspector = panel.getByRole('region', { name: 'MV transformer' });
            await inspector.getByLabel('Designation').fill('T1');
            await inspector.getByLabel('Designation').press('Enter');
            const power = inspector.getByLabel('Rated apparent power (kVA)');
            await power.fill('2500');
            await power.press('Enter');
            await expect(power).toHaveValue('2500');
            const mv = inspector.getByLabel('MV winding voltage (kV)');
            await mv.fill('0.4');
            await mv.press('Enter');
            // Below 1 kV is not medium voltage: the field refuses it and keeps nothing.
            await expect(inspector.getByText('Between 1 and 52 kV.', { exact: true })).toBeVisible();
            await mv.fill('20');
            await mv.press('Enter');
            await expect(mv).toHaveValue('20');
        });

        await test.step('a ring main unit placed beside it; the checks find both not connected', async () => {
            await panel.getByRole('button', { name: 'Ring main unit', exact: true }).click();
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(2);
            await panel.getByRole('radio', { name: /Checks/ }).click();
            const checks = panel.getByTestId('electrical-checks');
            await expect(checks.getByRole('status')).toContainText('2 warnings,');
            await expect(checks.getByRole('region', { name: 'Warnings' }).getByText('Symbol not connected')).toHaveCount(2);
            await expect(regionOf(page).getByTestId('electrical-marker')).toHaveCount(2);
        });

        await test.step('a reload shows both stored, with the typed values', async () => {
            await expect(async () => {
                await page.reload();
                await expect(regionOf(page).locator('.tl-container')).toBeVisible({ timeout: 30_000 });
                await expect(regionOf(page).locator('.tl-shape')).toHaveCount(2, { timeout: 5_000 });
                await expect(regionOf(page).locator('.tl-shape').filter({ hasText: 'T1' })).toHaveCount(1, { timeout: 5_000 });
            }).toPass({ timeout: 60_000 });
        });
    });

    test('the multi-line view: the drawing set to Multi-line, a conductor drawn + to −, warned "Polarity reversed", locked and kept', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const base = `/api/t/${slug}`;
        const on = await page.request.put(`${base}/electrical-design-settings`, { data: { enabled: true } });
        expect(on.status()).toBe(200);
        const made = await page.request.post(`${base}/pages`, { data: { projectId: null, title: 'Strings in full', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' } });
        expect(made.status()).toBe(201);
        const canvasId = ((await made.json()) as { id: string }).id;
        const panel = page.getByRole('complementary', { name: 'Electrical design' });
        const centre = async (selector: string) => {
            const box = (await regionOf(page).locator(selector).boundingBox())!;
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        };

        await test.step('the drawing is set to Multi-line in the panel', async () => {
            await page.goto(`/t/${slug}/pages/${canvasId}`);
            await expect(page.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
            const style = panel.getByRole('region', { name: 'Line style' });
            await expect(style.getByRole('radio', { name: 'Single-line' })).toHaveAttribute('aria-checked', 'true');
            await style.getByRole('radio', { name: 'Multi-line' }).click();
            await expect(style).toHaveAttribute('data-line-style', 'multiLine');
        });

        await test.step('a string and an inverter are drawn with their cores', async () => {
            await panel.getByRole('button', { name: 'PV string', exact: true }).click();
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(1);
            // Moved up out of the way of the next symbol, placed at the middle of the view too.
            const pv = (await regionOf(page).locator('.tl-shape').first().boundingBox())!;
            await page.mouse.move(pv.x + pv.width / 2, pv.y + pv.height / 2);
            await page.mouse.down();
            await page.mouse.move(pv.x + pv.width / 2, pv.y + pv.height / 2 - 100, { steps: 5 });
            await page.mouse.move(pv.x + pv.width / 2, pv.y + pv.height / 2 - 220, { steps: 5 });
            await page.mouse.up();
            await panel.getByRole('button', { name: 'Inverter', exact: true }).click();
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(2);
            await expect(regionOf(page).locator('[data-terminal="dc.plus"]')).toHaveCount(1);
            await expect(regionOf(page).locator('[data-terminal="dc.minus"]')).toHaveCount(1);
            await expect(regionOf(page).locator('[data-terminal="dc"]')).toHaveCount(0);
            await expect(regionOf(page).locator('[data-terminal="mppt-1.minus"]')).toHaveCount(1);
            await expect(regionOf(page).locator('[data-terminal="ac.l"]')).toHaveCount(1);
        });

        await test.step('a conductor from the string\'s + to the inverter\'s − is warned "Polarity reversed"', async () => {
            await panel.getByRole('button', { name: 'Conductor', exact: true }).click();
            const from = await centre('[data-terminal="dc.plus"]');
            const to = await centre('[data-terminal="mppt-1.minus"]');
            await page.mouse.move(from.x, from.y);
            await page.mouse.down();
            await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 5 });
            await page.mouse.move(to.x, to.y, { steps: 5 });
            await page.mouse.up();
            await expect(regionOf(page).locator('.tl-shape')).toHaveCount(3);
            await panel.getByRole('radio', { name: /Checks/ }).click();
            const warnings = panel.getByTestId('electrical-checks').getByRole('region', { name: 'Warnings' });
            await expect(warnings.getByText('Polarity reversed')).toBeVisible();
            await expect(warnings.getByText('Terminal mppt-1 −')).toBeVisible();
            // The string's − core is still free.
            await expect(warnings.getByText('Terminal dc −')).toBeVisible();
        });

        await test.step('the line style is locked while a conductor is drawn, and a reload shows it all stored', async () => {
            await panel.getByRole('radio', { name: 'Symbols' }).click();
            const style = panel.getByRole('region', { name: 'Line style' });
            await expect(style.getByRole('radio')).toHaveCount(0);
            await expect(style.getByText("Remove the drawing's conductors to change its line style.")).toBeVisible();
            await expect(async () => {
                await page.reload();
                await expect(regionOf(page).locator('.tl-container')).toBeVisible({ timeout: 30_000 });
                await expect(regionOf(page).locator('.tl-shape')).toHaveCount(3, { timeout: 5_000 });
                await expect(panel.getByRole('region', { name: 'Line style' })).toHaveAttribute('data-line-style', 'multiLine', { timeout: 5_000 });
                await panel.getByRole('radio', { name: /Checks/ }).click();
                await expect(panel.getByTestId('electrical-checks').getByRole('region', { name: 'Warnings' }).getByText('Polarity reversed')).toBeVisible({ timeout: 5_000 });
            }).toPass({ timeout: 60_000 });
        });
    });
});
