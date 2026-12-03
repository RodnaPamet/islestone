/**
 * Versions and export of a page, end to end (sub-phase 4.1e; docs/pages.md,
 * "Versions" and "Export and print"; owner decisions 348 to 350 and 365): on
 * an isolated workspace, the owner writes a page, saves a named version from
 * the Versions page, writes more, compares the saved version with the current
 * content, restores it through the undo toast and finds the page holding the
 * saved text again, with what it held before kept as a version. A second
 * test: the header's "Download Markdown" link answers the page as Markdown,
 * and the print view shows the page's title and text with no shell.
 *
 * Written fresh for Islestone.
 */
import type { Page } from '@playwright/test';

import { expect, test } from './fixtures';

const editorOf = (page: Page) => page.getByTestId('page-editor-content');

async function createPage(page: Page, slug: string, title: string): Promise<string> {
    const created = await page.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title } });
    expect(created.status()).toBe(201);
    return ((await created.json()) as { id: string }).id;
}

async function openPage(page: Page, slug: string, pageId: string) {
    await page.goto(`/t/${slug}/pages/${pageId}`);
    await expect(page.getByTestId('page-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
    await expect(editorOf(page)).toBeVisible();
}

/**
 * Types at the end of the page, slowly enough to stay under the awareness rate cap (decision 362):
 * at Playwright's default speed the cap closes the connection and text is lost (issue #148).
 */
async function typeAtEnd(page: Page, text: string) {
    await editorOf(page).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(text, { delay: 40 });
}

/** Waits until the page's stored content (its Markdown export) holds `text`. */
async function waitForStored(page: Page, slug: string, pageId: string, text: string) {
    await expect
        .poll(
            async () => {
                const r = await page.request.get(`/api/t/${slug}/pages/${pageId}/export?format=md`);
                return r.ok() ? await r.text() : `status ${r.status()}`;
            },
            { timeout: 30_000 },
        )
        .toContain(text);
}

/**
 * The page's Versions page: the header's link is checked by its `href`, then opened by its address,
 * because a link out of a page's view never finishes navigating (issue #147, on main too).
 */
async function openVersions(page: Page, slug: string, pageId: string) {
    const link = page.getByTestId('page-versions-link');
    await expect(link).toHaveAttribute('href', `/t/${slug}/pages/${pageId}/versions`);
    await page.goto(`/t/${slug}/pages/${pageId}/versions`);
    await expect(page.getByTestId('page-header-title')).toHaveText(/^Versions of /);
}

test.describe('page versions and export', () => {
    test('save a version, compare it with the current content, and restore it through the undo toast', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(150_000);
        const slug = isolatedTenant.tenantSlug;
        const pageId = await createPage(page, slug, 'Launch plan');

        await openPage(page, slug, pageId);
        await typeAtEnd(page, 'First draft of the plan.');
        await expect(editorOf(page)).toContainText('First draft of the plan.');
        await waitForStored(page, slug, pageId, 'First draft of the plan.');

        // Save a named version.
        await openVersions(page, slug, pageId);
        await page.getByTestId('page-versions-save').click();
        await page.getByRole('textbox', { name: 'Name' }).fill('Draft one');
        await page.getByRole('dialog').getByRole('button', { name: 'Save version' }).click();
        await expect(page.getByText(/Saved as version \d+\./)).toBeVisible({ timeout: 20_000 });
        const savedRow = page.getByRole('button', { name: /Version \d+: Draft one/ });
        await expect(savedRow).toBeVisible();
        await savedRow.click();
        await expect(page.getByTestId('page-version-content')).toContainText('First draft of the plan.');

        // Write more.
        await openPage(page, slug, pageId);
        await typeAtEnd(page, ' Second paragraph added later.');
        await expect(editorOf(page)).toContainText('Second paragraph added later.');
        await waitForStored(page, slug, pageId, 'Second paragraph added later.');

        // Compare the saved version with the current content.
        await openVersions(page, slug, pageId);
        await page.getByRole('button', { name: /Version \d+: Draft one/ }).click();
        await page.getByTestId('page-versions-compare').click();
        const diff = page.getByTestId('version-diff-body');
        await expect(diff).toBeVisible({ timeout: 20_000 });
        await expect(diff.getByTestId('version-diff-added')).toContainText('Second paragraph added later.');
        await page.getByRole('button', { name: 'Close comparison' }).click();

        // Restore: held by the undo toast, then sent when its window closes.
        await page.getByRole('button', { name: /Version \d+: Draft one/ }).click();
        await page.getByTestId('page-version-restore').click();
        await expect(page.getByText(/Restoring version \d+/)).toBeVisible();
        await expect(page.getByText(/Restored version \d+\. What the page held before is version \d+\./)).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole('button', { name: /Before a restore/ }).first()).toBeVisible();

        // The page holds the saved text again.
        await openPage(page, slug, pageId);
        await expect(editorOf(page)).toContainText('First draft of the plan.');
        await expect(editorOf(page)).not.toContainText('Second paragraph added later.');
    });

    test('the Markdown export and the print view', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(120_000);
        const slug = isolatedTenant.tenantSlug;
        const pageId = await createPage(page, slug, 'Runbook');

        await openPage(page, slug, pageId);
        await typeAtEnd(page, 'Check the backups every Monday.');
        await expect(editorOf(page)).toContainText('Check the backups every Monday.');
        await waitForStored(page, slug, pageId, 'Check the backups every Monday.');

        const answer = await page.request.get(`/api/t/${slug}/pages/${pageId}/export?format=md`);
        expect(answer.headers()['content-type']).toContain('text/markdown');
        expect(answer.headers()['content-disposition']).toContain('attachment');
        expect(await answer.text()).toMatch(/^# Runbook\n/);

        // The header link names the same export.
        await openPage(page, slug, pageId);
        await expect(page.getByTestId('sidebar-collapse-toggle')).toBeVisible();
        await expect(page.getByTestId('page-export-markdown')).toHaveAttribute('href', `/api/t/${slug}/pages/${pageId}/export?format=md`);

        await page.goto(`/t/${slug}/pages/${pageId}/print`);
        await expect(page.getByTestId('page-print-title')).toHaveText('Runbook');
        await expect(page.getByTestId('page-print-content')).toContainText('Check the backups every Monday.');
        // No application shell around the print view.
        await expect(page.getByTestId('sidebar-collapse-toggle')).toHaveCount(0);
    });
});
