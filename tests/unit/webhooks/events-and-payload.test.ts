/**
 * What a webhook listens to and what a delivery carries (sub-phase 5.2c):
 * every catalogue event has one public name, and a payload speaks the API's
 * words (a status, never a state), carries no workspace id and no internal
 * chain, and names an item only by what the delivery read.
 */
import { AUTOMATION_EVENT_NAMES, RULE_SCOPED_AUTOMATION_EVENTS } from '@/app-layer/automation/events';
import { serializeEventData, serializeWebhookPayload, webhookActorOf } from '@/lib/api/v1/serialize';
import { eventGroupOf, isWebhookEvent, publicEventName, WEBHOOK_EVENT_NAMES, WEBHOOK_PUBLIC_EVENT_NAMES, WEBHOOK_TEST_EVENT, WEBHOOK_TEST_EVENT_NAME } from '@/lib/webhooks/events';
import { maskWebhookUrl } from '@/lib/webhooks/types';

describe('public event names', () => {
    const names = Object.values(WEBHOOK_PUBLIC_EVENT_NAMES);

    it('names every catalogue event once, as entity.verb in lower case', () => {
        expect(Object.keys(WEBHOOK_PUBLIC_EVENT_NAMES).sort()).toEqual([...AUTOMATION_EVENT_NAMES].sort());
        expect(new Set(names).size).toBe(names.length);
        for (const n of names) expect(n).toMatch(/^[a-z_]+\.[a-z_]+$/);
    });

    it('says status in public, never state', () => {
        expect(WEBHOOK_PUBLIC_EVENT_NAMES.WORK_ITEM_STATE_CHANGED).toBe('work_item.status_changed');
        expect(names.filter((n) => n.includes('state'))).toEqual([]);
    });

    it('never uses a word ADR 0006 keeps from webhooks', () => {
        for (const n of [...names, WEBHOOK_TEST_EVENT]) expect(n).not.toMatch(/(^|[._])(ping|hook|subscription|endpoint|replay|resend|retry)([._]|$)/);
    });

    it('knows its own events and the test event, and nothing else', () => {
        expect(isWebhookEvent('WORK_ITEM_CREATED')).toBe(true);
        expect(isWebhookEvent(WEBHOOK_TEST_EVENT_NAME)).toBe(false);
        expect(isWebhookEvent('toString')).toBe(false);
        expect(publicEventName(WEBHOOK_TEST_EVENT_NAME)).toBe('webhook.test');
        expect(publicEventName('COMMENT_ADDED')).toBe('comment.added');
        expect(eventGroupOf('CHECKLIST_SECTION_SIGNED')).toBe('checklist_section');
    });

    it('names the rule-scoped events of 5.1d but lets no webhook listen to them', () => {
        for (const name of RULE_SCOPED_AUTOMATION_EVENTS) {
            expect(isWebhookEvent(name)).toBe(false);
            expect(WEBHOOK_EVENT_NAMES).not.toContain(name);
        }
        expect(WEBHOOK_EVENT_NAMES.length).toBe(AUTOMATION_EVENT_NAMES.length - RULE_SCOPED_AUTOMATION_EVENTS.length);
        expect(publicEventName('WORK_ITEM_DUE')).toBe('work_item.due');
        expect(publicEventName('RULE_SCHEDULE_FIRED')).toBe('automation_rule.schedule_fired');
    });
});

describe('the payload', () => {
    it('renames the internal words and drops the workspace id and the chain', () => {
        expect(
            serializeEventData({ workItemId: 'i1', projectId: 'p1', fromStateId: 's1', toStateId: 's2', fromCategory: 'UNSTARTED', toCategory: 'STARTED', tenantId: 't1', __automationChain: ['r1'] }),
        ).toEqual({ workItemId: 'i1', projectId: 'p1', fromStatusId: 's1', toStatusId: 's2', fromStatusCategory: 'UNSTARTED', toStatusCategory: 'STARTED' });
    });

    it('is { type, id, occurredAt, workspace, actor, data } with the item named inside data', () => {
        const body = serializeWebhookPayload({
            deliveryKey: 'whd_0123',
            type: 'work_item.created',
            occurredAt: new Date('2026-12-01T10:00:00.000Z'),
            workspaceSlug: 'acme',
            actor: { kind: 'member', memberId: 'u1' },
            data: { workItemId: 'i1', projectId: 'p1', tenantId: 't1' },
            workItem: { id: 'i1', key: 'ISL-1', version: 1, title: 'Fix', statusName: 'Todo', projectKey: 'ISL' },
        });
        expect(body).toEqual({
            type: 'work_item.created',
            id: 'whd_0123',
            occurredAt: '2026-12-01T10:00:00.000Z',
            workspace: { slug: 'acme' },
            actor: { kind: 'member', memberId: 'u1' },
            data: { workItemId: 'i1', projectId: 'p1', workItem: { id: 'i1', key: 'ISL-1', version: 1, title: 'Fix', statusName: 'Todo', projectKey: 'ISL' } },
        });
        expect(JSON.stringify(body)).not.toContain('t1');
    });

    it('carries no workItem member for an event about no item', () => {
        const body = serializeWebhookPayload({ deliveryKey: 'whd_1', type: 'cycle.completed', occurredAt: '2026-12-01T10:00:00.000Z', workspaceSlug: 'acme', actor: { kind: 'system' }, data: { cycleId: 'c1' } });
        expect(body.data).toEqual({ cycleId: 'c1' });
    });

    it('says who caused the event in public words', () => {
        const sys = (id: string) => id.startsWith('sys_');
        expect(webhookActorOf('AUTOMATION', 'sys_t1', sys)).toEqual({ kind: 'automation' });
        expect(webhookActorOf('USER', 'sys_t1', sys)).toEqual({ kind: 'system' });
        expect(webhookActorOf('JOB', 'u1', sys)).toEqual({ kind: 'system' });
        expect(webhookActorOf('API_KEY', 'u1', sys)).toEqual({ kind: 'api_key', memberId: 'u1' });
        expect(webhookActorOf('USER', 'u1', sys)).toEqual({ kind: 'member', memberId: 'u1' });
        expect(webhookActorOf(null, null, sys)).toEqual({ kind: 'system' });
    });
});

describe('a URL shown in a list', () => {
    it('keeps the host and hides the path and query, which may carry a token', () => {
        expect(maskWebhookUrl('https://hooks.example.com/T0/B1/secret?token=x')).toBe('https://hooks.example.com/…');
        expect(maskWebhookUrl('https://hooks.example.com:8443/')).toBe('https://hooks.example.com:8443');
        expect(maskWebhookUrl('not a url')).toBe('…');
    });
});
