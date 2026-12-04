/**
 * Live updates across two browsers (sub-phase 4.3a; owner decisions 426 and
 * 441; docs/live-updates.md): the bell is 4.3a's one live surface. On an
 * isolated workspace, an invited member's open page hears, through its
 * change-notice stream, the bell row the owner's assignment wrote, and its
 * bell counts it without a reload (the bell's poll is minutes away while
 * the stream is live, so only the notice can bring it in time). The views'
 * own live specs arrive with 4.3b.
 *
 * The member registers a workspace of their own and accepts an invitation,
 * in a context of their own (the pattern of reviews.spec.ts). Written fresh
 * for Islestone.
 */
import type { APIRequestContext, Browser, Page } from '@playwright/test';

import { createIsolatedTenant, signInAs, waitForHydration } from './e2e-utils';
import { expect, test } from './fixtures';

async function invitedMember(browser: Browser, owner: Page, slug: string, request: APIRequestContext) {
    const person = await createIsolatedTenant({ request, namePrefix: 'live-member' });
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

test.describe('live updates', () => {
    test("a member's bell counts the assignment another person made, without a reload", async ({ authedPage: owner, isolatedTenant, browser, request }) => {
        test.setTimeout(150_000);
        const slug = isolatedTenant.tenantSlug;
        const base = `/api/t/${slug}`;
        const team = await owner.request.post(`${base}/teams`, { data: { name: 'Live team' } });
        expect(team.status()).toBe(201);
        const project = await owner.request.post(`${base}/projects`, { data: { teamId: ((await team.json()) as { id: string }).id, name: 'Live', keyPrefix: 'LIV' } });
        expect(project.status()).toBe(201);
        const projectId = ((await project.json()) as { id: string }).id;
        const types = (await (await owner.request.get(`${base}/work-item-types`)).json()) as Array<{ id: string }>;

        const member = await invitedMember(browser, owner, slug, request);
        try {
            // Open the member's page and wait for its change-notice stream to be answered.
            const streamOpen = member.page.waitForResponse((r) => r.url().endsWith(`${base}/change-notices`) && r.status() === 200, { timeout: 30_000 });
            await member.page.goto(`/t/${slug}/my-work`);
            await waitForHydration(member.page, 'main');
            await streamOpen;
            const bell = member.page.getByRole('button', { name: /^(Notifications|\d+ unread notifications)$/ });
            await expect(bell).toHaveAccessibleName('Notifications');
            // While the stream is up, nothing says updates are paused.
            await expect(member.page.getByText('Updates paused')).toHaveCount(0);

            const people = (await (await owner.request.get(`${base}/users/assignable`)).json()) as Array<{ id: string; name: string | null }>;
            const memberId = people.find((p) => p.name === member.person.ownerName)!.id;
            const created = await owner.request.post(`${base}/work-items`, { data: { projectId, typeId: types[0]!.id, title: 'Answer the auditor', assigneeId: memberId } });
            expect(created.status()).toBe(201);

            await expect(bell).toHaveAccessibleName('1 unread notifications', { timeout: 15_000 });
            await bell.click();
            await expect(member.page.getByTestId('notifications-list')).toContainText('Answer the auditor');
        } finally {
            await member.context.close();
        }
    });
});
