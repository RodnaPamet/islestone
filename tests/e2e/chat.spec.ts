/**
 * Slack's pages end to end (sub-phase 5.4a; owner decisions 701, 703 to 705),
 * on an isolated workspace: its owner opens Settings → Chat from the Settings
 * landing page, finds no Slack workspace connected, and "Connect Slack" sends
 * the browser to Slack's install page asking the app's scopes, with the
 * state cookie set; Slack's answer comes back to Settings → Chat with its
 * outcome. A member's chat accounts page, reached from Notification
 * preferences, says what a link lets Slack do and that nothing is connected.
 * Slack itself is never reached: the spec answers slack.com in the browser.
 */
import { expect, test } from './fixtures';

test.describe('Slack', () => {
    test('Settings → Chat: connect sends the owner to Slack; the outcome is shown on return', async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(120_000);
        const slug = isolatedTenant.tenantSlug;
        const main = page.getByRole('main');
        await page.route('https://slack.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body><h1>Slack</h1></body></html>' }));

        await page.goto(`/t/${slug}/settings`);
        await main.getByRole('link', { name: 'Open chat' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/settings/chat$`));
        await expect(main.getByText('No Slack workspace is connected.')).toBeVisible();

        const started = page.waitForResponse((r) => r.url().endsWith(`/api/t/${slug}/chat/connections/slack`) && r.request().method() === 'POST');
        const leaving = page.waitForURL(/^https:\/\/slack\.com\/oauth\/v2\/authorize/);
        await main.getByRole('button', { name: 'Connect Slack' }).click();
        const answer = await started;
        expect(answer.status()).toBe(200);
        // `headers()` leaves out Set-Cookie; `headerValue` reads it.
        expect((await answer.headerValue('set-cookie')) ?? '').toMatch(/isl_chat_connect=[^;]+;.*Path=\/api\/integrations\/chat/i);
        await leaving;
        const authorize = new URL(page.url());
        expect(authorize.searchParams.get('scope')).toBe('commands,chat:write,links:read,links:write,users:read,channels:read,groups:read');
        expect(authorize.searchParams.get('redirect_uri')).toMatch(/\/api\/integrations\/chat\/slack\/callback$/);
        expect(authorize.searchParams.get('state')).toBeTruthy();

        // Slack declines: the callback sends the owner back with the outcome.
        await page.goto(`/api/integrations/chat/slack/callback?error=access_denied&state=${authorize.searchParams.get('state')}`);
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/settings/chat\\?slack=declined$`));
        await expect(page.getByRole('main').getByRole('status')).toHaveText('Slack was not connected: the install was cancelled.');
    });

    test("a member's chat accounts: reached from Notification preferences, saying what a link lets Slack do", async ({ authedPage: page, isolatedTenant }) => {
        test.setTimeout(90_000);
        const slug = isolatedTenant.tenantSlug;
        const main = page.getByRole('main');

        await page.goto(`/t/${slug}/inbox/preferences`);
        await main.getByRole('link', { name: 'Open your chat accounts' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/account/chat$`));
        await expect(main.getByRole('heading', { name: 'What a link lets Slack do' })).toBeVisible();
        await expect(main.getByText('Nothing else: no comments, assignments, status changes, reviews or time from Slack.')).toBeVisible();
        await expect(main.getByText(/No Slack workspace is connected to this workspace/)).toBeVisible();

        await page.goto(`/t/${slug}/account/chat?slack=in_use`);
        await expect(page.getByRole('main').getByRole('status')).toHaveText('That Slack account is linked to another member.');
    });
});
