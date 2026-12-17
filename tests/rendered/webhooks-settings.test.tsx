/** @jest-environment jsdom */

/**
 * Settings → Webhooks and a webhook's delivery log (sub-phase 5.2c): the
 * webhooks with their host only (never a URL's path), a new webhook's
 * signing secret shown once and gone when the dialog closes, a change sent
 * on the webhook's version, a delete through the undo toast (sent only when
 * the window closes), nothing offered to a reader the server says may not
 * manage, and the log's "Send again" as each delivery says. Queries by role
 * and label; jest-axe on the page.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/settings/webhooks',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { WebhookDeliveryLog } from '@/components/webhooks/WebhookDeliveryLog';
import { WebhooksSettings } from '@/components/webhooks/WebhooksSettings';
import type { WebhookData, WebhookDeliveryData, WebhookListResponse } from '@/lib/webhooks/types';

import { installFetch, renderWorkspace } from '../helpers/work-items-harness';

const SECRET = `whsec_${'B'.repeat(43)}=`; // pragma: allowlist secret — a made-up secret of the right shape

function hook(over: Partial<WebhookData> = {}): WebhookData {
    return {
        id: 'w1',
        name: 'Orders',
        urlHost: 'hooks.example.com',
        urlMasked: 'https://hooks.example.com/…',
        eventNames: ['WORK_ITEM_CREATED'],
        project: null,
        status: 'ENABLED',
        heldAt: null,
        holdReason: null,
        heldEventCount: 0,
        lastSucceededAt: null,
        previousSecretEndsAt: null,
        version: 3,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
        ...over,
    };
}

function delivery(over: Partial<WebhookDeliveryData> = {}): WebhookDeliveryData {
    return {
        id: 'd1',
        webhookId: 'w1',
        deliveryKey: `whd_${'a'.repeat(32)}`,
        cause: 'EVENT',
        eventName: 'WORK_ITEM_CREATED',
        type: 'work_item.created',
        entityType: 'WorkItem',
        entityId: 'i1',
        status: 'FAILED',
        attemptCount: 1,
        nextAttemptAt: null,
        failureCode: 'HTTP_STATUS',
        httpStatus: 404,
        sentAgainFromId: null,
        occurredAt: '2026-12-01T10:00:00.000Z',
        createdAt: '2026-12-01T10:00:00.000Z',
        finishedAt: '2026-12-01T10:00:01.000Z',
        sendAgain: true,
        ...over,
    };
}

const MANAGER = { read: true, manage: true };
const list = (webhooks: WebhookData[]): { body: WebhookListResponse } => ({ body: { webhooks, limit: 25 } });

describe('Settings → Webhooks', () => {
    it('lists a webhook by its host and masked URL, never its path, with no axe violations', async () => {
        installFetch({ 'GET /webhooks': list([hook()]) });
        const { container } = renderWorkspace(<WebhooksSettings affordances={MANAGER} />);
        const row = await screen.findByRole('region', { name: /Orders/ });
        expect(within(row).getByText('https://hooks.example.com/…')).toBeInTheDocument();
        expect(within(row).getByText('work_item.created')).toBeInTheDocument();
        expect(within(row).getByRole('link', { name: 'Delivery log of Orders' })).toHaveAttribute('href', expect.stringContaining('/settings/webhooks/w1'));
        expect(await axe(container)).toHaveNoViolations();
    });

    it('adds a webhook and shows its signing secret once, forgotten on close', async () => {
        const { calls } = installFetch({
            'GET /webhooks': list([]),
            'POST /webhooks': { status: 201, body: { webhook: hook({ id: 'w2', name: 'CI' }), signingSecret: SECRET } },
        });
        renderWorkspace(<WebhooksSettings affordances={MANAGER} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Webhook' }));
        const dialog = await screen.findByRole('dialog');
        fireEvent.change(within(dialog).getByLabelText(/Name/), { target: { value: 'CI' } });
        fireEvent.change(within(dialog).getByLabelText(/URL/), { target: { value: 'https://ci.example.com/hook' } });
        fireEvent.click(within(dialog).getByRole('checkbox', { name: /work_item\.status_changed/ }));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Add webhook' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeDefined());
        expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ name: 'CI', url: 'https://ci.example.com/hook', eventNames: ['WORK_ITEM_STATE_CHANGED'], projectId: null });
        expect(await screen.findByTestId('webhook-secret')).toHaveTextContent(SECRET);
        fireEvent.click(screen.getByRole('button', { name: 'Done' }));
        await waitFor(() => expect(screen.queryByTestId('webhook-secret')).not.toBeInTheDocument());
        expect(document.body.textContent).not.toContain(SECRET);
    });

    it('refuses an http URL in the form before sending anything', async () => {
        const { calls } = installFetch({ 'GET /webhooks': list([]) });
        renderWorkspace(<WebhooksSettings affordances={MANAGER} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Webhook' }));
        const dialog = await screen.findByRole('dialog');
        fireEvent.change(within(dialog).getByLabelText(/Name/), { target: { value: 'Plain' } });
        fireEvent.change(within(dialog).getByLabelText(/URL/), { target: { value: 'http://plain.example.com' } });
        fireEvent.click(within(dialog).getByRole('checkbox', { name: /work_item\.created/ }));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Add webhook' }));
        expect(await within(dialog).findByText('The URL must start with https://.')).toBeInTheDocument();
        expect(calls.some((c) => c.method === 'POST')).toBe(false);
    });

    it('turns a webhook off on its version, and says why one is on hold', async () => {
        const { calls } = installFetch({
            'GET /webhooks': list([hook(), hook({ id: 'w3', name: 'Held', heldAt: '2026-12-02T10:00:00.000Z', holdReason: 'URL_REFUSED', heldEventCount: 4 })]),
            'PATCH /webhooks/w1': { body: hook({ status: 'DISABLED', version: 4 }) },
            'GET /webhooks/w1': { body: hook() },
        });
        renderWorkspace(<WebhooksSettings affordances={MANAGER} />);
        const held = await screen.findByRole('region', { name: /Held/ });
        expect(within(held).getByTestId('webhook-hold')).toHaveTextContent(/4 events were not sent/);
        fireEvent.click(screen.getByRole('button', { name: 'Turn off Orders' }));
        await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')).toBeDefined());
        const patch = calls.find((c) => c.method === 'PATCH')!;
        expect(patch.body).toEqual({ status: 'DISABLED' });
        expect(patch.ifMatch).toBe('"3"');
    });

    it('deletes through the undo toast: the DELETE goes only when the window closes', async () => {
        jest.useFakeTimers();
        try {
            const { calls } = installFetch({ 'GET /webhooks': list([hook()]), 'DELETE /webhooks/w1': { body: { id: 'w1', deleted: true, cancelled: 0 } } });
            renderWorkspace(<WebhooksSettings affordances={MANAGER} />);
            fireEvent.click(await screen.findByRole('button', { name: 'Delete Orders' }));
            expect(await screen.findByRole('button', { name: 'Undo' })).toBeInTheDocument();
            expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
            await act(async () => {
                jest.advanceTimersByTime(6000);
            });
            await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/webhooks/w1')).toBe(true));
        } finally {
            jest.useRealTimers();
        }
    });

    it('offers no write to a reader the server says may not manage', async () => {
        installFetch({ 'GET /webhooks': list([hook()]) });
        renderWorkspace(<WebhooksSettings affordances={{ read: true, manage: false }} />);
        await screen.findByRole('region', { name: /Orders/ });
        expect(screen.queryByRole('button', { name: 'Webhook' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Delete/ })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Send test/ })).not.toBeInTheDocument();
    });
});

describe("a webhook's delivery log", () => {
    it('lists its deliveries with their answers and sends one again as the server offers', async () => {
        const { calls } = installFetch({
            'GET /webhooks/w1': { body: hook() },
            'GET /webhooks/w1/deliveries': { body: { items: [delivery(), delivery({ id: 'd2', status: 'PENDING', sendAgain: false, httpStatus: null, failureCode: null })], pageInfo: { hasNextPage: false, nextCursor: null } } },
            'POST /webhook-deliveries/d1/send-again': { status: 202, body: { queued: 1, deliveryIds: ['d3'] } },
        });
        renderWorkspace(<WebhookDeliveryLog webhookId="w1" affordances={MANAGER} />);
        expect(await screen.findByText('Answered 404')).toBeInTheDocument();
        const again = screen.getAllByRole('button', { name: /^Send again the delivery of/ });
        expect(again).toHaveLength(1);
        fireEvent.click(again[0]!);
        await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/webhook-deliveries/d1/send-again')).toBe(true));
    });
});
