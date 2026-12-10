/**
 * "Here now" across two browsers (sub-phase 4.3c; owner decisions 433 to 436;
 * docs/collaboration.md, "Presence"). On an isolated workspace, its owner and
 * an invited member open one item: each sees the other in "Here now", named
 * with what they are doing (viewing, editing the description, writing a
 * comment), and the owner leaving takes them out of it. The same on a page,
 * where the row names who is here. And issue #148: a long text typed at full
 * speed into a page keeps every character across a reload.
 *
 * The member registers a workspace of their own and accepts an invitation,
 * in a context of their own (the pattern of page-collaboration.spec.ts). Each
 * test waits on content, never on `networkidle` (sockets and the change-notice
 * stream stay open). Written fresh for Islestone.
 */
import type { APIRequestContext, Browser, Page } from '@playwright/test';

import { createIsolatedTenant, signInAs, waitForHydration } from './e2e-utils';
import { expect, test } from './fixtures';

async function invitedMember(browser: Browser, owner: Page, slug: string, request: APIRequestContext) {
    const person = await createIsolatedTenant({ request, namePrefix: 'presence-member' });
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

const hereNow = (page: Page) => page.getByRole('main').getByRole('group', { name: 'Here now' });
const editorOf = (page: Page) => page.getByTestId('page-editor-content');

test.describe('Here now', () => {
    test('two people on one item see each other and what they are doing; leaving takes a person out', async ({ authedPage: owner, isolatedTenant, browser, request }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const base = `/api/t/${slug}`;
        const team = await owner.request.post(`${base}/teams`, { data: { name: 'Presence team' } });
        expect(team.status()).toBe(201);
        const project = await owner.request.post(`${base}/projects`, { data: { teamId: ((await team.json()) as { id: string }).id, name: 'Presence', keyPrefix: 'PRS' } });
        expect(project.status()).toBe(201);
        const types = (await (await owner.request.get(`${base}/work-item-types`)).json()) as Array<{ id: string }>;
        const made = await owner.request.post(`${base}/work-items`, {
            data: { projectId: ((await project.json()) as { id: string }).id, typeId: types[0]!.id, title: 'Plan the launch' },
        });
        expect(made.status(), await made.text()).toBe(201);
        const key = ((await made.json()) as { key: string }).key;
        const member = await invitedMember(browser, owner, slug, request);
        try {
            const ownerName = isolatedTenant.ownerName;
            const memberName = member.person.ownerName;
            for (const p of [owner, member.page]) {
                await p.goto(`/t/${slug}/work-items/${key}`);
                await waitForHydration(p, 'main');
                await expect(p.getByRole('heading', { level: 1, name: 'Plan the launch' })).toBeVisible();
            }

            await test.step('each sees the other viewing, and never themselves', async () => {
                await expect(hereNow(member.page).getByRole('img', { name: `${ownerName}: Viewing` })).toBeVisible({ timeout: 30_000 });
                await expect(hereNow(owner).getByRole('img', { name: `${memberName}: Viewing` })).toBeVisible({ timeout: 30_000 });
                await expect(hereNow(owner).getByRole('img', { name: new RegExp(`^${ownerName}`) })).toHaveCount(0);
            });

            await test.step('editing the description, then writing a comment, is shown to the other', async () => {
                await owner.getByRole('main').getByRole('button', { name: 'Edit description' }).click();
                await expect(hereNow(member.page).getByRole('img', { name: `${ownerName}: Editing the description` })).toBeVisible({ timeout: 15_000 });
                await member.page.getByRole('main').getByRole('tab', { name: /Comments/ }).click();
                // The composer's editor loads when a person starts writing (4.1g).
                await member.page.getByRole('main').getByRole('button', { name: 'New comment' }).click();
                const composer = member.page.getByRole('main').getByRole('textbox', { name: 'New comment' });
                await expect(composer).toBeVisible({ timeout: 15_000 });
                await composer.click();
                await member.page.keyboard.type('Thinking about it');
                await expect(hereNow(owner).getByRole('img', { name: `${memberName}: Writing a comment` })).toBeVisible({ timeout: 15_000 });
                // What they type never travels with presence.
                await expect(hereNow(owner)).not.toContainText('Thinking about it');
            });

            await test.step('the owner leaving takes them out of the member\'s Here now', async () => {
                await owner.goto(`/t/${slug}/my-work`);
                await expect(hereNow(member.page)).toHaveCount(0, { timeout: 30_000 });
            });
        } finally {
            await member.context.close();
        }
    });

    test('two people on one page see each other beside its title', async ({ authedPage: owner, isolatedTenant, browser, request }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const created = await owner.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title: 'Team notes' } });
        expect(created.status()).toBe(201);
        const pageId = ((await created.json()) as { id: string }).id;
        const member = await invitedMember(browser, owner, slug, request);
        try {
            for (const p of [owner, member.page]) {
                await p.goto(`/t/${slug}/pages/${pageId}`);
                await expect(p.getByTestId('page-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
            }
            await expect(hereNow(member.page).getByRole('img', { name: isolatedTenant.ownerName, exact: true })).toBeVisible({ timeout: 30_000 });
            await expect(hereNow(owner).getByRole('img', { name: member.person.ownerName, exact: true })).toBeVisible({ timeout: 30_000 });
            await member.page.goto(`/t/${slug}/my-work`);
            await expect(hereNow(owner)).toHaveCount(0, { timeout: 30_000 });
        } finally {
            await member.context.close();
        }
    });

    test('a long text typed at full speed into a page keeps every character (#148)', async ({ authedPage: owner, isolatedTenant }) => {
        test.setTimeout(120_000);
        const slug = isolatedTenant.tenantSlug;
        const created = await owner.request.post(`/api/t/${slug}/pages`, { data: { projectId: null, title: 'Typed fast' } });
        expect(created.status()).toBe(201);
        const pageId = ((await created.json()) as { id: string }).id;
        await owner.goto(`/t/${slug}/pages/${pageId}`);
        await expect(owner.getByTestId('page-body')).toHaveAttribute('data-status', 'connected', { timeout: 30_000 });
        const text = 'Every key typed here must reach the server and stay there. '.repeat(5).trim();
        await editorOf(owner).click();
        await owner.keyboard.type(text);
        await expect(editorOf(owner)).toContainText(text);
        await expect(owner.getByTestId('page-body')).toHaveAttribute('data-status', 'connected');
        // Stored (the store debounces, at most ten seconds): a reload shows every character.
        await expect(async () => {
            await owner.reload();
            await expect(editorOf(owner)).toContainText(text, { timeout: 10_000 });
        }).toPass({ timeout: 45_000 });
    });
});
