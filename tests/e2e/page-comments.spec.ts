/**
 * Comments on a page, end to end (sub-phase 4.1d; docs/pages.md, "Comments";
 * owner decisions 355 and 356): on an isolated workspace, the owner selects
 * text in a page and comments on it in the item-text editor; the quoted text
 * and its highlight show, nothing is written to the document; an invited
 * member opens the page, sees the conversation and replies; the owner, who
 * watches the page they made, has a `PAGE_COMMENTED` bell for the reply;
 * the reply reaches the owner's open panel without a reload (4.3b, owner
 * decision 487); the owner resolves the conversation and it folds away. A second test, one
 * person: a comment on the whole page, edited, and deleted through the undo
 * toast; and a comment whose text is then deleted reads "removed".
 *
 * The member registers a workspace of their own and accepts an invitation,
 * in a context of their own (the pattern of page-collaboration.spec.ts).
 * Written fresh for Islestone.
 */
import type { APIRequestContext, Browser, Page } from '@playwright/test';

import { createIsolatedTenant, signInAs, waitForHydration } from './e2e-utils';
import { expect, test } from './fixtures';

async function invitedMember(browser: Browser, owner: Page, slug: string, request: APIRequestContext) {
    const person = await createIsolatedTenant({ request, namePrefix: 'page-comments-member' });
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
const commentsOf = (page: Page) => page.getByTestId('page-comments');

async function openPage(page: Page, slug: string, pageId: string) {
    await page.goto(`/t/${slug}/pages/${pageId}`);
    await expect(page.getByTestId('page-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
    await expect(editorOf(page)).toBeVisible();
}

async function writeComment(page: Page, label: string, text: string, submit: string) {
    const box = page.getByRole('textbox', { name: label });
    await expect(box).toBeVisible({ timeout: 15_000 });
    await box.click();
    await page.keyboard.type(text);
    await commentsOf(page).getByRole('button', { name: submit, exact: true }).click();
}

test.describe('comments on a page', () => {
    test('a comment on selected text, a reply from another member, the bell, and resolving', async ({ authedPage: owner, isolatedTenant, browser, request }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const created = await owner.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title: 'Budget' } });
        expect(created.status()).toBe(201);
        const pageId = ((await created.json()) as { id: string }).id;
        const member = await invitedMember(browser, owner, slug, request);
        try {
            await openPage(owner, slug, pageId);
            await editorOf(owner).click();
            await owner.keyboard.type('The budget is final.');
            await owner.keyboard.press('Shift+Home');

            await commentsOf(owner).getByRole('button', { name: 'Comment on selection' }).click();
            await expect(commentsOf(owner).getByText('The budget is final.')).toBeVisible();
            await writeComment(owner, 'New comment', 'Is it signed off?', 'Comment');

            const conversation = commentsOf(owner).getByTestId('page-conversation');
            await expect(conversation).toHaveCount(1);
            await expect(conversation.getByTestId('page-comment-quote')).toHaveText('The budget is final.');
            await expect(conversation.getByText('Is it signed off?')).toBeVisible();
            // The anchor is a highlight drawn in the page, not part of what is stored.
            await expect(editorOf(owner).locator('.page-comment-anchor')).toHaveText('The budget is final.');

            // The member sees it and replies.
            await openPage(member.page, slug, pageId);
            const theirs = commentsOf(member.page).getByTestId('page-conversation');
            await expect(theirs.getByText('Is it signed off?')).toBeVisible({ timeout: 15_000 });
            await expect(theirs.getByTestId('page-comment-quote')).toHaveText('The budget is final.');
            await theirs.getByRole('button', { name: /^Reply to the comment by/ }).click();
            await writeComment(member.page, 'Reply', 'Yes, on Monday.', 'Reply');
            await expect(theirs.getByText('Yes, on Monday.')).toBeVisible();

            // The owner watches the page they made: the reply rings their bell.
            await expect
                .poll(async () => JSON.stringify(await (await owner.request.get(`/api/t/${slug}/notifications?view=all`)).json()), { timeout: 15_000 })
                .toContain('PAGE_COMMENTED');

            // The reply reaches the owner's open panel without a reload (4.3b,
            // decision 487); the owner resolves the conversation: it folds away.
            await expect(commentsOf(owner).getByText('Yes, on Monday.')).toBeVisible({ timeout: 15_000 });
            await commentsOf(owner).getByRole('button', { name: /^Resolve the conversation started by/ }).click();
            await expect(commentsOf(owner).getByRole('button', { name: 'Show resolved (1)' })).toBeVisible();
            await expect(commentsOf(owner).getByText('Is it signed off?')).toBeHidden();
            await expect(editorOf(owner).locator('.page-comment-anchor')).toHaveCount(0);
        } finally {
            await member.context.close();
        }
    });

    test('a whole-page comment edited and deleted through the undo toast, and a comment whose text was removed', async ({ authedPage: owner, isolatedTenant }) => {
        test.setTimeout(120_000);
        const slug = isolatedTenant.tenantSlug;
        const created = await owner.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title: 'Notes' } });
        expect(created.status()).toBe(201);
        const pageId = ((await created.json()) as { id: string }).id;
        await openPage(owner, slug, pageId);

        await commentsOf(owner).getByRole('button', { name: 'Comment on the whole page' }).click();
        await writeComment(owner, 'New comment', 'A first thought', 'Comment');
        const conversation = commentsOf(owner).getByTestId('page-conversation');
        await expect(conversation.getByText('On the whole page')).toBeVisible();
        await expect(conversation.getByText('A first thought')).toBeVisible();

        // Edited by its author.
        await conversation.getByRole('button', { name: /^Edit the comment by/ }).click();
        const editBox = owner.getByRole('textbox', { name: 'Edit comment' });
        await editBox.click();
        await owner.keyboard.press('End');
        await owner.keyboard.type(', revised');
        await conversation.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(conversation.getByText('A first thought, revised')).toBeVisible();
        await expect(conversation.getByText(/edited/)).toBeVisible();

        // Deleted through the undo toast: gone at once, and still gone after the window and a reload.
        await conversation.getByRole('button', { name: /^Delete the comment by/ }).click();
        await expect(owner.getByText('Comment deleted.')).toBeVisible();
        await expect(conversation).toHaveCount(0);
        await owner.waitForTimeout(6_000);
        await owner.reload();
        await expect(commentsOf(owner).getByText('No comments yet.')).toBeVisible({ timeout: 15_000 });

        // A comment on text that is then deleted stays, and says so.
        await editorOf(owner).click();
        await owner.keyboard.type('Remove me');
        await owner.keyboard.press('Shift+Home');
        await commentsOf(owner).getByRole('button', { name: 'Comment on selection' }).click();
        await writeComment(owner, 'New comment', 'Odd wording', 'Comment');
        await expect(commentsOf(owner).getByTestId('page-comment-quote')).toHaveText('Remove me');
        await editorOf(owner).click();
        await owner.keyboard.press('End');
        await owner.keyboard.press('Shift+Home');
        await owner.keyboard.press('Backspace');
        await expect(commentsOf(owner).getByTestId('page-comment-anchor-removed')).toHaveText('The text this comment was on was removed.');
        await expect(commentsOf(owner).getByText('Odd wording')).toBeVisible();
    });
});
