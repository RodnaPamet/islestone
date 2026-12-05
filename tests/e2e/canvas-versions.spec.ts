/**
 * Tidy up, export and versions of a canvas, end to end (sub-phase 4.2d;
 * `docs/canvas.md`, "Tidy up", "Export" and "Versions"; owner decisions 381,
 * 384 and 395), on an isolated workspace:
 *
 *   - two shapes drawn on a canvas are moved by "Tidy up" in one step, which
 *     one undo puts back;
 *   - "Export" downloads the canvas as SVG (an `<svg>` holding the shapes'
 *     text) and as PNG, made in the browser;
 *   - a saved version, then a shape added, compared on the Versions page
 *     (the drawing and the list of changes naming the added shape), then the
 *     version restored through the undo toast: the canvas holds the saved
 *     shapes again, and what it held before is kept as a version.
 *
 * Written fresh for Islestone.
 */
import { readFile } from 'node:fs/promises';

import type { Page } from '@playwright/test';

import { expect, test } from './fixtures';

const regionOf = (page: Page) => page.getByRole('region', { name: 'Canvas', exact: true });

async function createCanvas(page: Page, slug: string, title: string): Promise<string> {
    const created = await page.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title, kind: 'CANVAS' } });
    expect(created.status()).toBe(201);
    return ((await created.json()) as { id: string }).id;
}

async function openCanvas(page: Page, slug: string, pageId: string) {
    await page.goto(`/t/${slug}/pages/${pageId}`);
    await expect(page.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
    await expect(regionOf(page).locator('.tl-container')).toBeVisible({ timeout: 30_000 });
}

/** Double-click an empty spot, type `text` into the new text shape, and leave it. */
async function drawText(page: Page, text: string, at: { x: number; y: number }) {
    await regionOf(page).locator('.tl-canvas').dblclick({ position: at });
    await page.keyboard.type(text);
    await page.keyboard.press('Escape');
    await expect(regionOf(page).locator('.tl-shape').filter({ hasText: text })).toHaveCount(1);
}

/** The texts the stored canvas holds, read from its versions' "Current". */
async function storedTexts(page: Page, slug: string, pageId: string): Promise<string> {
    const r = await page.request.get(`/api/t/${slug}/pages/${pageId}/versions/current`);
    if (!r.ok()) return `status ${r.status()}`;
    return ((await r.json()) as { markdown: string }).markdown;
}

const transformOf = (page: Page, text: string) =>
    regionOf(page)
        .locator('.tl-shape')
        .filter({ hasText: text })
        .evaluate((el) => (el as HTMLElement).style.transform);

test.describe('canvas versions, Tidy up and export', () => {
    test('Tidy up moves the shapes in one undoable step, and Export downloads SVG and PNG', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(150_000);
        const slug = isolatedTenant.tenantSlug;
        const pageId = await createCanvas(page, slug, 'Layout board');
        await openCanvas(page, slug, pageId);
        await drawText(page, 'Alpha', { x: 200, y: 140 });
        await drawText(page, 'Beta', { x: 520, y: 360 });

        const before = [await transformOf(page, 'Alpha'), await transformOf(page, 'Beta')];
        await page.getByTestId('canvas-tidy-up').click();
        await page.getByTestId('canvas-tidy-lr').click();
        await expect.poll(async () => [await transformOf(page, 'Alpha'), await transformOf(page, 'Beta')].join('|')).not.toBe(before.join('|'));
        // One undo puts both back. The canvas takes focus without a click (a click on it
        // changes the selection, which tldraw's undo takes back first).
        await expect(page.getByTestId('canvas-tidy-lr')).toBeHidden();
        await regionOf(page).locator('.tl-container').focus();
        await expect(regionOf(page).locator('.tl-container')).toBeFocused();
        await page.keyboard.press('Control+z');
        await expect.poll(async () => [await transformOf(page, 'Alpha'), await transformOf(page, 'Beta')].join('|')).toBe(before.join('|'));
        // Nothing selected, so Export takes the whole canvas (the undo gave the last shape its selection back).
        await page.keyboard.press('Escape');

        // SVG, light: a file named after the canvas, holding the shapes' text.
        await page.getByTestId('canvas-export').click();
        const svgDownload = page.waitForEvent('download');
        await page.getByTestId('canvas-export-svg-light').click();
        const svg = await svgDownload;
        expect(svg.suggestedFilename()).toBe('layout-board.svg');
        const svgText = await readFile((await svg.path())!, 'utf8');
        expect(svgText).toMatch(/^<svg/);
        expect(svgText).toContain('Alpha');
        expect(svgText).toContain('Beta');

        // PNG, dark.
        await page.getByTestId('canvas-export').click();
        const pngDownload = page.waitForEvent('download');
        await page.getByTestId('canvas-export-png-dark').click();
        const png = await pngDownload;
        expect(png.suggestedFilename()).toBe('layout-board.png');
        const bytes = await readFile((await png.path())!);
        expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
    });

    test('save a version, compare it after a change, and restore it through the undo toast', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const pageId = await createCanvas(page, slug, 'Release board');
        await openCanvas(page, slug, pageId);
        await drawText(page, 'Kickoff', { x: 200, y: 140 });
        await expect.poll(() => storedTexts(page, slug, pageId), { timeout: 30_000 }).toContain('Kickoff');

        // Save a named version from the Versions page.
        await expect(page.getByTestId('page-versions-link')).toHaveAttribute('href', `/t/${slug}/pages/${pageId}/versions`);
        await expect(page.getByTestId('page-export-markdown')).toHaveCount(0);
        await page.goto(`/t/${slug}/pages/${pageId}/versions`);
        await page.getByTestId('page-versions-save').click();
        await page.getByRole('textbox', { name: 'Name' }).fill('Kickoff only');
        await page.getByRole('dialog').getByRole('button', { name: 'Save version' }).click();
        await expect(page.getByText(/Saved as version \d+\./)).toBeVisible({ timeout: 20_000 });
        await page.getByRole('button', { name: /Version \d+: Kickoff only/ }).click();
        await expect(page.getByTestId('canvas-version-preview').locator('.tl-shape').filter({ hasText: 'Kickoff' })).toHaveCount(1, { timeout: 30_000 });

        // Add a shape.
        await openCanvas(page, slug, pageId);
        await drawText(page, 'Launch', { x: 520, y: 360 });
        await expect.poll(() => storedTexts(page, slug, pageId), { timeout: 30_000 }).toContain('Launch');

        // Compare: the drawing and the list of changes name the added shape.
        await page.goto(`/t/${slug}/pages/${pageId}/versions`);
        await page.getByRole('button', { name: /Version \d+: Kickoff only/ }).click();
        await page.getByTestId('page-versions-compare').click();
        const compare = page.getByTestId('canvas-version-compare');
        await expect(compare).toBeVisible({ timeout: 30_000 });
        await expect(compare.getByTestId('canvas-diff-row').filter({ hasText: 'Launch' })).toHaveAttribute('data-diff', 'added');
        await page.getByRole('button', { name: 'Close comparison' }).click();

        // Restore: held by the undo toast, then sent when its window closes.
        await page.getByRole('button', { name: /Version \d+: Kickoff only/ }).click();
        await page.getByTestId('page-version-restore').click();
        await expect(page.getByText(/Restoring version \d+/)).toBeVisible();
        await expect(page.getByText(/Restored version \d+\. What the page held before is version \d+\./)).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole('button', { name: /Before a restore/ }).first()).toBeVisible();

        // The canvas holds the saved shapes again.
        await openCanvas(page, slug, pageId);
        await expect(regionOf(page).locator('.tl-shape').filter({ hasText: 'Kickoff' })).toHaveCount(1);
        await expect(regionOf(page).locator('.tl-shape').filter({ hasText: 'Launch' })).toHaveCount(0);
    });
});
