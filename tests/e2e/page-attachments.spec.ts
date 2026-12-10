/**
 * Attachments on pages, end to end (sub-phase 4.4c; docs/porting/maps/4.4.md,
 * "Attachments on items, comments and pages"; decisions 456 and 457), on an
 * isolated workspace:
 *
 *   - a page's Attachments section: a chosen file goes up through tus on the
 *     page's own route, is listed as "Checking for malware…" and held by the
 *     server as the page's listed attachment; its removal goes through the
 *     undo toast;
 *   - an image chosen with the toolbar's "Insert image": uploaded as an
 *     embedded attachment, its node placed in the page by the attachment's id
 *     and shown as "Checking this image for malware…", kept across a reload,
 *     and never listed in the Attachments section;
 *   - a canvas has the same Attachments section.
 *
 * The E2E server runs the local store and the in-process scanner but no
 * worker (playwright.config.ts), so a file stays "checking": an available
 * image's drawing, downloads, "Allow this file" and the re-check are covered
 * by the integration suite (tests/integration/page-attachments-api.test.ts).
 * Written fresh for Islestone.
 */
import type { APIRequestContext } from '@playwright/test';

import { expect, test } from './fixtures';

type Listed = { attachments: Array<{ id: string; fileName: string; state: string }>; embedded: Array<{ id: string; state: string }> };

async function newPage(api: APIRequestContext, slug: string, title: string, kind?: 'CANVAS') {
    const created = await api.post(`/api/t/${slug}/pages`, { data: { projectId: null, title, ...(kind ? { kind } : {}) } });
    expect(created.status()).toBe(201);
    return ((await created.json()) as { id: string }).id;
}

async function filesOf(api: APIRequestContext, slug: string, pageId: string) {
    const res = await api.get(`/api/t/${slug}/pages/${pageId}/attachments`);
    expect(res.status()).toBe(200);
    return (await res.json()) as Listed;
}

const PLAN = { name: 'site-plan.txt', mimeType: 'text/plain', buffer: Buffer.from('The site plan, revision three.\n') };
// A one-pixel PNG.
const PIXEL = {
    name: 'pixel.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==', 'base64'),
};

test.describe('attachments on pages', () => {
    test("a file attached to a page, listed as checking, removed through the undo toast", async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const pageId = await newPage(page.request, slug, 'Site visit');
        await page.goto(`/t/${slug}/pages/${pageId}`);
        const section = page.getByRole('main').getByTestId('page-attachments');
        await expect(section.getByText('No files attached. Choose files or drop them here.')).toBeVisible({ timeout: 30_000 });

        const created = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/t/${slug}/pages/${pageId}/uploads` && r.request().method() === 'POST');
        const sent = page.waitForResponse((r) => new URL(r.url()).pathname.startsWith(`/api/t/${slug}/pages/${pageId}/uploads/`) && r.request().method() === 'PATCH');
        await section.locator('input[type="file"]').setInputFiles(PLAN);
        expect((await created).status()).toBe(201);
        expect((await sent).status()).toBe(204);

        const list = section.getByRole('list', { name: 'Attachments' });
        await expect(list.getByText(PLAN.name)).toBeVisible();
        await expect(list.getByText('Checking for malware…')).toBeVisible();
        await expect(list.getByRole('link', { name: `Download ${PLAN.name}` })).toHaveCount(0);
        const stored = await filesOf(page.request, slug, pageId);
        expect(stored.attachments).toEqual([expect.objectContaining({ fileName: PLAN.name, state: 'checking' })]);
        expect(stored.embedded).toEqual([]);

        // Remove, then Undo: nothing is sent.
        let deletes = 0;
        page.on('request', (r) => {
            if (r.method() === 'DELETE' && r.url().includes('/attachments/')) deletes += 1;
        });
        await list.getByRole('button', { name: `Remove ${PLAN.name}` }).click();
        await expect(page.getByText(`Removed ${PLAN.name}`)).toBeVisible();
        await page.getByRole('button', { name: 'Undo' }).click();
        await expect(section.getByRole('list', { name: 'Attachments' }).getByText(PLAN.name)).toBeVisible();
        expect(deletes).toBe(0);

        // Remove again and let the window close.
        const removed = page.waitForResponse((r) => r.url().includes(`/pages/${pageId}/attachments/`) && r.request().method() === 'DELETE', { timeout: 15_000 });
        await section.getByRole('list', { name: 'Attachments' }).getByRole('button', { name: `Remove ${PLAN.name}` }).click();
        expect((await removed).status()).toBe(200);
        await expect.poll(async () => (await filesOf(page.request, slug, pageId)).attachments.length).toBe(0);
    });

    test("an image placed in a page is an embedded attachment named by its id, and kept across a reload", async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(120_000);
        const slug = isolatedTenant.tenantSlug;
        const pageId = await newPage(page.request, slug, 'Photos');
        await page.goto(`/t/${slug}/pages/${pageId}`);
        const editor = page.getByTestId('page-editor-content');
        await expect(editor).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId('page-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
        await expect(page.getByRole('button', { name: 'Insert image' })).toBeVisible();
        await editor.click();
        await page.keyboard.type('The north wall.');

        const created = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/t/${slug}/pages/${pageId}/uploads` && r.request().method() === 'POST');
        const sent = page.waitForResponse((r) => new URL(r.url()).pathname.startsWith(`/api/t/${slug}/pages/${pageId}/uploads/`) && r.request().method() === 'PATCH');
        await page.getByTestId('page-image-input').setInputFiles(PIXEL);
        expect((await created).status()).toBe(201);
        const finished = await sent;
        expect(finished.status()).toBe(204);
        const attachmentId = finished.headers()['x-attachment-id'];
        expect(attachmentId).toBeTruthy();

        // The node names the attachment and nothing else; the file is still being checked.
        const figure = editor.locator('figure[data-page-image]');
        await expect(figure).toHaveCount(1, { timeout: 15_000 });
        await expect(figure.getByRole('status')).toHaveText('Checking this image for malware…');
        const stored = await filesOf(page.request, slug, pageId);
        expect(stored.embedded).toEqual([expect.objectContaining({ id: attachmentId, state: 'checking' })]);
        // An image is never a listed file.
        expect(stored.attachments).toEqual([]);

        // Stored by the collaboration server, and back after a reload.
        await expect
            .poll(
                async () => {
                    const res = await page.request.get(`/api/t/${slug}/pages/${pageId}/export?format=md`);
                    return res.ok() ? await res.text() : '';
                },
                { timeout: 30_000 },
            )
            .toContain('The north wall.');
        await page.reload();
        await expect(page.getByTestId('page-editor-content').locator('figure[data-page-image]')).toHaveCount(1, { timeout: 30_000 });
        await expect(page.getByTestId('page-editor-content')).toContainText('The north wall.');
    });

    test('a canvas has the Attachments section too', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const pageId = await newPage(page.request, slug, 'Wiring sketch', 'CANVAS');
        await page.goto(`/t/${slug}/pages/${pageId}`);
        const section = page.getByRole('main').getByTestId('page-attachments');
        await expect(section.locator('button', { hasText: 'Attach files' })).toBeVisible({ timeout: 30_000 });
        const sent = page.waitForResponse((r) => new URL(r.url()).pathname.startsWith(`/api/t/${slug}/pages/${pageId}/uploads/`) && r.request().method() === 'PATCH');
        await section.locator('input[type="file"]').setInputFiles(PLAN);
        expect((await sent).status()).toBe(204);
        await expect(section.getByRole('list', { name: 'Attachments' }).getByText(PLAN.name)).toBeVisible();
        expect((await filesOf(page.request, slug, pageId)).attachments).toHaveLength(1);
    });
});
