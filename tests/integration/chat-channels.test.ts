/**
 * Chat channels and Notify's posts to them, end to end against a fake Slack
 * (sub-phase 5.4b; docs/porting/maps/5.4.md, "Delivery" row 3, C13 to C15;
 * docs/chat.md, "Chat channels"; owner decisions 710 to 712):
 *
 *   - `/islestone channel add` and `channel remove` in a Slack channel, by a
 *     linked member holding `integrations.manage` (a Member refused and
 *     audited), the app invited first, a channel shared outside the
 *     organisation refused (decision 712), the name stored encrypted;
 *   - Settings → Chat's list and "Remove" under `integrations.manage`;
 *   - a rule's Notify naming channels: saved only by a holder of
 *     `integrations.manage` and only naming the workspace's channels; its
 *     execution queues one `chat-channel-post` after its bells commit and
 *     records what became of each channel; a flood stops at the hourly
 *     limits and queues no post past them;
 *   - the job: the words placed and the item's C12 fields under the rule's
 *     scope, plain text only, never the description; Slack's
 *     `not_in_channel` marking the channel REMOVED with one bell; a channel
 *     found shared before the post stopping it with one bell; a 429 retried
 *     after its `Retry-After`, at most three attempts;
 *   - the teardown removing the connection's channels.
 *
 * Every outbound call is `safeFetch` (mocked here: no request leaves the
 * process).
 */
import type { PrismaClient } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';

const mockJobs: Array<{ name: string; data: Record<string, unknown>; jobId?: string; delay?: number }> = [];
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async (name: string, data: Record<string, unknown>, opts?: { jobId?: string; delay?: number }) => {
        mockJobs.push({ name, data, jobId: opts?.jobId, delay: opts?.delay });
        return { id: `job-${mockJobs.length}` };
    },
    getQueue: () => ({ getJob: async () => null }),
}));
const safeFetchMock = jest.fn<Promise<Response>, [string, RequestInit | undefined]>();
jest.mock('@/app-layer/automation/webhook-safety', () => ({
    ...jest.requireActual('@/app-layer/automation/webhook-safety'),
    safeFetch: (url: string, init?: RequestInit) => safeFetchMock(url, init),
}));

import { getAutomationBus } from '@/app-layer/automation';
import { toDispatchPayload } from '@/app-layer/automation/bus-bootstrap';
import type { AutomationDomainEvent } from '@/app-layer/automation/event-contracts';
import { dispatchAutomationEvent } from '@/app-layer/automation/engine';
import type { AutomationEventDispatchPayload } from '@/app-layer/jobs/types';
import { ChatRepository } from '@/app-layer/repositories/ChatRepository';
import type { RequestContext } from '@/app-layer/types';
import { createAutomationRule, setAutomationSettings, updateAutomationRule } from '@/app-layer/usecases/automation-rule';
import { listChatChannels, removeChatChannel, runChatChannelPost, type ChatChannelPostInput } from '@/app-layer/usecases/chat-channel';
import { disconnectChatConnection, runChatTeardown } from '@/app-layer/usecases/chat-connection';
import { answerSlashCommand } from '@/app-layer/usecases/chat-slack';
import { createWorkItem, deleteWorkItem } from '@/app-layer/usecases/work-item';
import { verifyAuditChain } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { getPermissionsForRole } from '@/lib/permissions';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { createWorkItemWorkspace, type WorkItemWorkspace } from '../helpers/work-item-workspace';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `chch${Date.now().toString(36)}`;
const TAG_B = `${TAG}b`;
const APP = 'https://islestone.example.test';
const TEAM = 'TCHAN01';
const TEAM_B = 'TCHAN02';
const BOT_TOKEN = 'xoxb-channel-test-bot-token-never-real'; // pragma: allowlist secret
const CHANNEL = 'C0OPS01';
const OTHER_CHANNEL = 'C0OPS02';

interface SlackCall {
    method: string;
    body: Record<string, unknown>;
}

const events: AutomationDomainEvent[] = [];

/** Run every event the writes left behind, as the worker would. */
async function drain(at?: Date): Promise<void> {
    const now = at ? () => at : undefined;
    for (let steps = 0; ; steps += 1) {
        if (steps > 200) throw new Error('the automations did not settle');
        if (events.length > 0) {
            await dispatchAutomationEvent(toDispatchPayload(events.shift()!), now);
            continue;
        }
        const at2 = mockJobs.findIndex((j) => j.name === 'automation-event-dispatch');
        if (at2 < 0) return;
        const [next] = mockJobs.splice(at2, 1);
        await dispatchAutomationEvent(next!.data as unknown as AutomationEventDispatchPayload, now);
    }
}

describeFn('chat channels and Notify posts (5.4b)', () => {
    let prisma: PrismaClient;
    let ws: WorkItemWorkspace;
    let wsB: WorkItemWorkspace;
    let admin: RequestContext;
    let adminUserId: string;
    let connectionId = '';
    const calls: SlackCall[] = [];
    const slack = {
        /** `conversations.info`'s channel, per channel id. */
        channels: new Map<string, Record<string, unknown>>(),
        /** `chat.postMessage`'s next answers (status and body), first in first out; then `{ ok: true }`. */
        postAnswers: [] as Array<{ status: number; body: Record<string, unknown>; headers?: Record<string, string> }>,
        /** An error code `conversations.info` answers instead of the channel. */
        infoError: null as string | null,
    };

    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

    function fakeSlack() {
        safeFetchMock.mockImplementation(async (url, init) => {
            const u = new URL(url);
            expect(u.origin).toBe('https://slack.com');
            const method = u.pathname.replace('/api/', '');
            const headers = new Headers(init?.headers);
            expect(headers.get('authorization')).toBe(`Bearer ${BOT_TOKEN}`);
            const raw = String(init?.body ?? '');
            const body = headers.get('content-type')?.startsWith('application/json') ? (JSON.parse(raw) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(raw));
            calls.push({ method, body });
            switch (method) {
                case 'conversations.info': {
                    if (slack.infoError) return json({ ok: false, error: slack.infoError });
                    const channel = slack.channels.get(String(body.channel));
                    return channel ? json({ ok: true, channel }) : json({ ok: false, error: 'channel_not_found' });
                }
                case 'chat.postMessage': {
                    const next = slack.postAnswers.shift();
                    return next ? json(next.body, next.status, next.headers) : json({ ok: true, ts: '1700000000.000100' });
                }
                default:
                    return json({ ok: false, error: 'unknown_method' });
            }
        });
    }

    const internal = (id: string, name: string) => ({ id, name, is_member: true, is_ext_shared: false, is_archived: false });

    const command = (text: string, user: string, channel = CHANNEL, team = TEAM) =>
        answerSlashCommand({ team_id: team, user_id: user, channel_id: channel, command: '/islestone', text, trigger_id: `trig-${Math.random()}`, response_url: 'https://hooks.slack.com/commands/T/1/x' });

    async function connect(side: WorkItemWorkspace, team: string): Promise<string> {
        return runInTenantContext(side.owner, async (db) => {
            const row = await ChatRepository.createConnected(db, side.owner, { provider: 'SLACK', providerWorkspaceId: team, name: 'Acme Slack', token: BOT_TOKEN, grantedScopes: ['commands', 'chat:write'], connectedByUserId: side.owner.userId });
            await ChatRepository.createIdentity(db, side.owner, { connectionId: row.id, userId: side.owner.userId, providerUserId: `U${team.slice(1)}OWN` });
            await ChatRepository.createIdentity(db, side.owner, { connectionId: row.id, userId: side.memberUserId, providerUserId: `U${team.slice(1)}MEM` });
            return row.id;
        });
    }

    async function channelRow(providerChannelId: string) {
        return prisma.chatChannel.findFirst({ where: { tenantId: ws.tenantId, providerChannelId } });
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        process.env.NEXT_PUBLIC_APP_URL = APP;
        process.env.CHAT_SLACK = '1';
        process.env.SLACK_APP_ID = 'ACHANTEST';
        process.env.SLACK_CLIENT_ID = '1111.3333';
        process.env.SLACK_CLIENT_SECRET = 'chat-channel-test-client-secret'; // pragma: allowlist secret
        process.env.SLACK_SIGNING_SECRET = 'chat-channel-test-signing-secret-0123456789'; // pragma: allowlist secret
        ws = await createWorkItemWorkspace(prisma, TAG);
        wsB = await createWorkItemWorkspace(prisma, TAG_B);
        const adminUser = await prisma.user.create({ data: { email: `admin-${TAG}@example.test`, name: 'Ada Admin' } });
        await prisma.tenantMembership.create({ data: { tenantId: ws.tenantId, userId: adminUser.id, role: 'ADMIN' } });
        adminUserId = adminUser.id;
        admin = makeRequestContext('ADMIN', { tenantId: ws.tenantId, userId: adminUser.id, tenantSlug: TAG, requestId: `${TAG}-a` });
        connectionId = await connect(ws, TEAM);
        await connect(wsB, TEAM_B);
        getAutomationBus().setDispatcher((e) => {
            events.push(e);
        });
        fakeSlack();
    });

    beforeEach(async () => {
        calls.length = 0;
        mockJobs.length = 0;
        events.length = 0;
        slack.postAnswers.length = 0;
        await prisma.automationRule.updateMany({ where: { tenantId: ws.tenantId, deletedAt: null }, data: { status: 'ARCHIVED', deletedAt: new Date() } });
    });

    afterAll(async () => {
        getAutomationBus().reset();
        await resetDatabase(prisma);
    });

    it('`/islestone channel add`: a Member is refused and audited, the app is invited first, a shared channel is refused, and the Owner adds an internal one with its name encrypted', async () => {
        slack.channels.set(CHANNEL, internal(CHANNEL, 'ops'));
        // A Member does not hold integrations.manage.
        const refused = await command('channel add', `U${TEAM.slice(1)}MEM`);
        expect(String(refused?.text)).toMatch(/permission/i);
        expect(calls).toEqual([]);
        expect(await prisma.auditLog.count({ where: { tenantId: ws.tenantId, action: 'AUTHZ_DENIED', userId: ws.memberUserId } })).toBeGreaterThan(0);

        // The app is not in the channel yet.
        slack.channels.set(CHANNEL, { ...internal(CHANNEL, 'ops'), is_member: false });
        expect(String((await command('channel add', `U${TEAM.slice(1)}OWN`))?.text)).toMatch(/invite/i);
        // Shared with another organisation: refused (decision 712).
        slack.channels.set(CHANNEL, { ...internal(CHANNEL, 'ops'), is_ext_shared: true });
        expect(String((await command('channel add', `U${TEAM.slice(1)}OWN`))?.text)).toMatch(/shared/i);
        // Slack does not say whether it is shared: refused as shared.
        slack.channels.set(CHANNEL, { id: CHANNEL, name: 'ops', is_member: true });
        expect(String((await command('channel add', `U${TEAM.slice(1)}OWN`))?.text)).toMatch(/shared/i);
        // A direct message is not a channel.
        expect(String((await command('channel add', `U${TEAM.slice(1)}OWN`, 'D0DIRECT1'))?.text)).toBeTruthy();
        expect(await prisma.chatChannel.count({ where: { tenantId: ws.tenantId } })).toBe(0);

        slack.channels.set(CHANNEL, internal(CHANNEL, 'ops <b>room</b>'));
        const added = await command('channel add', `U${TEAM.slice(1)}OWN`);
        expect(added).toMatchObject({ response_type: 'in_channel' });
        const row = await channelRow(CHANNEL);
        expect(row).toMatchObject({ status: 'ENABLED', sharedOutside: false, addedByUserId: ws.owner.userId });
        expect(row!.nameEncrypted).toMatch(/^v2:/);
        expect(row!.nameEncrypted).not.toContain('ops');
        const audit = await prisma.auditLog.findMany({ where: { tenantId: ws.tenantId, action: 'CHAT_CHANNEL_ADDED' } });
        expect(audit).toHaveLength(1);
        expect(JSON.stringify(audit[0])).not.toContain('ops');
        // Adding it again changes nothing.
        expect((await command('channel add', `U${TEAM.slice(1)}OWN`))?.response_type).toBe('ephemeral');
        expect(await prisma.chatChannel.count({ where: { tenantId: ws.tenantId } })).toBe(1);
    });

    it('Settings → Chat lists the channels for a holder of integrations.manage, the name read back and sanitised; a Member is refused', async () => {
        const view = await listChatChannels(ws.owner);
        expect(view.channels).toHaveLength(1);
        expect(view.channels[0]).toMatchObject({ name: 'ops room', status: 'ENABLED', postable: true, addedBy: { userId: ws.owner.userId, name: 'Olive Owner' }, rules: { count: 0 } });
        await expect(listChatChannels(ws.member)).rejects.toMatchObject({ status: 403 });
        // Workspace B sees none of A's.
        expect((await listChatChannels(wsB.owner)).channels).toEqual([]);
    });

    it('a rule naming channels is saved only by a holder of integrations.manage and only naming the workspace’s own channels', async () => {
        const channelId = (await channelRow(CHANNEL))!.id;
        const config = { words: 'New: {key} {title}', chatChannelIds: [channelId] };
        const noIntegrations = makeRequestContext('ADMIN', {
            tenantId: ws.tenantId,
            userId: adminUserId,
            tenantSlug: TAG,
            requestId: `${TAG}-a2`,
            appPermissions: { ...getPermissionsForRole('ADMIN'), integrations: { view: true, manage: false } },
        });
        await expect(createAutomationRule(noIntegrations, { name: 'Post it', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'NOTIFY', actionConfig: config, status: 'ENABLED' })).rejects.toMatchObject({
            status: 400,
            details: { reason: 'ACTION_KEY_MISSING', keys: ['integrations.manage'] },
        });
        expect(await prisma.auditLog.count({ where: { tenantId: ws.tenantId, action: 'AUTHZ_DENIED', userId: adminUserId } })).toBe(1);
        // B's channel is not one of A's.
        const bChannel = await runInTenantContext(wsB.owner, async (db) => {
            const [conn] = await ChatRepository.connections(db, wsB.owner);
            return ChatRepository.createChannel(db, wsB.owner, { connectionId: conn!.id, providerChannelId: 'C0BETA01', name: 'beta', addedByUserId: wsB.owner.userId });
        });
        await expect(createAutomationRule(admin, { name: 'Post it', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'NOTIFY', actionConfig: { words: 'x', chatChannelIds: [bChannel.id] }, status: 'ENABLED' })).rejects.toMatchObject({ status: 404 });
        // A Notify naming nobody and no channel is refused.
        await expect(createAutomationRule(admin, { name: 'Nobody', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'NOTIFY', actionConfig: { words: 'x' }, status: 'ENABLED' })).rejects.toMatchObject({ status: 400 });
        const rule = await createAutomationRule(admin, { name: 'Post it', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'NOTIFY', actionConfig: config, status: 'ENABLED' });
        expect(rule.actionConfig).toMatchObject({ chatChannelIds: [channelId] });
        expect((await listChatChannels(ws.owner)).channels[0]!.rules).toMatchObject({ count: 1, workspaceRules: 1 });
    });

    it('a rule’s execution queues one post after its bells; the job posts the placed words and the item in plain text, never its description', async () => {
        const channelId = (await channelRow(CHANNEL))!.id;
        const rule = await createAutomationRule(admin, {
            name: 'Tell ops',
            projectId: ws.projectId,
            triggerEvent: 'WORK_ITEM_CREATED',
            actionType: 'NOTIFY',
            actionConfig: { words: 'New *bold* <@U1> item {key}: {title}', userIds: [ws.memberUserId], chatChannelIds: [channelId] },
            status: 'ENABLED',
        });
        const item = await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Pump broken', description: 'Secret description text' });
        await drain();
        const [execution] = await prisma.automationExecution.findMany({ where: { tenantId: ws.tenantId, ruleId: rule.id } });
        expect(execution!.status).toBe('SUCCEEDED');
        expect(execution!.outcomeJson).toMatchObject({ notified: 1, channels: [{ id: channelId, result: 'queued' }] });
        expect(await prisma.notification.count({ where: { tenantId: ws.tenantId, type: 'AUTOMATION_NOTICE', userId: ws.memberUserId } })).toBe(1);
        const posts = mockJobs.filter((j) => j.name === 'chat-channel-post');
        expect(posts).toHaveLength(1);
        expect(posts[0]!.jobId).not.toContain(':');
        expect(calls).toEqual([]);

        expect(await runChatChannelPost(posts[0]!.data as unknown as ChatChannelPostInput)).toBe('posted');
        expect(calls.map((c) => c.method)).toEqual(['conversations.info', 'chat.postMessage']);
        const sent = calls[1]!.body;
        expect(sent).toMatchObject({ channel: CHANNEL, unfurl_links: false, unfurl_media: false });
        const text = JSON.stringify(sent);
        expect(text).toContain(`${item.key}`);
        expect(text).toContain('Pump broken');
        expect(text).not.toContain('Secret description');
        expect(text).not.toContain('"mrkdwn"');
        expect(String(sent.text)).not.toContain('<@U1>');
        // Nothing of the post is stored.
        expect(JSON.stringify(await prisma.auditLog.findMany({ where: { tenantId: ws.tenantId, createdAt: { gte: execution!.createdAt } } }))).not.toContain('Pump broken');

        // The item deleted before the job runs: nothing is posted.
        calls.length = 0;
        await deleteWorkItem(ws.owner, item.id);
        expect(await runChatChannelPost(posts[0]!.data as unknown as ChatChannelPostInput)).toBe('skipped');
        expect(calls).toEqual([]);
        // A rule no longer naming the channel posts nothing.
        const changed = await updateAutomationRule(admin, rule.id, { actionConfig: { words: 'x', userIds: [ws.memberUserId], chatChannelIds: [] } }, rule.version);
        expect(changed.actionConfig).toMatchObject({ chatChannelIds: [] });
        expect(await runChatChannelPost({ ...(posts[0]!.data as unknown as ChatChannelPostInput), workItemId: null })).toBe('skipped');
        expect(calls).toEqual([]);
    });

    it('a flood stops at the hourly limits and queues no post past them', async () => {
        const channelId = (await channelRow(CHANNEL))!.id;
        await setAutomationSettings(ws.owner, { workspaceHourlyLimit: 50, ruleHourlyLimit: 2 }, undefined);
        try {
            const rule = await createAutomationRule(admin, { name: 'Flood ops', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'NOTIFY', actionConfig: { words: 'New {key}', chatChannelIds: [channelId] }, status: 'ENABLED' });
            for (let i = 0; i < 5; i += 1) await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: `Flood ${i}` });
            await drain(new Date('2031-03-04T10:30:00Z'));
            const runs = await prisma.automationExecution.findMany({ where: { tenantId: ws.tenantId, ruleId: rule.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
            expect(runs.map((r) => r.status)).toEqual(['SUCCEEDED', 'SUCCEEDED', 'SKIPPED', 'SKIPPED', 'SKIPPED']);
            expect(runs.slice(2).every((r) => r.failureReason === 'LIMIT_REACHED')).toBe(true);
            expect(mockJobs.filter((j) => j.name === 'chat-channel-post')).toHaveLength(2);
        } finally {
            await setAutomationSettings(ws.owner, { workspaceHourlyLimit: 5000, ruleHourlyLimit: 500 }, undefined);
        }
    });

    it('a 429 is retried after its Retry-After, at most three attempts; Slack’s not_in_channel marks the channel removed with one bell, and the rule then fails', async () => {
        const channelId = (await channelRow(CHANNEL))!.id;
        const rule = await createAutomationRule(admin, { name: 'Ops 429', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'NOTIFY', actionConfig: { words: 'New {key}', chatChannelIds: [channelId] }, status: 'ENABLED' });
        await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Throttled' });
        await drain();
        const job = mockJobs.find((j) => j.name === 'chat-channel-post')!.data as unknown as ChatChannelPostInput;
        mockJobs.length = 0;
        slack.postAnswers.push({ status: 429, body: { ok: false, error: 'ratelimited' }, headers: { 'Retry-After': '7' } });
        expect(await runChatChannelPost(job)).toBe('retried');
        expect(mockJobs).toEqual([expect.objectContaining({ name: 'chat-channel-post', delay: 7000, data: expect.objectContaining({ attempt: 2 }) })]);
        slack.postAnswers.push({ status: 429, body: { ok: false, error: 'ratelimited' }, headers: { 'Retry-After': '600' } });
        expect(await runChatChannelPost({ ...job, attempt: 2 })).toBe('retried');
        expect(mockJobs[1]).toMatchObject({ delay: 60_000, data: expect.objectContaining({ attempt: 3 }) });
        slack.postAnswers.push({ status: 500, body: { ok: false } });
        expect(await runChatChannelPost({ ...job, attempt: 3 })).toBe('failed');
        expect(mockJobs).toHaveLength(2);

        // Slack says the app was removed from the channel.
        slack.postAnswers.push({ status: 200, body: { ok: false, error: 'not_in_channel' } });
        expect(await runChatChannelPost(job)).toBe('removed');
        expect(await channelRow(CHANNEL)).toMatchObject({ status: 'REMOVED', removalReason: 'NOT_IN_CHANNEL' });
        const bells = await prisma.notification.findMany({ where: { tenantId: ws.tenantId, type: 'CHAT_CHANNEL_REMOVED' } });
        expect(bells.map((b) => b.userId).sort()).toEqual([adminUserId, ws.owner.userId].sort());
        // Once removed, a second job posts nothing and rings nobody.
        calls.length = 0;
        expect(await runChatChannelPost(job)).toBe('skipped');
        expect(calls).toEqual([]);
        expect(await prisma.notification.count({ where: { tenantId: ws.tenantId, type: 'CHAT_CHANNEL_REMOVED' } })).toBe(2);
        // The rule's next execution fails: no named channel takes a post.
        await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'After removal' });
        await drain();
        const last = (await prisma.automationExecution.findMany({ where: { tenantId: ws.tenantId, ruleId: rule.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }))[0]!;
        expect(last).toMatchObject({ status: 'FAILED', failureReason: 'CHAT_CHANNEL_GONE' });

        // `/islestone channel add` again brings it back.
        slack.channels.set(CHANNEL, internal(CHANNEL, 'ops'));
        expect((await command('channel add', `U${TEAM.slice(1)}OWN`))?.response_type).toBe('in_channel');
        expect(await channelRow(CHANNEL)).toMatchObject({ status: 'ENABLED', removalReason: null, id: channelId });
    });

    it('a channel Slack says is now shared outside stops taking posts before anything is posted, with one bell', async () => {
        const channelId = (await channelRow(CHANNEL))!.id;
        await createAutomationRule(admin, { name: 'Ops shared', triggerEvent: 'WORK_ITEM_CREATED', actionType: 'NOTIFY', actionConfig: { words: 'New {key}', chatChannelIds: [channelId] }, status: 'ENABLED' });
        await createWorkItem(ws.owner, { projectId: ws.projectId, typeId: ws.typeId, title: 'Now shared' });
        await drain();
        const job = mockJobs.find((j) => j.name === 'chat-channel-post')!.data as unknown as ChatChannelPostInput;
        slack.channels.set(CHANNEL, { ...internal(CHANNEL, 'ops'), is_ext_shared: true });
        calls.length = 0;
        expect(await runChatChannelPost(job)).toBe('shared');
        expect(calls.map((c) => c.method)).toEqual(['conversations.info']);
        expect(await channelRow(CHANNEL)).toMatchObject({ status: 'ENABLED', sharedOutside: true });
        expect(await prisma.auditLog.count({ where: { tenantId: ws.tenantId, action: 'CHAT_CHANNEL_SHARED' } })).toBe(1);
        const view = await listChatChannels(ws.owner);
        expect(view.channels.find((c) => c.id === channelId)).toMatchObject({ postable: false, sharedOutside: true });
        // Added again, then another of Slack's codes for the channel: it says nothing about the channel, so nothing is posted and the channel is kept.
        slack.channels.set(CHANNEL, internal(CHANNEL, 'ops'));
        expect((await command('channel add', `U${TEAM.slice(1)}OWN`))?.response_type).toBe('in_channel');
        expect(await channelRow(CHANNEL)).toMatchObject({ sharedOutside: false });
        slack.infoError = 'missing_scope';
        calls.length = 0;
        try {
            expect(await runChatChannelPost(job)).toBe('failed');
        } finally {
            slack.infoError = null;
        }
        expect(calls.map((c) => c.method)).toEqual(['conversations.info']);
        expect(await channelRow(CHANNEL)).toMatchObject({ status: 'ENABLED', sharedOutside: false });
        expect(await prisma.notification.count({ where: { tenantId: ws.tenantId, type: 'CHAT_CHANNEL_REMOVED' } })).toBe(4);
    });

    it('`/islestone channel remove` and Settings’ Remove delete the row, audited; a Member cannot remove one', async () => {
        slack.channels.set(OTHER_CHANNEL, internal(OTHER_CHANNEL, 'eng'));
        expect((await command('channel add', `U${TEAM.slice(1)}OWN`, OTHER_CHANNEL))?.response_type).toBe('in_channel');
        expect(String((await command('channel remove', `U${TEAM.slice(1)}MEM`, OTHER_CHANNEL))?.text)).toMatch(/permission/i);
        expect((await command('channel remove', `U${TEAM.slice(1)}OWN`, OTHER_CHANNEL))?.response_type).toBe('in_channel');
        expect(await channelRow(OTHER_CHANNEL)).toBeNull();
        expect((await command('channel remove', `U${TEAM.slice(1)}OWN`, OTHER_CHANNEL))?.response_type).toBe('ephemeral');

        const channelId = (await channelRow(CHANNEL))!.id;
        await expect(removeChatChannel(ws.member, channelId)).rejects.toMatchObject({ status: 403 });
        await expect(removeChatChannel(wsB.owner, channelId)).rejects.toMatchObject({ status: 404 });
        await removeChatChannel(ws.owner, channelId);
        expect(await channelRow(CHANNEL)).toBeNull();
        const removed = await prisma.auditLog.findMany({ where: { tenantId: ws.tenantId, action: 'CHAT_CHANNEL_REMOVED' } });
        expect(removed.length).toBeGreaterThanOrEqual(3);
    });

    it('the teardown removes the connection’s channels before the connection', async () => {
        slack.channels.set(CHANNEL, internal(CHANNEL, 'ops'));
        expect((await command('channel add', `U${TEAM.slice(1)}OWN`))?.response_type).toBe('in_channel');
        await disconnectChatConnection(ws.owner, connectionId);
        safeFetchMock.mockImplementationOnce(async () => json({ ok: true }));
        await runChatTeardown({ tenantId: ws.tenantId, connectionId });
        fakeSlack();
        expect(await prisma.chatChannel.count({ where: { tenantId: ws.tenantId } })).toBe(0);
        expect(await prisma.chatConnection.count({ where: { id: connectionId } })).toBe(0);
        const torn = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: ws.tenantId, action: 'CHAT_TORN_DOWN' } });
        expect(JSON.stringify(torn.metadataJson)).toContain('channelsRemoved');
    });

    it('leaves both audit chains whole', async () => {
        for (const side of [ws, wsB]) expect((await verifyAuditChain(side.tenantId)).valid).toBe(true);
    });
});
