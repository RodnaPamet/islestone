/**
 * The work-item views end to end (sub-phase 2.3), on isolated workspaces:
 * create in the dialog, see the item in the list, move it on the board by
 * pointer and by keyboard (the move persists across a reload); open the
 * sheet and the full page, comment, delete with the undo toast and undo
 * (a test of its own since issue #220, on an item made through the API).
 * Another test drives the board with the keyboard only.
 *
 * Copied in intent from inflect-compliance `tests/e2e/issues.spec.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (create and see the detail,
 * comment); the helpers are rewritten: the workspace's team, project and
 * items are made through 2.2's API, and nothing links compliance entities.
 */
import type { APIRequestContext, Page } from '@playwright/test';

import { expect, test } from './fixtures';

async function seedProject(api: APIRequestContext, slug: string, keyPrefix: string) {
    const base = `/api/t/${slug}`;
    const team = await api.post(`${base}/teams`, { data: { name: `${keyPrefix} team` } });
    expect(team.status()).toBe(201);
    const teamId = (await team.json()).id as string;
    const project = await api.post(`${base}/projects`, { data: { teamId, name: `${keyPrefix} project`, keyPrefix } });
    expect(project.status()).toBe(201);
    const projectId = (await project.json()).id as string;
    const types = (await (await api.get(`${base}/work-item-types`)).json()) as Array<{ id: string }>;
    return { teamId, projectId, typeId: types[0]!.id };
}

async function seedItem(api: APIRequestContext, slug: string, body: Record<string, unknown>) {
    const res = await api.post(`/api/t/${slug}/work-items`, { data: body });
    expect(res.status()).toBe(201);
    return (await res.json()) as { id: string; key: string };
}

function column(page: Page, name: string) {
    return page.getByRole('main').getByRole('region', { name: 'Board' }).getByRole('region', { name, exact: true });
}

function card(page: Page, key: string, title: string) {
    return page.getByRole('button', { name: `${key}: ${title}` });
}

async function showBoard(page: Page) {
    await page.getByRole('radio', { name: 'Board' }).click();
    await expect(page.getByRole('region', { name: 'Board' })).toBeVisible();
}

test.describe('work-item views', () => {
    test('create, list, and the board by pointer and keyboard', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        await seedProject(page.request, slug, 'WIE');

        // Create through the dialog.
        await page.goto(`/t/${slug}/projects/WIE`);
        await page.getByRole('button', { name: 'Work item', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'New work item' });
        await dialog.getByLabel('Title').fill('Write the board');
        await dialog.getByRole('button', { name: 'Create work item' }).click();
        await expect(dialog).toBeHidden();
        // The new item opens in the sheet; close it.
        const created = page.getByTestId('work-item-sheet-body');
        await expect(created.getByRole('heading', { name: 'Write the board' })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(created).toBeHidden();

        // The list shows it.
        const table = page.locator('#work-items-table');
        await expect(table.getByText('Write the board')).toBeVisible();

        // The board: the item sits in the team's default state (Todo).
        await showBoard(page);
        const item = card(page, 'WIE-1', 'Write the board');
        await expect(column(page, 'Todo').getByRole('button', { name: 'WIE-1: Write the board' })).toBeVisible();

        // Pointer drag to In progress; it persists across a reload.
        await item.dragTo(column(page, 'In progress'));
        await expect(column(page, 'In progress').getByRole('button', { name: 'WIE-1: Write the board' })).toBeVisible();
        await expect
            .poll(async () => {
                const res = await page.request.get(`/api/t/${slug}/work-items/by-key/WIE-1`);
                return ((await res.json()) as { item: { stateCategory: string } }).item.stateCategory;
            })
            .toBe('STARTED');
        await page.reload();
        await expect(column(page, 'In progress').getByRole('button', { name: 'WIE-1: Write the board' })).toBeVisible();

        // Keyboard: pick up, move right (In review), drop.
        await item.focus();
        await page.keyboard.press('Space');
        await expect(page.getByRole('status', { name: 'Board announcements' }).filter({ hasText: 'Picked up WIE-1' })).toBeAttached();
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('Space');
        await expect(column(page, 'In review').getByRole('button', { name: 'WIE-1: Write the board' })).toBeVisible();
        await expect(page.getByRole('status', { name: 'Board announcements' }).filter({ hasText: 'Dropped WIE-1 in In review' })).toBeAttached();
    });

    test('the sheet and the full page, a comment, and delete with the undo toast undone', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const { projectId, typeId } = await seedProject(page.request, slug, 'WIE');
        await seedItem(page.request, slug, { projectId, typeId, title: 'Write the board' });

        // The sheet from the board's card, then the full page.
        await page.goto(`/t/${slug}/projects/WIE`);
        await showBoard(page);
        await card(page, 'WIE-1', 'Write the board').click();
        const sheet = page.getByTestId('work-item-sheet-body');
        await expect(sheet.getByRole('heading', { name: 'Write the board' })).toBeVisible();
        await sheet.getByRole('link', { name: 'Open full page' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/work-items/WIE-1$`));
        await expect(page.getByRole('heading', { level: 1, name: 'Write the board' })).toBeVisible();

        // Comment.
        await page.getByRole('tab', { name: /Comments/ }).click();
        // The composer's editor loads when a person starts writing (4.1g).
        await page.getByRole('button', { name: 'New comment' }).click();
        const composer = page.getByRole('textbox', { name: 'New comment' });
        await expect(composer).toBeVisible({ timeout: 15_000 });
        await composer.click();
        await page.keyboard.type('Looks right to me.');
        await page.getByRole('button', { name: 'Comment', exact: true }).click();
        await expect(page.getByRole('list', { name: 'Comments' }).getByText('Looks right to me.')).toBeVisible();

        // Delete with the undo toast, and undo. The page's clock runs the toast's
        // window out at once instead of the test waiting it out in real time
        // (issue #220: a 6 s sleep spent a fifth of the budget under load).
        await page.clock.install();
        const deletes: string[] = [];
        page.on('request', (r) => {
            if (r.method() === 'DELETE' && r.url().includes('/work-items/')) deletes.push(r.url());
        });
        await page.getByRole('button', { name: 'Delete work item' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/projects/WIE$`));
        await page.getByRole('button', { name: 'Undo' }).click();
        // Undo puts the item back in the project's view.
        await expect(page.getByRole('main').getByText('Write the board', { exact: true })).toBeVisible();
        // Past the window: a delete still pending would be sent now. The page's own
        // request after it is seen only once every earlier request of the page is.
        await page.clock.fastForward(6_000);
        expect(await page.evaluate(() => fetch('/api/livez').then((r) => r.status))).toBe(200);
        expect(deletes).toEqual([]);
        const after = await page.request.get(`/api/t/${slug}/work-items/by-key/WIE-1`);
        expect(after.status()).toBe(200);
    });

    test('a comment mentions a member through the @ picker and links a key (2.7d, 4.1g)', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const { projectId, typeId } = await seedProject(page.request, slug, 'MEN');
        await seedItem(page.request, slug, { projectId, typeId, title: 'Linked one' });
        const item = await seedItem(page.request, slug, { projectId, typeId, title: 'Mentioning one' });

        await page.goto(`/t/${slug}/work-items/${item.key}`);
        await expect(page.getByRole('heading', { level: 1, name: 'Mentioning one' })).toBeVisible();
        await page.getByRole('tab', { name: /Comments/ }).click();
        await page.getByRole('button', { name: 'New comment' }).click();
        const box = page.getByRole('textbox', { name: 'New comment' });
        await expect(box).toBeVisible({ timeout: 15_000 });
        await box.click();
        await page.keyboard.type('See MEN-1, @');
        const picker = page.getByRole('listbox', { name: 'People' });
        await expect(picker.getByRole('option', { name: isolatedTenant.ownerName })).toBeVisible();
        await page.keyboard.press('Enter');
        // A mention node, not a token: the editor shows the person's name.
        await expect(box.getByText(`@${isolatedTenant.ownerName}`)).toBeVisible();
        const sent = page.waitForResponse((r) => r.url().endsWith('/comments') && r.request().method() === 'POST');
        await page.getByRole('button', { name: 'Comment', exact: true }).click();
        expect((await sent).status()).toBe(201);

        // The server recorded the mention: the token is a chip with the name, and the key links.
        const comments = page.getByRole('list', { name: 'Comments' });
        await expect(comments.getByText(`@${isolatedTenant.ownerName}`)).toBeVisible();
        await comments.getByRole('link', { name: 'MEN-1' }).click();
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/work-items/MEN-1$`));
        await expect(page.getByRole('heading', { level: 1, name: 'Linked one' })).toBeVisible();
    });

    test('the board moves cards with the keyboard alone', async ({ authedPage: page, isolatedTenant }) => {
        const slug = isolatedTenant.tenantSlug;
        const { projectId, typeId } = await seedProject(page.request, slug, 'KBD');
        await seedItem(page.request, slug, { projectId, typeId, title: 'First' });
        await seedItem(page.request, slug, { projectId, typeId, title: 'Second' });

        await page.goto(`/t/${slug}/projects/KBD`);
        await showBoard(page);
        const todo = column(page, 'Todo');
        await expect(todo.getByRole('button', { name: 'KBD-2: Second' })).toBeVisible();

        // Reach the second card by Tab alone.
        const second = card(page, 'KBD-2', 'Second');
        for (let i = 0; i < 80; i++) {
            await page.keyboard.press('Tab');
            if (await second.evaluate((el) => el === document.activeElement)) break;
        }
        await expect(second).toBeFocused();

        // Reorder above the first card, then cancel a move with Escape.
        await page.keyboard.press('Space');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Space');
        await expect(page.getByRole('status', { name: 'Board announcements' })).toContainText('Dropped KBD-2 in Todo at position 1');
        await expect
            .poll(async () => (await todo.getByRole('button', { name: /^KBD-\d/ }).evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))).slice(0, 2))
            .toEqual(['KBD-2: Second', 'KBD-1: First']);

        await expect(second).toBeFocused();
        await page.keyboard.press('Space');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('Escape');
        await expect(page.getByRole('status', { name: 'Board announcements' })).toContainText('Move cancelled');
        await expect(todo.getByRole('button', { name: 'KBD-2: Second' })).toBeVisible();

        // Move to Done with three steps right, and it persists.
        await second.focus();
        await page.keyboard.press('Space');
        for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
        await page.keyboard.press('Enter');
        await expect(column(page, 'Done').getByRole('button', { name: 'KBD-2: Second' })).toBeVisible();
        await expect
            .poll(async () => ((await (await page.request.get(`/api/t/${slug}/work-items/by-key/KBD-2`)).json()) as { item: { stateCategory: string } }).item.stateCategory)
            .toBe('DONE');
    });
});
