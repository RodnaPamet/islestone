/**
 * The Automations page end to end (sub-phase 5.1b), on an isolated workspace:
 * open it from the sidebar, start a rule from a template, create it in the
 * builder, find it in the Rules tab and open its sheet, test it (a dry run
 * that writes nothing), and find the Execution log and Analytics tabs.
 * Archiving goes through the undo toast, in a case of its own on a rule made
 * through the API (issue #220, decision 695: each case fits the default
 * budget under four workers). The flow view (5.1c): two rules as
 * cards with React Flow's attribution, a Next rule set by dragging an arrow,
 * and a loop refused on the arrow without a write.
 *
 * No worker runs beside the E2E server, so no event is dispatched and the log
 * stays empty here; the executions themselves are proved by
 * tests/integration/automations.test.ts and automations-page.test.ts.
 */
import { expect, test } from './fixtures';

test.describe('automations', () => {
    test('create a rule from a template, open it, test it and archive it', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        await page.goto(`/t/${slug}/my-work`);
        await page.getByRole('navigation').getByRole('link', { name: 'Automations' }).first().click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/automations$`));
        const main = page.getByRole('main');

        await main.getByRole('button', { name: 'Templates' }).click();
        await page.getByRole('button', { name: 'Use Tell the assignee about new comments' }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue('Tell the assignee about new comments');
        const created = page.waitForResponse((r) => r.url().endsWith('/automation-rules') && r.request().method() === 'POST');
        await dialog.getByRole('button', { name: 'Create' }).click();
        expect((await created).status()).toBe(201);

        // The new rule opens in its sheet, and is listed.
        await expect(page).toHaveURL(/\?rule=/);
        const sheet = page.getByTestId('automation-rule-sheet');
        await expect(sheet.getByText('Automation, the workspace\'s own user: never you or anyone else.')).toBeVisible();
        await sheet.getByRole('button', { name: 'Test' }).click();
        await expect(sheet.getByText('No execution to test the filter on yet.')).toBeVisible();
        await expect(sheet.getByText('Nothing was written.')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(main.getByTestId('automation-rules-table').getByRole('button', { name: 'Tell the assignee about new comments' })).toBeVisible();
    });

    test('the Execution log and Analytics tabs, and a rule archived through the undo toast', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const made = await page.request.post(`/api/t/${slug}/automation-rules`, {
            data: { name: 'Tell the assignee about new comments', triggerEvent: 'COMMENT_ADDED', actionType: 'NOTIFY', actionConfig: { words: 'A comment', roles: ['ASSIGNEE'] } },
        });
        expect(made.status()).toBe(201);
        await page.goto(`/t/${slug}/automations`);
        const main = page.getByRole('main');

        // The other two tabs.
        await main.getByRole('link', { name: 'Execution log' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/automations/executions$`));
        await expect(page.getByRole('main').getByText('No executions yet.')).toBeVisible();
        await page.getByRole('main').getByRole('link', { name: 'Analytics' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/automations/analytics$`));

        // Archive through the undo toast: the DELETE leaves when the toast's time is up.
        await page.goto(`/t/${slug}/automations`);
        await page.getByRole('main').getByTestId('automation-rules-table').getByRole('button', { name: 'Tell the assignee about new comments' }).click();
        const archived = page.waitForResponse((r) => /\/automation-rules\/[^/]+$/.test(r.url()) && r.request().method() === 'DELETE', { timeout: 15_000 });
        // The browser's clock runs the toast's time out rather than waiting it.
        await page.clock.install();
        await page.getByTestId('automation-rule-sheet').getByRole('button', { name: 'Archive' }).click();
        await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
        await page.clock.fastForward(5_500);
        expect((await archived).status()).toBe(200);
    });

    test('the flow view draws rules as cards, sets a Next rule by dragging an arrow and refuses a loop', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const make = async (name: string) => {
            const res = await page.request.post(`/api/t/${slug}/automation-rules`, {
                data: { name, triggerEvent: 'COMMENT_ADDED', actionType: 'NOTIFY', actionConfig: { words: 'A comment', roles: ['ASSIGNEE'] } },
            });
            expect(res.status()).toBe(201);
            return ((await res.json()) as { id: string }).id;
        };
        const first = await make('First rule');
        const second = await make('Second rule');

        await page.goto(`/t/${slug}/automations`);
        await page.getByRole('main').getByRole('radio', { name: 'Flow' }).click();
        await expect(page).toHaveURL(/\?view=flow/);
        const flow = page.getByRole('region', { name: 'Rules as a flow' });
        await expect(flow.getByTestId('automation-flow-card')).toHaveCount(2);
        // React Flow's attribution is left visible (decision 613).
        await expect(flow.getByRole('link', { name: 'React Flow attribution' })).toBeVisible();

        /** Drag from one card's handle onto another card's "in" handle, as a pointer does. */
        const drag = async (fromRule: string, handle: 'next' | 'otherwise', toRule: string) => {
            const from = await flow.locator(`[data-rule-id="${fromRule}"] [data-handleid="${handle}"]`).boundingBox();
            const to = await flow.locator(`[data-rule-id="${toRule}"] [data-handleid="in"]`).boundingBox();
            if (!from || !to) throw new Error('a handle is not on screen');
            await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
            await page.mouse.down();
            await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
            await page.mouse.up();
        };

        // First rule -> Second rule as its Next rule: the rule's versioned change, then a solid arrow named Next.
        const patched = page.waitForResponse((r) => r.url().endsWith(`/automation-rules/${first}`) && r.request().method() === 'PATCH');
        await drag(first, 'next', second);
        const answer = await patched;
        expect(answer.status()).toBe(200);
        expect(answer.request().postDataJSON()).toEqual({ nextRuleId: second });
        expect(answer.request().headers()['if-match']).toBeTruthy();
        await expect(flow.locator('.react-flow__edge.isl-flow-edge--next')).toHaveCount(1);
        await expect(flow.getByText('Next', { exact: true })).toBeVisible();

        // Second rule -> First rule would loop: refused on the arrow, and nothing is sent.
        let sent = false;
        page.on('request', (r) => {
            if (r.url().endsWith(`/automation-rules/${second}`) && r.method() === 'PATCH') sent = true;
        });
        await drag(second, 'next', first);
        await expect(flow.getByRole('alert')).toContainText('This would lead back to Second rule: rules never run in a loop.');
        await expect(flow.locator('.react-flow__edge.isl-flow-edge--refused')).toHaveCount(1);
        expect(sent).toBe(false);

        // A card's name opens the rule's sheet.
        await flow.getByRole('button', { name: 'Open Second rule' }).click();
        await expect(page).toHaveURL(new RegExp(`rule=${second}`));
        await expect(page.getByTestId('automation-rule-sheet')).toBeVisible();
    });
});
