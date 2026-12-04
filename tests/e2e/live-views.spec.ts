/**
 * The live views across two browsers (sub-phase 4.3b; owner decisions 429 to
 * 431 and 441; docs/live-updates.md, "The live views"). On an isolated
 * workspace, the owner changes things through the API while an invited
 * member watches: a card the owner moves moves on the member's board; the
 * title the owner edits changes in the member's open sheet, and the comment
 * the owner adds appears in its comments panel, all without a reload. A
 * member the owner removes stops receiving changes (a stream opened again is
 * refused) and their open page is taken to the refusal.
 *
 * The member registers a workspace of their own and accepts an invitation,
 * in a context of their own (the pattern of live-updates.spec.ts). Each test
 * waits on content, never on `networkidle` (a stream is open). Written fresh
 * for Islestone.
 */
import type { APIRequestContext, Browser, Page } from '@playwright/test';

import { createIsolatedTenant, signInAs, waitForHydration } from './e2e-utils';
import { expect, test } from './fixtures';

async function invitedMember(browser: Browser, owner: Page, slug: string, request: APIRequestContext) {
    const person = await createIsolatedTenant({ request, namePrefix: 'live-views-member' });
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

async function seedProject(api: APIRequestContext, slug: string) {
    const base = `/api/t/${slug}`;
    const team = await api.post(`${base}/teams`, { data: { name: 'Live views team' } });
    expect(team.status()).toBe(201);
    const teamId = ((await team.json()) as { id: string }).id;
    const project = await api.post(`${base}/projects`, { data: { teamId, name: 'Live views', keyPrefix: 'LVW' } });
    expect(project.status()).toBe(201);
    const projectId = ((await project.json()) as { id: string }).id;
    const types = (await (await api.get(`${base}/work-item-types`)).json()) as Array<{ id: string }>;
    const states = (await (await api.get(`${base}/teams/${teamId}/workflow-states`)).json()) as Array<{ id: string; name: string }>;
    const made = await api.post(`${base}/work-items`, { data: { projectId, typeId: types[0]!.id, title: 'Write the board' } });
    expect(made.status(), await made.text()).toBe(201);
    const item = (await made.json()) as { id: string; key: string; version: number };
    return { base, item, inProgress: states.find((s) => s.name === 'In progress')!.id };
}

/** Open a page and wait until its change-notice stream is answered. */
async function openLive(page: Page, slug: string, path: string) {
    const streamOpen = page.waitForResponse((r) => r.url().endsWith(`/api/t/${slug}/change-notices`) && r.status() === 200, { timeout: 30_000 });
    await page.goto(path);
    await waitForHydration(page, 'main');
    await streamOpen;
}

function column(page: Page, name: string) {
    return page.getByRole('main').getByRole('region', { name: 'Board' }).getByRole('region', { name, exact: true });
}

test.describe('the live views', () => {
    test("a card moved, a title edited and a comment added by the owner reach the member's board and open sheet without a reload", async ({ authedPage: owner, isolatedTenant, browser, request }) => {
        test.setTimeout(180_000);
        const slug = isolatedTenant.tenantSlug;
        const { base, item, inProgress } = await seedProject(owner.request, slug);
        const member = await invitedMember(browser, owner, slug, request);
        try {
            const page = member.page;
            await openLive(page, slug, `/t/${slug}/projects/LVW`);
            await page.getByRole('radio', { name: 'Board' }).click();
            await expect(column(page, 'Todo').getByRole('button', { name: `${item.key}: Write the board` })).toBeVisible();

            await test.step('a card the owner moves moves on the member\'s board', async () => {
                const moved = await owner.request.post(`${base}/work-items/${item.id}/move`, { data: { stateId: inProgress } });
                expect(moved.status(), await moved.text()).toBe(200);
                await expect(column(page, 'In progress').getByRole('button', { name: `${item.key}: Write the board` })).toBeVisible({ timeout: 15_000 });
                await expect(column(page, 'Todo').getByRole('button', { name: `${item.key}: Write the board` })).toHaveCount(0);
            });

            const sheet = page.getByTestId('work-item-sheet-body');
            await test.step('a title the owner edits changes in the member\'s open sheet', async () => {
                await column(page, 'In progress').getByRole('button', { name: `${item.key}: Write the board` }).click();
                await expect(sheet.getByRole('heading', { name: 'Write the board' })).toBeVisible();
                const fresh = (await (await owner.request.get(`${base}/work-items/${item.id}`)).json()) as { version: number };
                const edited = await owner.request.patch(`${base}/work-items/${item.id}`, { data: { title: 'Write the live board' }, headers: { 'If-Match': `"${fresh.version}"` } });
                expect(edited.status(), await edited.text()).toBe(200);
                await expect(sheet.getByRole('heading', { name: 'Write the live board' })).toBeVisible({ timeout: 15_000 });
            });

            await test.step('a comment the owner adds appears in the member\'s comments panel', async () => {
                await sheet.getByRole('radio', { name: /Comments/ }).click();
                const comments = sheet.getByRole('list', { name: 'Comments' });
                const said = await owner.request.post(`${base}/work-items/${item.id}/comments`, { data: { body: 'Seen from the other side.' } });
                expect(said.status(), await said.text()).toBe(201);
                await expect(comments.getByText('Seen from the other side.')).toBeVisible({ timeout: 15_000 });
            });

            await test.step('the card behind the sheet followed the title', async () => {
                // While the sheet is open the board is hidden from the accessibility tree.
                await page.keyboard.press('Escape');
                await expect(sheet).toHaveCount(0);
                await expect(column(page, 'In progress').getByRole('button', { name: `${item.key}: Write the live board` })).toBeVisible();
            });
        } finally {
            await member.context.close();
        }
    });

    test('a member the owner removes stops receiving changes and is taken to the refusal', async ({ authedPage: owner, isolatedTenant, browser, request }) => {
        test.setTimeout(150_000);
        const slug = isolatedTenant.tenantSlug;
        const member = await invitedMember(browser, owner, slug, request);
        try {
            const page = member.page;
            await openLive(page, slug, `/t/${slug}/my-work`);
            const members = (await (await owner.request.get(`/api/t/${slug}/admin/members`)).json()) as Array<{ id: string; user: { name: string | null } }>;
            const membershipId = members.find((m) => m.user.name === member.person.ownerName)!.id;

            const removed = await owner.request.delete(`/api/t/${slug}/admin/members/${membershipId}`);
            expect(removed.status(), await removed.text()).toBe(200);

            // The stream ends with `access`, and the open page is refreshed to the refusal.
            await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible({ timeout: 30_000 });
            // A stream opened again with the member's own session is refused.
            const again = await page.request.get(`/api/t/${slug}/change-notices`, { timeout: 15_000 });
            expect([403, 404]).toContain(again.status());
        } finally {
            await member.context.close();
        }
    });
});
