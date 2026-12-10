/**
 * Pages end to end (sub-phase 4.1a), each case on an isolated workspace.
 *
 *   1. From a project's page open its Pages, create a page and land on it,
 *      add a subpage from its header, rename it, see the breadcrumb lead back
 *      through the tree, expand the parent in the tree and move the subpage
 *      to the workspace's tree.
 *   2. Delete a page with a subpage through the undo toast and restore it
 *      from the Deleted list.
 *
 * Two cases, not one (issue #170): as one test it was some 45 actions over
 * six page loads plus the undo toast's five seconds, 15 s alone and past the
 * 30 s budget when four workers share the server. The second case makes its
 * pages through the API, so neither depends on the other.
 */
import type { Page } from '@playwright/test';

import { expect, test } from './fixtures';

/** A team and the project "Handbook" (HBK); the project's id. */
async function seedHandbook(page: Page, slug: string): Promise<string> {
    const base = `/api/t/${slug}`;
    const team = await page.request.post(`${base}/teams`, { data: { name: 'Docs team' } });
    expect(team.status()).toBe(201);
    const teamId = ((await team.json()) as { id: string }).id;
    const project = await page.request.post(`${base}/projects`, { data: { teamId, name: 'Handbook', keyPrefix: 'HBK' } });
    expect(project.status()).toBe(201);
    return ((await project.json()) as { id: string }).id;
}

test.describe('pages', () => {
    test("create, nest, rename and move pages in a project's tree", async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        await seedHandbook(page, slug);

        // From the project's page to its Pages, and a first page.
        await page.goto(`/t/${slug}/projects/HBK`);
        await page.getByRole('main').getByRole('link', { name: 'Pages', exact: true }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/projects/HBK/pages$`));
        const main = page.getByRole('main');
        await expect(main.getByText('No pages yet. Create the first one.')).toBeVisible();
        await main.getByRole('button', { name: 'Page', exact: true }).click();
        const create = page.getByRole('dialog', { name: 'New page', exact: true });
        await create.getByLabel(/Title/).fill('Onboarding');
        const created = page.waitForResponse((r) => r.url().endsWith('/pages') && r.request().method() === 'POST');
        await create.getByRole('button', { name: 'Create page', exact: true }).click();
        expect((await created).status()).toBe(201);
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/pages/[^/]+$`));
        await expect(page.getByRole('heading', { level: 1, name: 'Onboarding' })).toBeVisible();
        // 4.1b: the body is the editor, connected to the collaboration server.
        await expect(page.getByTestId('page-editor-content')).toBeVisible({ timeout: 30_000 });

        // A subpage from the header, then renamed from its own page.
        await page.getByRole('button', { name: 'New subpage', exact: true }).click();
        const sub = page.getByRole('dialog', { name: 'New subpage', exact: true });
        await sub.getByLabel(/Title/).fill('First week');
        const subCreated = page.waitForResponse((r) => r.url().endsWith('/pages') && r.request().method() === 'POST');
        await sub.getByRole('button', { name: 'Create page', exact: true }).click();
        const child = (await (await subCreated).json()) as { id: string };
        await expect(sub).toBeHidden();
        await expect(page.getByRole('main').getByRole('link', { name: 'First week', exact: true })).toBeVisible();
        await page.goto(`/t/${slug}/pages/${child.id}`);
        await page.getByRole('button', { name: 'Rename', exact: true }).click();
        const rename = page.getByRole('dialog', { name: 'Rename page', exact: true });
        await rename.getByLabel(/Title/).fill('The first week');
        const renamed = page.waitForResponse((r) => r.url().endsWith(`/pages/${child.id}`) && r.request().method() === 'PATCH');
        await rename.getByRole('button', { name: 'Rename page', exact: true }).click();
        expect((await renamed).status()).toBe(200);
        await expect(rename).toBeHidden();
        await expect(page.getByRole('heading', { level: 1, name: 'The first week' })).toBeVisible();

        // The breadcrumb names the tree, then the parent; in the tree the parent expands.
        const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
        await expect(crumbs.getByRole('link', { name: 'Handbook pages', exact: true })).toHaveAttribute('href', `/t/${slug}/projects/HBK/pages`);
        await expect(crumbs.getByRole('link', { name: 'Onboarding', exact: true })).toHaveAttribute('href', new RegExp(`/t/${slug}/pages/[^/]+$`));
        await page.goto(`/t/${slug}/projects/HBK/pages`);
        await page.getByRole('button', { name: 'Expand Onboarding (1 subpage)', exact: true }).click();
        await expect(page.getByRole('list', { name: 'Subpages of Onboarding', exact: true }).getByRole('link', { name: 'The first week', exact: true })).toBeVisible();

        // Move the subpage to the workspace's tree, at its top level.
        await page.getByRole('button', { name: 'Move The first week', exact: true }).click();
        const move = page.getByRole('dialog', { name: 'Move The first week', exact: true });
        await move.locator('#page-move-tree-input').click();
        await page.getByRole('option', { name: 'Workspace pages', exact: true }).click();
        const moved = page.waitForResponse((r) => r.url().endsWith(`/pages/${child.id}/move`) && r.request().method() === 'POST');
        await move.getByRole('button', { name: 'Move page', exact: true }).click();
        expect((await moved).status()).toBe(200);
        await page.goto(`/t/${slug}/pages`);
        await expect(page.getByRole('main').getByRole('link', { name: 'The first week', exact: true })).toBeVisible();
    });

    test('delete a page and its subpage through the undo toast, then restore it', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const projectId = await seedHandbook(page, slug);
        const parent = await page.request.post(`/api/t/${slug}/pages`, { data: { projectId, title: 'Onboarding' } });
        expect(parent.status()).toBe(201);
        const parentId = ((await parent.json()) as { id: string }).id;
        expect((await page.request.post(`/api/t/${slug}/pages`, { data: { projectId, parentId, title: 'First week' } })).status()).toBe(201);

        // The delete is sent when the toast's five seconds pass without an Undo.
        await page.goto(`/t/${slug}/projects/HBK/pages`);
        const deleted = page.waitForResponse((r) => /\/pages\/[^/]+$/.test(r.url()) && r.request().method() === 'DELETE', { timeout: 15_000 });
        await page.getByRole('button', { name: 'Delete Onboarding', exact: true }).click();
        await expect(page.getByText('Deleted Onboarding and the pages below it')).toBeVisible();
        expect((await deleted).status()).toBe(200);
        await expect(page.getByRole('main').getByText('No pages yet. Create the first one.')).toBeVisible();
        await page.getByRole('button', { name: 'Show deleted pages', exact: true }).click();
        const restored = page.waitForResponse((r) => r.url().endsWith('/restore') && r.request().method() === 'POST');
        await page.getByRole('button', { name: 'Restore Onboarding', exact: true }).click();
        expect((await restored).status()).toBe(200);
        await expect(page.getByRole('list', { name: 'Handbook pages', exact: true }).getByRole('link', { name: 'Onboarding', exact: true })).toBeVisible();
    });
});
