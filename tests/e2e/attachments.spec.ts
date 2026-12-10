/**
 * Attachments end to end (sub-phase 4.4b; docs/porting/maps/4.4.md, "The
 * upload path" and "Attachments on items, comments and pages"; decisions 453,
 * 456 and 460), on an isolated workspace:
 *
 *   - an item's page: a file chosen in "Attach files" goes up through tus
 *     (creation, then the bytes) and is listed as "Checking for malware…",
 *     and the server holds it as an attachment of the item;
 *   - removing it goes through the undo toast: Undo puts it back with nothing
 *     sent, a second removal is sent when the toast's window closes;
 *   - a comment posted with a file: the file is bound to the comment and
 *     listed under it.
 *
 * The E2E server runs the local store and the in-process scanner but no
 * worker (playwright.config.ts), so a file stays "checking": downloads and
 * previews of an available file are covered by the integration suite
 * (tests/integration/attachments-api.test.ts).
 */
import type { APIRequestContext } from '@playwright/test';

import { expect, test } from './fixtures';

async function seed(api: APIRequestContext, slug: string) {
    const base = `/api/t/${slug}`;
    const team = await api.post(`${base}/teams`, { data: { name: 'Files team' } });
    expect(team.status()).toBe(201);
    const teamId = ((await team.json()) as { id: string }).id;
    const project = await api.post(`${base}/projects`, { data: { teamId, name: 'Files', keyPrefix: 'FIL' } });
    expect(project.status()).toBe(201);
    const types = (await (await api.get(`${base}/work-item-types`)).json()) as Array<{ id: string }>;
    const item = await api.post(`${base}/work-items`, { data: { projectId: (await project.json()).id, typeId: types[0]!.id, title: 'Keep the drawings' } });
    expect(item.status()).toBe(201);
    return (await item.json()) as { id: string; key: string };
}

type Listed = { attachments: Array<{ id: string; fileName: string; state: string; commentId: string | null }> };

async function attachmentsOf(api: APIRequestContext, slug: string, itemId: string) {
    const res = await api.get(`/api/t/${slug}/work-items/${itemId}/attachments`);
    expect(res.status()).toBe(200);
    return ((await res.json()) as Listed).attachments;
}

const PLAN = { name: 'roof-plan.txt', mimeType: 'text/plain', buffer: Buffer.from('The roof plan, revision two.\n') };
const NOTES = { name: 'site-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Notes from the site visit.\n') };

test.describe('attachments', () => {
    test('a file attached to an item, checked, removed through the undo toast', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const item = await seed(page.request, slug);
        await page.goto(`/t/${slug}/work-items/${item.key}`);
        const main = page.getByRole('main');
        const section = main.getByRole('region', { name: /^Attachments/ });
        await expect(section.getByText('No files attached. Choose files or drop them here.')).toBeVisible();

        // Choose a file: tus creates the upload, then sends the bytes.
        const created = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/t/${slug}/uploads` && r.request().method() === 'POST');
        const sent = page.waitForResponse((r) => /\/uploads\/[^/]+$/.test(new URL(r.url()).pathname) && r.request().method() === 'PATCH');
        await section.locator('input[type="file"]').setInputFiles(PLAN);
        expect((await created).status()).toBe(201);
        expect((await sent).status()).toBe(204);

        const list = section.getByRole('list', { name: 'Attachments' });
        await expect(list.getByText(PLAN.name)).toBeVisible();
        await expect(list.getByText('Checking for malware…')).toBeVisible();
        // Not available yet: no download or preview.
        await expect(list.getByRole('link', { name: `Download ${PLAN.name}` })).toHaveCount(0);
        const stored = await attachmentsOf(page.request, slug, item.id);
        expect(stored).toEqual([expect.objectContaining({ fileName: PLAN.name, state: 'checking', commentId: null })]);

        // Remove, then Undo: nothing is sent and the file is back.
        let deletes = 0;
        page.on('request', (r) => {
            if (r.method() === 'DELETE' && r.url().includes('/attachments/')) deletes += 1;
        });
        await list.getByRole('button', { name: `Remove ${PLAN.name}` }).click();
        await expect(page.getByText(`Removed ${PLAN.name}`)).toBeVisible();
        await page.getByRole('button', { name: 'Undo' }).click();
        await expect(section.getByRole('list', { name: 'Attachments' }).getByText(PLAN.name)).toBeVisible();
        expect(deletes).toBe(0);
        expect(await attachmentsOf(page.request, slug, item.id)).toHaveLength(1);

        // Remove again and let the window close: the removal is sent.
        const removed = page.waitForResponse((r) => r.url().includes('/attachments/') && r.request().method() === 'DELETE', { timeout: 15_000 });
        await section.getByRole('list', { name: 'Attachments' }).getByRole('button', { name: `Remove ${PLAN.name}` }).click();
        expect((await removed).status()).toBe(200);
        await expect.poll(async () => (await attachmentsOf(page.request, slug, item.id)).length).toBe(0);
    });

    test('a comment posted with a file lists it under the comment', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const item = await seed(page.request, slug);
        await page.goto(`/t/${slug}/work-items/${item.key}`);
        const main = page.getByRole('main');
        await main.getByRole('tab', { name: /Comments/ }).click();
        await main.getByRole('button', { name: 'New comment' }).click();
        const composer = main.getByRole('textbox', { name: 'New comment' });
        await expect(composer).toBeVisible({ timeout: 15_000 });
        await composer.click();
        await page.keyboard.type('The notes from Tuesday.');

        const sent = page.waitForResponse((r) => /\/uploads\/[^/]+$/.test(new URL(r.url()).pathname) && r.request().method() === 'PATCH');
        // The composer's own file input sits beside its Comment button.
        const post = main.getByRole('button', { name: 'Comment', exact: true });
        await post.locator('xpath=..').locator('input[type="file"]').setInputFiles(NOTES);
        expect((await sent).status()).toBe(204);

        const commented = page.waitForResponse((r) => r.url().endsWith('/comments') && r.request().method() === 'POST');
        await expect(post).toBeEnabled();
        await post.click();
        const response = await commented;
        expect(response.status()).toBe(201);
        expect((response.request().postDataJSON() as { uploadIds?: string[] }).uploadIds).toHaveLength(1);

        const files = main.getByRole('list', { name: /^Files attached to .+'s comment$/ });
        await expect(files.getByText(NOTES.name)).toBeVisible();
        // The server holds it as the comment's: under the comment, never in the item's own Attachments list.
        const comments = await page.request.get(`/api/t/${slug}/work-items/${item.id}/comments`);
        expect(comments.status()).toBe(200);
        const [comment] = ((await comments.json()) as { items: Array<{ id: string; attachments?: Listed['attachments'] }> }).items;
        expect(comment?.attachments).toEqual([expect.objectContaining({ fileName: NOTES.name, commentId: comment!.id })]);
        expect(await attachmentsOf(page.request, slug, item.id)).toEqual([]);
    });
});
