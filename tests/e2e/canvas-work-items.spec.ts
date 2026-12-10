/**
 * Work items on a canvas end to end (sub-phase 4.2c; decisions 392 to 394;
 * `docs/canvas.md`, "Work items on the canvas"), on an isolated workspace
 * with a project, two items and the project's canvas:
 *
 *   - "Add work item" finds an item through the palette's search and places
 *     it: its shape shows the item's key and title, and after a reload it is
 *     still there (the store kept it);
 *   - a pasted key becomes an item shape;
 *   - a text shape becomes a work item through "Create work items": the
 *     dialog proposes its text as the title, the item exists on the server,
 *     and the text shape is replaced by the new item's shape;
 *   - a connector drawn between two item shapes becomes a dependency through
 *     "Make it a dependency", after 3.1c's question;
 *   - the item's own page lists the canvas under "Mentioned in pages and
 *     canvases".
 */
import type { APIRequestContext, Page } from '@playwright/test';

import { expect, test } from './fixtures';

interface Seeded {
    projectId: string;
    survey: { id: string; key: string };
    piers: { id: string; key: string };
    canvasId: string;
}

async function seed(api: APIRequestContext, slug: string): Promise<Seeded> {
    const base = `/api/t/${slug}`;
    const team = await api.post(`${base}/teams`, { data: { name: 'Bridge team' } });
    expect(team.status()).toBe(201);
    const teamId = ((await team.json()) as { id: string }).id;
    const project = await api.post(`${base}/projects`, { data: { teamId, name: 'Bridge', keyPrefix: 'BRG' } });
    expect(project.status()).toBe(201);
    const projectId = ((await project.json()) as { id: string }).id;
    const types = (await (await api.get(`${base}/work-item-types`)).json()) as Array<{ id: string }>;
    const make = async (title: string) => {
        const res = await api.post(`${base}/work-items`, { data: { projectId, typeId: types[0]!.id, title } });
        expect(res.status()).toBe(201);
        return (await res.json()) as { id: string; key: string };
    };
    const survey = await make('Survey the river');
    const piers = await make('Pour the piers');
    const canvas = await api.post(`${base}/pages`, { data: { projectId, title: 'Bridge board', kind: 'CANVAS' } });
    expect(canvas.status()).toBe(201);
    return { projectId, survey, piers, canvasId: ((await canvas.json()) as { id: string }).id };
}

const regionOf = (page: Page) => page.getByRole('region', { name: 'Canvas', exact: true });
const itemShape = (page: Page, key: string) => regionOf(page).locator('[data-canvas-work-item]').filter({ hasText: key });

async function openCanvas(page: Page, slug: string, canvasId: string) {
    await page.goto(`/t/${slug}/pages/${canvasId}`);
    await expect(page.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
    await expect(regionOf(page).locator('.tl-container')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('toolbar', { name: 'Work items on this canvas' }).getByRole('button', { name: 'Add work item' })).toBeEnabled({ timeout: 15_000 });
}

/** The canvas's centre on screen. */
async function centreOf(page: Page) {
    const box = await regionOf(page).locator('.tl-canvas').boundingBox();
    if (!box) throw new Error('the canvas has no box');
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

test.describe('work items on a canvas', () => {
    test('items are placed, made from shapes and made dependencies, and the item names the canvas', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const seeded = await seed(page.request, slug);
        await openCanvas(page, slug, seeded.canvasId);

        await test.step('"Add work item" places an item found by search, and the store keeps it', async () => {
            await page.getByRole('button', { name: 'Add work item' }).click();
            const dialog = page.getByRole('dialog', { name: 'Add work items' });
            await dialog.getByRole('textbox', { name: 'Find work items' }).fill('Survey');
            await dialog.getByRole('checkbox', { name: `${seeded.survey.key} Survey the river` }).check();
            await dialog.getByRole('button', { name: 'Place 1 item' }).click();
            await expect(itemShape(page, seeded.survey.key)).toContainText('Survey the river', { timeout: 15_000 });
            await expect(async () => {
                await page.reload();
                await expect(itemShape(page, seeded.survey.key)).toHaveCount(1, { timeout: 10_000 });
            }).toPass({ timeout: 45_000 });
        });

        await test.step('a pasted key becomes an item shape', async () => {
            await openCanvas(page, slug, seeded.canvasId);
            const { box } = await centreOf(page);
            // Focus the canvas, then paste the key as text.
            await page.mouse.click(box.x + 60, box.y + 60);
            await page.evaluate((key) => {
                const data = new DataTransfer();
                data.setData('text/plain', key);
                document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
            }, seeded.piers.key);
            await expect(itemShape(page, seeded.piers.key)).toContainText('Pour the piers', { timeout: 15_000 });
        });

        let made: { key: string; id: string } | null = null;
        await test.step('"Create work items" turns a text shape into a work item in its place', async () => {
            const { box } = await centreOf(page);
            await regionOf(page).locator('.tl-canvas').dblclick({ position: { x: 120, y: box.height - 120 } });
            await page.keyboard.type('Order the steel');
            await page.keyboard.press('Escape');
            const text = regionOf(page).locator('.tl-shape').filter({ hasText: 'Order the steel' });
            await expect(text).toHaveCount(1);
            await text.click();
            await page.getByRole('button', { name: 'Create work items (1)' }).click();
            const dialog = page.getByRole('dialog', { name: 'Create work items from shapes' });
            await expect(dialog.getByRole('textbox', { name: 'Title for 1' })).toHaveValue('Order the steel');
            const created = page.waitForResponse((r) => r.url().endsWith(`/pages/${seeded.canvasId}/canvas/work-items`) && r.request().method() === 'POST');
            await dialog.getByRole('button', { name: 'Create 1 work item' }).click();
            const response = await created;
            expect(response.status()).toBe(201);
            const items = ((await response.json()) as { items: Array<{ key: string; workItemId: string }> }).items;
            expect(items).toHaveLength(1);
            made = { key: items[0]!.key, id: items[0]!.workItemId };
            await expect(itemShape(page, made.key)).toContainText('Order the steel', { timeout: 15_000 });
            await expect(regionOf(page).locator('.tl-shape').filter({ hasText: 'Order the steel' }).locator('[data-canvas-work-item]')).toHaveCount(1);
            const item = await page.request.get(`/api/t/${slug}/work-items/${made.id}`);
            expect(item.status()).toBe(200);
            expect(((await item.json()) as { title: string }).title).toBe('Order the steel');
        });

        await test.step('a connector between two item shapes becomes a dependency', async () => {
            const from = await itemShape(page, seeded.survey.key).boundingBox();
            const to = await itemShape(page, seeded.piers.key).boundingBox();
            if (!from || !to) throw new Error('the item shapes have no boxes');
            await page.keyboard.press('Escape');
            await page.keyboard.press('a');
            // Each card's lower right, clear of its link (whose pointer-down is the link's own).
            const at = (b: { x: number; y: number; width: number; height: number }) => ({ x: b.x + b.width * 0.85, y: b.y + b.height * 0.85 });
            await page.mouse.move(at(from).x, at(from).y);
            await page.mouse.down();
            await page.mouse.move((at(from).x + at(to).x) / 2 + 10, (at(from).y + at(to).y) / 2 + 10, { steps: 5 });
            await page.mouse.move(at(to).x, at(to).y, { steps: 5 });
            await page.mouse.up();
            await page.getByRole('button', { name: 'Make it a dependency' }).click();
            const dialog = page.getByRole('dialog', { name: 'Add dependency' });
            await expect(dialog.getByTestId('add-dependency-question')).toHaveText(`${seeded.survey.key} blocks ${seeded.piers.key}?`);
            await dialog.getByRole('button', { name: 'Add dependency' }).click();
            await expect(dialog).toHaveCount(0);
            await expect.poll(async () => {
                const rel = (await (await page.request.get(`/api/t/${slug}/work-items/${seeded.survey.id}/relations`)).json()) as { outgoing: Array<{ type: string; item: { id: string } }> };
                return rel.outgoing.map((r) => `${r.type}:${r.item.id}`);
            }, { timeout: 15_000 }).toEqual([`BLOCKS:${seeded.piers.id}`]);
        });

        await test.step('the item\'s page lists the canvas under "Mentioned in pages and canvases"', async () => {
            await expect(async () => {
                await page.goto(`/t/${slug}/work-items/${seeded.survey.key}`);
                await page.getByRole('main').getByRole('tab', { name: /Links/ }).click();
                const panel = page.getByRole('region', { name: 'Mentioned in pages and canvases' });
                await expect(panel.getByRole('list', { name: 'Canvases' }).getByRole('link', { name: 'Bridge board' })).toBeVisible({ timeout: 10_000 });
            }).toPass({ timeout: 45_000 });
        });
    });
});
