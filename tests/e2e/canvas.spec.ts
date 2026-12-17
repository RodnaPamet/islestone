/**
 * A canvas end to end (sub-phases 4.2a and 4.2b; `docs/canvas.md`), on an
 * isolated workspace: create a canvas from the workspace's tree and land on
 * it; on a canvas made through the API (a case of its own, so each fits the
 * default budget under four workers: issue #220, decision 695), see the
 * editor load on demand and draw on it; then two people on one
 * canvas see each other's shapes and each other in "Here now", and what they
 * drew is there after a reload; a shape takes a list three deep and keeps it.
 *
 * Outbound requests (decisions 382 and 383): every request the canvas page
 * makes is recorded, and any host but the app's own fails the spec, so a
 * font, an icon, a translation or a bookmark fetched from tldraw's CDN or
 * anywhere else is caught. The editor's assets come from `/canvas-assets/`.
 *
 * The tracking request: over plain http tldraw counts the page as
 * development and sends nothing, so the spec cannot watch the browser refuse
 * it. It checks the two halves instead: the URL tldraw 3.15.6 sends is still
 * the one the CSP sink counts (`LicenseManager`'s chunk carries it, read as a
 * string, so a tldraw change to it is noticed), and the page's own
 * Content-Security-Policy makes the browser refuse that URL (a `fetch` from
 * the page fails with a `connect-src` violation).
 *
 * No assertion on the watermark (decision 385): it is tldraw's, and review
 * holds it.
 */
import type { APIRequestContext, Browser, Page } from '@playwright/test';

import { createIsolatedTenant, signInAs, waitForHydration } from './e2e-utils';
import { expect, test } from './fixtures';

const TRACKING_URL = 'https://cdn.tldraw.com/3.15.6/watermarks/watermark-track.svg';

const regionOf = (page: Page) => page.getByRole('region', { name: 'Canvas', exact: true });

/** Double-click an empty spot, type `text` into the new text shape, and leave it. */
async function drawText(page: Page, text: string, at = { x: 220, y: 160 }) {
    await regionOf(page).locator('.tl-canvas').dblclick({ position: at });
    await page.keyboard.type(text);
    await page.keyboard.press('Escape');
    await expect(regionOf(page).locator('.tl-shape').filter({ hasText: text })).toHaveCount(1);
}

async function invitedMember(browser: Browser, owner: Page, slug: string, request: APIRequestContext) {
    const person = await createIsolatedTenant({ request, namePrefix: 'canvas-member' });
    const invite = await owner.request.post(`/api/t/${slug}/admin/invites`, { data: { email: person.ownerEmail, role: 'MEMBER' } });
    expect(invite.status()).toBe(201);
    const invitePath = new URL(((await invite.json()) as { url: string }).url, 'http://127.0.0.1').pathname;
    const context = await browser.newContext();
    const page = await context.newPage();
    await signInAs(page, person);
    await page.goto(invitePath);
    await waitForHydration(page, 'main');
    await page.getByRole('button', { name: /Accept invitation/i }).click();
    await page.waitForURL(`**/t/${slug}/my-work`, { timeout: 60_000 });
    return { person, context, page };
}

test.describe('canvas', () => {
    test("a canvas is created from the workspace's tree and opens", async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;

        await page.goto(`/t/${slug}/pages`);
        const main = page.getByRole('main');
        await main.getByRole('button', { name: 'Canvas', exact: true }).click();
        const create = page.getByRole('dialog', { name: 'New canvas', exact: true });
        await create.getByLabel(/Title/).fill('Planning board');
        const created = page.waitForResponse((r) => r.url().endsWith('/pages') && r.request().method() === 'POST');
        await create.getByRole('button', { name: 'Create canvas', exact: true }).click();
        const createdResponse = await created;
        expect(createdResponse.status()).toBe(201);
        const canvas = (await createdResponse.json()) as { id: string; kind: string };
        expect(canvas.kind).toBe('CANVAS');
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/pages/${canvas.id}$`));
        await expect(page.getByRole('heading', { level: 1, name: 'Planning board' })).toBeVisible();
    });

    test('a canvas takes a shape, and its page asks only the app for anything', async ({ authedPage: page, isolatedTenant, baseURL }) => {
        const slug = isolatedTenant.tenantSlug;
        const appOrigin = new URL(baseURL ?? 'http://127.0.0.1:3100').origin;
        const made = await page.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title: 'Planning board', kind: 'CANVAS' } });
        expect(made.status()).toBe(201);
        const canvas = (await made.json()) as { id: string; kind: string };
        expect(canvas.kind).toBe('CANVAS');

        // Record every request the canvas page makes, from its first load.
        const outside: string[] = [];
        const scripts: string[] = [];
        // Requests still open for the editor's assets: scripts, styles, fonts,
        // images and anything under /canvas-assets/ (icons, translations). The
        // app's own reads, route prefetches and streams are left out: they recur
        // while the page is open, so the network never goes idle in CI and
        // `networkidle` (then a wait on every request) timed out.
        const pending = new Map<unknown, string>();
        const settledAt: { url: string; at: number }[] = [];
        let lastSettled = Date.now();
        const ASSET_TYPES = new Set(['script', 'stylesheet', 'font', 'image']);
        const assetRequest = (url: string, type: string) => {
            const parsed = new URL(url);
            if (parsed.origin !== appOrigin || parsed.searchParams.has('_rsc')) return false;
            return ASSET_TYPES.has(type) || parsed.pathname.startsWith('/canvas-assets/');
        };
        page.on('request', (request) => {
            const url = request.url();
            if (url.startsWith('data:') || url.startsWith('blob:')) return;
            if (new URL(url).origin !== appOrigin) outside.push(url);
            if (request.resourceType() === 'script') scripts.push(url);
            if (assetRequest(url, request.resourceType())) pending.set(request, url);
        });
        const settle = (request: unknown) => {
            const url = pending.get(request);
            if (url === undefined) return;
            pending.delete(request);
            lastSettled = Date.now();
            settledAt.push({ url, at: lastSettled });
        };
        // The icon sprite and the translations, which `scripts/canvas-assets.mjs`
        // copies into public/canvas-assets/, are served: a missing copy is named
        // here, not as a hang. (Embed icons are not copied, embeds being off, so
        // their requests may 404.)
        const missingAssets: string[] = [];
        const COPIED = /^\/canvas-assets\/[^/]+\/(icons|translations)\//;
        page.on('response', (response) => {
            const url = new URL(response.url());
            if (url.origin === appOrigin && COPIED.test(url.pathname) && response.status() >= 400) {
                missingAssets.push(`${response.status()} ${url.pathname}`);
            }
        });
        page.on('requestfinished', settle);
        page.on('requestfailed', settle);
        await page.goto(`/t/${slug}/pages/${canvas.id}`);
        await expect(page.getByRole('heading', { level: 1, name: 'Planning board' })).toBeVisible();

        // The editor, loaded on demand once the document synced, empty and editable.
        const region = page.getByRole('region', { name: 'Canvas', exact: true });
        await expect(page.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
        await expect(region.locator('.tl-container')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId('canvas-body-status')).toHaveCount(0);
        await expect(region.locator('.tl-shape')).toHaveCount(0);
        // A double click makes a text shape.
        await drawText(page, 'First note');
        await expect(region.locator('.tl-shape')).toHaveCount(1);
        // Its assets are the app's own copies.
        await expect.poll(() => scripts.length).toBeGreaterThan(0);
        // Every asset request has finished, and none has started for a second.
        const deadline = Date.now() + 20_000;
        while (!(pending.size === 0 && Date.now() - lastSettled >= 1_000)) {
            if (Date.now() > deadline) {
                const recent = settledAt.filter((s) => s.at > Date.now() - 5_000).map((s) => s.url);
                // A 404's page left unread by tldraw (its translations fetch reads no
                // body that is not ok) keeps Chrome's request open, so a missing
                // copy shows here as pending: name the misses beside it.
                throw new Error(
                    `asset requests did not settle: pending ${JSON.stringify([...pending.values()])}, finished in the last 5 s ${JSON.stringify(recent)}, answered >= 400 ${JSON.stringify(missingAssets)}`,
                );
            }
            await page.waitForTimeout(100);
        }
        expect(outside).toEqual([]);
        expect(missingAssets).toEqual([]);

        // The tracking URL is the one the CSP sink counts, and the page's CSP refuses it.
        let carried = false;
        for (const src of new Set(scripts)) {
            const body = await (await page.request.get(src)).text();
            if (body.includes('tl-watermark_SEE-LICENSE')) carried = body.includes('/watermarks/watermark-track.svg') && /["'`]https:\/\/cdn\.tldraw\.com["'`/]/.test(body);
        }
        expect(carried).toBe(true);
        const refused = await page.evaluate(async (url) => {
            const violation = new Promise<string>((resolve) => {
                document.addEventListener('securitypolicyviolation', (e) => resolve(e.effectiveDirective), { once: true });
            });
            const fetched = await fetch(url).then(
                () => 'fetched',
                () => 'refused',
            );
            return { fetched, directive: await Promise.race([violation, new Promise<string>((r) => setTimeout(() => r('none'), 5_000))]) };
        }, TRACKING_URL);
        expect(refused).toEqual({ fetched: 'refused', directive: 'connect-src' });
    });

    test('two people on one canvas see each other\'s shapes and each other, and the drawing is kept', async ({ authedPage: owner, isolatedTenant, browser, request }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const created = await owner.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title: 'Shared board', kind: 'CANVAS' } });
        expect(created.status()).toBe(201);
        const pageId = ((await created.json()) as { id: string }).id;
        const member = await invitedMember(browser, owner, slug, request);
        try {
            for (const p of [owner, member.page]) {
                await p.goto(`/t/${slug}/pages/${pageId}`);
                await expect(p.getByTestId('canvas-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
                await expect(regionOf(p).locator('.tl-container')).toBeVisible({ timeout: 30_000 });
            }
            const hereNow = (p: Page) => p.getByRole('main').getByRole('group', { name: 'Here now' });

            await test.step('each sees the other in Here now', async () => {
                await expect(hereNow(member.page).getByRole('img', { name: isolatedTenant.ownerName, exact: true })).toBeVisible({ timeout: 30_000 });
                await expect(hereNow(owner).getByRole('img', { name: member.person.ownerName, exact: true })).toBeVisible({ timeout: 30_000 });
            });

            await test.step('a shape each draws reaches the other', async () => {
                await drawText(owner, 'From the owner', { x: 200, y: 140 });
                await expect(regionOf(member.page).locator('.tl-shape').filter({ hasText: 'From the owner' })).toHaveCount(1, { timeout: 15_000 });
                await drawText(member.page, 'From the member', { x: 420, y: 300 });
                await expect(regionOf(owner).locator('.tl-shape').filter({ hasText: 'From the member' })).toHaveCount(1, { timeout: 15_000 });
            });

            await test.step('the drawing is stored: a reload shows both shapes', async () => {
                // The store debounces (at most ten seconds).
                await expect(async () => {
                    await owner.reload();
                    await expect(regionOf(owner).locator('.tl-shape')).toHaveCount(2, { timeout: 10_000 });
                }).toPass({ timeout: 45_000 });
                await expect(regionOf(owner).locator('.tl-shape').filter({ hasText: 'From the member' })).toHaveCount(1);
            });

            await test.step('the member leaving takes them out of Here now', async () => {
                await member.page.goto(`/t/${slug}/my-work`);
                await expect(hereNow(owner)).toHaveCount(0, { timeout: 30_000 });
            });
        } finally {
            await member.context.close();
        }
    });

    test('a shape takes a list three deep and keeps it (decision 505)', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(120_000);
        const slug = isolatedTenant.tenantSlug;
        const created = await page.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title: 'Lists', kind: 'CANVAS' } });
        expect(created.status()).toBe(201);
        const pageId = ((await created.json()) as { id: string }).id;
        await page.goto(`/t/${slug}/pages/${pageId}`);
        await expect(regionOf(page).locator('.tl-container')).toBeVisible({ timeout: 30_000 });

        // "- " starts a bullet list; Tab nests an item, and no deeper than three lists.
        await regionOf(page).locator('.tl-canvas').dblclick({ position: { x: 220, y: 160 } });
        await page.keyboard.type('- one');
        for (const word of ['two', 'three', 'four']) {
            await page.keyboard.press('Enter');
            await page.keyboard.press('Tab');
            await page.keyboard.type(word);
        }
        await page.keyboard.press('Escape');
        const shape = regionOf(page).locator('.tl-shape').filter({ hasText: 'four' });
        const checkLists = async () => {
            await expect(shape).toHaveCount(1, { timeout: 10_000 });
            await expect(shape.locator('ul ul ul li')).toHaveText(['three', 'four']);
            await expect(shape.locator('ul ul ul ul')).toHaveCount(0);
        };
        await checkLists();
        await expect(page.getByTestId('canvas-body-status')).toHaveCount(0);
        // Stored: a reload shows the same lists (the store debounces, at most ten seconds).
        await expect(async () => {
            await page.reload();
            await checkLists();
        }).toPass({ timeout: 45_000 });
    });

    test('a viewer opens a canvas read only', async ({ authedPage: owner, isolatedTenant, browser, request }) => {
        test.setTimeout(120_000);
        const slug = isolatedTenant.tenantSlug;
        const created = await owner.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title: 'Look only', kind: 'CANVAS' } });
        expect(created.status()).toBe(201);
        const pageId = ((await created.json()) as { id: string }).id;
        await owner.goto(`/t/${slug}/pages/${pageId}`);
        await expect(regionOf(owner).locator('.tl-container')).toBeVisible({ timeout: 30_000 });
        await drawText(owner, 'Shown to the viewer');
        const person = await createIsolatedTenant({ request, namePrefix: 'canvas-viewer' });
        const invite = await owner.request.post(`/api/t/${slug}/admin/invites`, { data: { email: person.ownerEmail, role: 'VIEWER' } });
        expect(invite.status()).toBe(201);
        const invitePath = new URL(((await invite.json()) as { url: string }).url, 'http://127.0.0.1').pathname;
        const context = await browser.newContext();
        try {
            const viewer = await context.newPage();
            await signInAs(viewer, person);
            await viewer.goto(invitePath);
            await waitForHydration(viewer, 'main');
            await viewer.getByRole('button', { name: /Accept invitation/i }).click();
            await viewer.waitForURL(`**/t/${slug}/my-work`, { timeout: 60_000 });
            await expect(async () => {
                await viewer.goto(`/t/${slug}/pages/${pageId}`);
                await expect(regionOf(viewer).locator('.tl-shape').filter({ hasText: 'Shown to the viewer' })).toHaveCount(1, { timeout: 10_000 });
            }).toPass({ timeout: 45_000 });
            await expect(viewer.getByTestId('canvas-body-status').getByText('Read only: you can see this canvas, not change it.', { exact: true })).toBeVisible();
            // A double click on a read-only canvas makes nothing.
            await regionOf(viewer).locator('.tl-canvas').dblclick({ position: { x: 420, y: 300 } });
            await viewer.keyboard.type('x');
            await viewer.keyboard.press('Escape');
            await expect(regionOf(viewer).locator('.tl-shape')).toHaveCount(1);
        } finally {
            await context.close();
        }
    });
});
