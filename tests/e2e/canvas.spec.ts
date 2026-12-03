/**
 * A canvas end to end (sub-phase 4.2a; `docs/canvas.md`), on an isolated
 * workspace: create a canvas from the workspace's tree, land on it, and see
 * the editor load on demand, empty and read only.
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
import { expect, test } from './fixtures';

const TRACKING_URL = 'https://cdn.tldraw.com/3.15.6/watermarks/watermark-track.svg';

test.describe('canvas', () => {
    test('a canvas opens empty and read only, and its page asks only the app for anything', async ({ authedPage: page, isolatedTenant, baseURL }) => {
        const slug = isolatedTenant.tenantSlug;
        const appOrigin = new URL(baseURL ?? 'http://127.0.0.1:3100').origin;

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

        // From here on, record every request the canvas page makes.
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
        await page.reload();
        await expect(page.getByRole('heading', { level: 1, name: 'Planning board' })).toBeVisible();

        // The editor, loaded on demand, empty and read only.
        const region = page.getByRole('region', { name: 'Canvas', exact: true });
        await expect(region.locator('.tl-container')).toBeVisible({ timeout: 30_000 });
        const status = page.getByTestId('canvas-body-status');
        await expect(status.getByText('Read only: a canvas cannot be edited yet.', { exact: true })).toBeVisible();
        await expect(status.getByText('Read only. Open on a larger screen to edit.', { exact: true })).toBeHidden();
        await expect(region.locator('.tl-shape')).toHaveCount(0);
        // A double click on an editable canvas makes a text shape; on this one, nothing.
        await region.locator('.tl-canvas').dblclick({ position: { x: 200, y: 150 } });
        await page.keyboard.type('x');
        await page.keyboard.press('Escape');
        await expect(region.locator('.tl-shape')).toHaveCount(0);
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
});
