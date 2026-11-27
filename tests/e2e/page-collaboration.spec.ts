/**
 * Editing a page together, end to end (sub-phase 4.1b; docs/collaboration.md;
 * ADR 0015 §9; H4's lines for 4.1): on an isolated workspace, its owner and
 * an invited member open one page in two browser contexts; what each types
 * reaches the other, a reload shows what was stored, the slash menu inserts
 * a block, the other person's caret is named; then the owner deletes the
 * page and the member's open editor says it can no longer open it (the
 * `page` notice through Redis).
 *
 * The member registers a workspace of their own and accepts an invitation,
 * in a context of their own (the pattern of reviews.spec.ts). Written fresh
 * for Islestone.
 */
import type { APIRequestContext, Browser, Page } from '@playwright/test';

import { createIsolatedTenant, signInAs, waitForHydration } from './e2e-utils';
import { expect, test } from './fixtures';

async function invitedMember(browser: Browser, owner: Page, slug: string, request: APIRequestContext) {
    const person = await createIsolatedTenant({ request, namePrefix: 'page-collab-member' });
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

const editorOf = (page: Page) => page.getByTestId('page-editor-content');

test.describe('editing a page together', () => {
    test('two people edit one page, see each other, keep it across a reload, and lose it when it is deleted', async ({ authedPage: owner, isolatedTenant, browser, request }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const created = await owner.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title: 'Release plan' } });
        expect(created.status()).toBe(201);
        const pageId = ((await created.json()) as { id: string }).id;
        const member = await invitedMember(browser, owner, slug, request);
        try {
            await owner.goto(`/t/${slug}/pages/${pageId}`);
            await member.page.goto(`/t/${slug}/pages/${pageId}`);
            for (const p of [owner, member.page]) {
                await expect(editorOf(p)).toBeVisible({ timeout: 30_000 });
                await expect(p.getByTestId('page-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
                await expect(p.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
            }

            // What the owner types reaches the member, and back.
            await editorOf(owner).click();
            await owner.keyboard.type('Ship on Friday.');
            await expect(editorOf(member.page)).toContainText('Ship on Friday.', { timeout: 15_000 });
            await editorOf(member.page).click();
            await member.page.keyboard.press('End');
            await member.page.keyboard.press('Enter');
            await member.page.keyboard.type('Freeze on Thursday.');
            await expect(editorOf(owner)).toContainText('Freeze on Thursday.', { timeout: 15_000 });

            // The member's caret is named, as the server read their name.
            await expect(owner.locator('.collaboration-carets__label', { hasText: member.person.ownerName })).toBeVisible({ timeout: 15_000 });

            // The slash menu inserts a block.
            await owner.keyboard.press('Enter');
            await owner.keyboard.type('/head');
            const menu = owner.getByTestId('page-editor-slash-menu');
            await expect(menu.getByRole('option', { name: 'Heading 2' })).toBeVisible();
            await owner.keyboard.press('ArrowDown');
            await owner.keyboard.press('Enter');
            await owner.keyboard.type('Risks');
            await expect(editorOf(member.page).locator('h2', { hasText: 'Risks' })).toBeVisible({ timeout: 15_000 });

            // Stored: a reload shows it all (the store debounces, at most ten seconds).
            await owner.waitForTimeout(3_000);
            await owner.reload();
            await expect(editorOf(owner)).toContainText('Freeze on Thursday.', { timeout: 30_000 });
            await expect(editorOf(owner).locator('h2', { hasText: 'Risks' })).toBeVisible();

            // The owner deletes the page: the member's open editor closes at once.
            expect((await owner.request.delete(`/api/t/${slug}/pages/${pageId}`)).status()).toBe(200);
            await expect(member.page.getByTestId('page-body-status')).toHaveText(/can no longer open this page/, { timeout: 15_000 });
            await expect(editorOf(member.page)).toBeHidden();
        } finally {
            await member.context.close();
        }
    });
});
