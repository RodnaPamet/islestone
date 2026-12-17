/**
 * Slack, end to end against a fake Slack (sub-phase 5.4a; docs/porting/maps/
 * 5.4.md; ADR 0022; owner decisions 698 to 713): an Owner connects a Slack
 * workspace through the install flow, a member links their own Slack user by
 * signing in with Slack (the ID token verified against a key set the fake
 * publishes), and the member's acts from Slack run as the member: "Create
 * work item" on a message, `/islestone new`, the modal's submit through
 * `createWorkItemInTx` with the link back, item previews built for the
 * poster and never in a shared channel; and Slack's uninstall, the
 * disconnect and its teardown, and the end of the links when the member's
 * sessions are revoked.
 *
 * Every outbound call is `safeFetch` (mocked here, so no request leaves the
 * process); every Slack request reaches the receivers signed by the signing
 * secret over its raw body, as Slack signs it.
 */
import { NextRequest } from 'next/server';
import type { PrismaClient, Role } from '@prisma/client';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { DB_AVAILABLE } from './db-helper';

const mockAuth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => mockAuth() }));
const mockQueued: Array<{ name: string; data: Record<string, unknown>; jobId?: string }> = [];
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => {
        mockQueued.push({ name, data, jobId: opts?.jobId });
        return { id: `job-${mockQueued.length}` };
    },
}));
const safeFetchMock = jest.fn<Promise<Response>, [string, RequestInit | undefined]>();
jest.mock('@/app-layer/automation/webhook-safety', () => ({
    ...jest.requireActual('@/app-layer/automation/webhook-safety'),
    safeFetch: (url: string, init?: RequestInit) => safeFetchMock(url, init),
}));

import { disconnectChatConnection, runChatTeardown, stopChatConnectionAtProvider } from '@/app-layer/usecases/chat-connection';
import { endChatLinksOfPerson, unlinkChatIdentity } from '@/app-layer/usecases/chat-identity';
import { runChatPreview } from '@/app-layer/usecases/chat-slack';
import type { RequestContext } from '@/app-layer/types';
import { verifyAuditChain } from '@/lib/audit';
import { _clearSigningKeysCache } from '@/lib/chat/id-token';
import { slackSignatureOf } from '@/lib/chat/slack/signature';
import { disconnectRedis } from '@/lib/redis';
import { getPermissionsForRole } from '@/lib/permissions';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { startStatementCounter, type StatementCounter } from '../helpers/statement-counter';
import { makeRequestContext } from '../helpers/make-context';
import { seedWorkWorld, type WorkWorld } from '../helpers/work-fixture';

const REDIS_URL = process.env.REDIS_URL;
if (!REDIS_URL && process.env.ALLOW_REDIS_SKIP !== '1') {
    throw new Error('[chat-slack] REDIS_URL is not set: the callbacks claim their state once in Redis. Set REDIS_URL, or ALLOW_REDIS_SKIP=1 to skip this suite locally.');
}
const describeFn = DB_AVAILABLE && REDIS_URL ? describe : describe.skip;

// Event ids are remembered in Redis for two hours: each run uses its own.
const RUN = Date.now().toString(36).toUpperCase();
const APP = 'https://islestone.example.test';
const SIGNING_SECRET = 'chat-slack-test-signing-secret-0123456789'; // pragma: allowlist secret
const CLIENT_ID = '1111.2222';
const APP_ID = 'ACHATTEST1';
const TEAM = 'TACME01';
const TEAM_B = 'TBETA01';
const BOT_TOKEN = 'xoxb-test-bot-token-never-real'; // pragma: allowlist secret
const SUFFIX = Date.now().toString(36);

type Who = 'OWNER' | 'MEG' | 'VIC';
interface Side {
    tenantId: string;
    slug: string;
    users: Record<Who, string>;
    world: WorkWorld;
}

interface SlackCall {
    method: string;
    auth: string | null;
    body: Record<string, unknown>;
}

describeFn('Slack, end to end against a fake Slack', () => {
    let prisma: PrismaClient;
    const a = {} as Side;
    const b = {} as Side;
    const roles: Record<Who, Role> = { OWNER: 'OWNER', MEG: 'MEMBER', VIC: 'VIEWER' };
    const calls: SlackCall[] = [];
    const responseUrlPosts: Array<{ url: string; body: Record<string, unknown> }> = [];
    const slack = {
        installTeam: TEAM,
        signedInUser: 'UMEG01',
        signedInTeam: TEAM,
        oidcNonce: '',
        channelShared: false,
        refuseCalls: false,
    };
    let keys: { publicJwk: Record<string, unknown>; privateKey: CryptoKey };
    /** Statements counted from an act's start to Slack's `views.open` (owner decision 783). */
    let counter: StatementCounter | null = null;
    const statementsAtViewsOpen: Array<readonly string[]> = [];

    const ctxOf = (side: Side, who: Who): RequestContext =>
        makeRequestContext(roles[who], { tenantId: side.tenantId, tenantSlug: side.slug, userId: side.users[who], appPermissions: getPermissionsForRole(roles[who]), requestId: `chat-${who}-${Math.random()}` });

    const sessionAs = (side: Side, who: Who) =>
        mockAuth.mockImplementation(async () => ({
            user: { id: side.users[who], email: `${who.toLowerCase()}-${side.slug}@example.test`, name: who, image: null, role: roles[who], tenantId: side.tenantId, memberships: [{ slug: side.slug, role: roles[who], tenantId: side.tenantId }], orgMemberships: [], mfaPendingTenantIds: [] },
            expires: new Date(Date.now() + 3_600_000).toISOString(),
        }));

    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

    async function idToken(nonce: string, user: string, team: string): Promise<string> {
        return new SignJWT({ nonce, 'https://slack.com/user_id': user, 'https://slack.com/team_id': team })
            .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
            .setIssuer('https://slack.com')
            .setAudience(CLIENT_ID)
            .setSubject(user)
            .setIssuedAt()
            .setExpirationTime('5m')
            .sign(keys.privateKey);
    }

    function fakeSlack() {
        safeFetchMock.mockImplementation(async (url, init) => {
            const u = new URL(url);
            if (u.hostname === 'hooks.slack.com') {
                responseUrlPosts.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
                return new Response('ok', { status: 200 });
            }
            if (url === 'https://slack.com/openid/connect/keys') return json({ keys: [keys.publicJwk] });
            expect(u.origin).toBe('https://slack.com');
            const method = u.pathname.replace('/api/', '');
            const headers = new Headers(init?.headers);
            const raw = String(init?.body ?? '');
            const body = headers.get('content-type')?.startsWith('application/json') ? (JSON.parse(raw) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(raw));
            calls.push({ method, auth: headers.get('authorization'), body });
            if (slack.refuseCalls) return json({ ok: false, error: 'token_revoked' });
            switch (method) {
                case 'oauth.v2.access':
                    return json({ ok: true, access_token: BOT_TOKEN, token_type: 'bot', scope: 'commands,chat:write,links:read,links:write,users:read,channels:read,groups:read', app_id: APP_ID, team: { id: slack.installTeam, name: '<b>Acme</b> Slack' }, is_enterprise_install: false });
                case 'openid.connect.token':
                    return json({ ok: true, id_token: await idToken(slack.oidcNonce, slack.signedInUser, slack.signedInTeam) });
                case 'views.open':
                    if (counter) statementsAtViewsOpen.push([...counter.statements]);
                    return json({ ok: true, view: { id: 'V1' } });
                case 'chat.getPermalink':
                    return json({ ok: true, permalink: 'https://acme.slack.com/archives/C0CHAN1/p1700000000000100' });
                case 'conversations.info':
                    return json({ ok: true, channel: { id: body.channel, is_ext_shared: slack.channelShared } });
                case 'users.info':
                    return json({ ok: true, user: { id: body.user, profile: { display_name: 'Ana Display' } } });
                case 'chat.unfurl':
                case 'chat.postEphemeral':
                case 'apps.uninstall':
                    return json({ ok: true });
                default:
                    return json({ ok: false, error: 'unknown_method' });
            }
        });
    }

    function signedRequest(path: string, body: string, contentType = 'application/x-www-form-urlencoded'): NextRequest {
        const ts = Math.floor(Date.now() / 1000);
        return new NextRequest(`${APP}${path}`, {
            method: 'POST',
            body,
            headers: { 'content-type': contentType, 'x-slack-request-timestamp': String(ts), 'x-slack-signature': slackSignatureOf(SIGNING_SECRET, ts, body), 'x-forwarded-for': '10.9.9.9' },
        });
    }

    async function seed(side: Side, slug: string, prefix: string) {
        side.slug = slug;
        side.tenantId = (await createTenantWithDek({ name: slug, slug })).id;
        side.users = {} as Record<Who, string>;
        for (const w of Object.keys(roles) as Who[]) {
            const u = await prisma.user.create({ data: { email: `${w.toLowerCase()}-${slug}@example.test`, name: w } });
            await prisma.tenantMembership.create({ data: { tenantId: side.tenantId, userId: u.id, role: roles[w] } });
            side.users[w] = u.id;
        }
        side.world = await seedWorkWorld(prisma, side.tenantId, { keyPrefix: prefix });
    }

    async function connect(side: Side, team: string): Promise<string> {
        sessionAs(side, 'OWNER');
        slack.installTeam = team;
        const start = (await import('@/app/api/t/[tenantSlug]/chat/connections/slack/route')).POST;
        const res = await start(new NextRequest(`${APP}/api/t/${side.slug}/chat/connections/slack`, { method: 'POST', headers: { 'x-forwarded-for': '10.1.1.1' } }), { params: Promise.resolve({ tenantSlug: side.slug }) });
        expect(res.status).toBe(200);
        const { authorizeUrl } = (await res.json()) as { authorizeUrl: string };
        const authorize = new URL(authorizeUrl);
        expect(authorize.origin).toBe('https://slack.com');
        expect(authorize.searchParams.get('scope')).toBe('commands,chat:write,links:read,links:write,users:read,channels:read,groups:read');
        const sealed = /isl_chat_connect=([^;]+)/.exec(res.headers.get('set-cookie')!)![1]!;
        const callback = (await import('@/app/api/integrations/chat/slack/callback/route')).GET;
        const back = await callback(
            new NextRequest(`${APP}/api/integrations/chat/slack/callback?code=install-code&state=${authorize.searchParams.get('state')}`, { headers: { cookie: `isl_chat_connect=${sealed}` } }),
            undefined as never,
        );
        expect(back.status).toBe(307);
        expect(back.headers.get('location')).toBe(`${APP}/t/${side.slug}/settings/chat?slack=connected`);
        const row = await prisma.chatConnection.findFirstOrThrow({ where: { tenantId: side.tenantId, providerWorkspaceId: team } });
        return row.id;
    }

    async function link(side: Side, who: Who, connectionId: string, slackUser: string, team = TEAM): Promise<string> {
        sessionAs(side, who);
        const start = (await import('@/app/api/t/[tenantSlug]/chat/identities/link/route')).POST;
        const res = await start(
            new NextRequest(`${APP}/api/t/${side.slug}/chat/identities/link`, { method: 'POST', body: JSON.stringify({ connectionId }), headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.1.1.2' } }),
            { params: Promise.resolve({ tenantSlug: side.slug }) },
        );
        expect(res.status).toBe(200);
        const authorize = new URL(((await res.json()) as { authorizeUrl: string }).authorizeUrl);
        expect(authorize.pathname).toBe('/openid/connect/authorize');
        expect(authorize.searchParams.get('scope')).toBe('openid profile');
        slack.oidcNonce = authorize.searchParams.get('nonce')!;
        slack.signedInUser = slackUser;
        slack.signedInTeam = team;
        const sealed = /isl_chat_link=([^;]+)/.exec(res.headers.get('set-cookie')!)![1]!;
        const callback = (await import('@/app/api/integrations/chat/slack/identity-callback/route')).GET;
        const back = await callback(
            new NextRequest(`${APP}/api/integrations/chat/slack/identity-callback?code=oidc-code&state=${authorize.searchParams.get('state')}`, { headers: { cookie: `isl_chat_link=${sealed}` } }),
            undefined as never,
        );
        return new URL(back.headers.get('location')!).searchParams.get('slack')!;
    }

    function shortcutBody(user: string, text: string, team = TEAM): string {
        return new URLSearchParams({
            payload: JSON.stringify({
                type: 'message_action',
                callback_id: 'create_work_item',
                trigger_id: `trigger-${Math.random()}`,
                response_url: 'https://hooks.slack.com/actions/TACME01/1/abc',
                team: { id: team },
                user: { id: user },
                channel: { id: 'C0CHAN1' },
                message: { ts: '1700000000.000100', text, user: 'UOTHER1' },
            }),
        }).toString();
    }

    function submitBody(user: string, privateMetadata: string, values: { projectId?: string; typeId?: string; title?: string; description?: string }): string {
        return new URLSearchParams({
            payload: JSON.stringify({
                type: 'view_submission',
                team: { id: TEAM },
                user: { id: user },
                view: {
                    callback_id: 'islestone_create_work_item',
                    private_metadata: privateMetadata,
                    state: {
                        values: {
                            project: { project_value: { type: 'static_select', selected_option: values.projectId ? { value: values.projectId } : null } },
                            type: { type_value: { type: 'static_select', selected_option: values.typeId ? { value: values.typeId } : null } },
                            title: { title_value: { type: 'plain_text_input', value: values.title ?? null } },
                            description: { description_value: { type: 'plain_text_input', value: values.description ?? null } },
                        },
                    },
                },
            }),
        }).toString();
    }

    const interactions = async () => (await import('@/app/api/chat/slack/interactions/route')).POST;
    const events = async () => (await import('@/app/api/chat/slack/events/route')).POST;
    const commands = async () => (await import('@/app/api/chat/slack/commands/route')).POST;

    let connectionA = '';

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        process.env.NEXT_PUBLIC_APP_URL = APP;
        process.env.CHAT_SLACK = '1';
        process.env.SLACK_APP_ID = APP_ID;
        process.env.SLACK_CLIENT_ID = CLIENT_ID;
        process.env.SLACK_CLIENT_SECRET = 'chat-slack-test-client-secret'; // pragma: allowlist secret
        process.env.SLACK_SIGNING_SECRET = SIGNING_SECRET;
        const pair = await generateKeyPair('RS256', { extractable: true });
        keys = { publicJwk: { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }, privateKey: pair.privateKey };
        _clearSigningKeysCache();
        fakeSlack();
        await seed(a, `chat-a-${SUFFIX}`, 'CHA');
        await seed(b, `chat-b-${SUFFIX}`, 'CHB');
    });

    afterAll(async () => {
        await resetDatabase(prisma);
        await disconnectRedis();
    });

    beforeEach(() => {
        calls.length = 0;
        responseUrlPosts.length = 0;
        mockQueued.length = 0;
        slack.refuseCalls = false;
        slack.channelShared = false;
    });

    it('an Owner connects the Slack workspace: the bot token stored encrypted, the name sanitised, audited, and the same Slack team refused to another workspace', async () => {
        connectionA = await connect(a, TEAM);
        expect(calls.map((c) => c.method)).toEqual(['oauth.v2.access']);
        expect(calls[0]!.auth).toMatch(/^Basic /);
        const raw = await prisma.chatConnection.findUniqueOrThrow({ where: { id: connectionA } });
        expect(raw.state).toBe('CONNECTED');
        expect(raw.tokenEncrypted).toMatch(/^v2:/);
        expect(raw.tokenEncrypted).not.toContain(BOT_TOKEN);
        expect(raw.nameEncrypted).toMatch(/^v2:/);
        sessionAs(a, 'OWNER');
        const list = (await import('@/app/api/t/[tenantSlug]/chat/connections/route')).GET;
        const view = (await (await list(new NextRequest(`${APP}/api/t/${a.slug}/chat/connections`), { params: Promise.resolve({ tenantSlug: a.slug }) })).json()) as { connections: Array<{ name: string }> };
        expect(view.connections.map((c) => c.name)).toEqual(['Acme Slack']);
        const audit = await prisma.auditLog.findMany({ where: { tenantId: a.tenantId, action: 'CHAT_CONNECTED' } });
        expect(audit).toHaveLength(1);
        expect(JSON.stringify(audit[0])).not.toContain(BOT_TOKEN);

        // The same Slack team, installed from workspace B, belongs to A already.
        sessionAs(b, 'OWNER');
        slack.installTeam = TEAM;
        const start = (await import('@/app/api/t/[tenantSlug]/chat/connections/slack/route')).POST;
        const res = await start(new NextRequest(`${APP}/api/t/${b.slug}/chat/connections/slack`, { method: 'POST', headers: { 'x-forwarded-for': '10.1.1.3' } }), { params: Promise.resolve({ tenantSlug: b.slug }) });
        const authorize = new URL(((await res.json()) as { authorizeUrl: string }).authorizeUrl);
        const sealed = /isl_chat_connect=([^;]+)/.exec(res.headers.get('set-cookie')!)![1]!;
        const callback = (await import('@/app/api/integrations/chat/slack/callback/route')).GET;
        const back = await callback(new NextRequest(`${APP}/api/integrations/chat/slack/callback?code=c2&state=${authorize.searchParams.get('state')}`, { headers: { cookie: `isl_chat_connect=${sealed}` } }), undefined as never);
        expect(back.headers.get('location')).toContain('slack=in_use');
        expect(await prisma.chatConnection.count({ where: { tenantId: b.tenantId } })).toBe(0);
        // The same state is not taken twice.
        const again = await callback(new NextRequest(`${APP}/api/integrations/chat/slack/callback?code=c3&state=${authorize.searchParams.get('state')}`, { headers: { cookie: `isl_chat_connect=${sealed}` } }), undefined as never);
        expect(again.headers.get('location')).toContain('slack=failed');
    });

    it('a member links their own Slack user by signing in with Slack; the ID token is verified, and a token for another person or nonce is refused', async () => {
        expect(await link(a, 'MEG', connectionA, 'UMEG01')).toBe('linked');
        expect(calls.map((c) => c.method)).toEqual(['openid.connect.token']);
        const identity = await prisma.chatIdentity.findFirstOrThrow({ where: { tenantId: a.tenantId, userId: a.users.MEG } });
        expect(identity.providerUserId).toBe('UMEG01');
        expect(await prisma.auditLog.count({ where: { tenantId: a.tenantId, action: 'CHAT_ACCOUNT_LINKED' } })).toBe(1);

        // Another member signing in as the same Slack user: in use.
        expect(await link(a, 'VIC', connectionA, 'UMEG01')).toBe('in_use');
        // A Slack team this workspace is not connected to: not connected.
        expect(await link(a, 'VIC', connectionA, 'UVIC01', 'TOTHER9')).toBe('not_connected');
        // A token signed for another nonce: refused.
        const realNonce = slack.oidcNonce;
        safeFetchMock.mockImplementationOnce(async () => json({ ok: true, id_token: await idToken('a-different-nonce', 'UVIC01', TEAM) }));
        sessionAs(a, 'VIC');
        const start = (await import('@/app/api/t/[tenantSlug]/chat/identities/link/route')).POST;
        const res = await start(
            new NextRequest(`${APP}/api/t/${a.slug}/chat/identities/link`, { method: 'POST', body: JSON.stringify({ connectionId: connectionA }), headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.1.1.4' } }),
            { params: Promise.resolve({ tenantSlug: a.slug }) },
        );
        const authorize = new URL(((await res.json()) as { authorizeUrl: string }).authorizeUrl);
        expect(authorize.searchParams.get('nonce')).not.toBe(realNonce);
        const sealed = /isl_chat_link=([^;]+)/.exec(res.headers.get('set-cookie')!)![1]!;
        const callback = (await import('@/app/api/integrations/chat/slack/identity-callback/route')).GET;
        const back = await callback(new NextRequest(`${APP}/api/integrations/chat/slack/identity-callback?code=x&state=${authorize.searchParams.get('state')}`, { headers: { cookie: `isl_chat_link=${sealed}` } }), undefined as never);
        expect(back.headers.get('location')).toContain('slack=refused');
        fakeSlack();
        expect(await prisma.chatIdentity.count({ where: { tenantId: a.tenantId, userId: a.users.VIC } })).toBe(0);
        // The viewer links properly too (they read; they cannot create).
        expect(await link(a, 'VIC', connectionA, 'UVIC01')).toBe('linked');
    });

    it('a request not signed by the signing secret is refused before anything is read', async () => {
        const post = await interactions();
        const body = shortcutBody('UMEG01', 'hello');
        const forged = new NextRequest(`${APP}/api/chat/slack/interactions`, {
            method: 'POST',
            body,
            headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': String(Math.floor(Date.now() / 1000)), 'x-slack-signature': slackSignatureOf('another-secret', Math.floor(Date.now() / 1000), body) },
        });
        expect((await post(forged, undefined as never)).status).toBe(401);
        const stale = Math.floor(Date.now() / 1000) - 600;
        const old = new NextRequest(`${APP}/api/chat/slack/interactions`, {
            method: 'POST',
            body,
            headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': String(stale), 'x-slack-signature': slackSignatureOf(SIGNING_SECRET, stale, body) },
        });
        expect((await post(old, undefined as never)).status).toBe(401);
        expect(calls).toEqual([]);
    });

    it('"Create work item" on a message opens the form for the linked member, the text plain with people by name; the submit creates the item as the member with the link back', async () => {
        const post = await interactions();
        const res = await post(signedRequest('/api/chat/slack/interactions', shortcutBody('UMEG01', 'Pump broken <@UANA01>\nsecond line &amp; more')), undefined as never);
        expect(res.status).toBe(200);
        expect(calls.map((c) => c.method).sort()).toEqual(['users.info', 'views.open']);
        const open = calls.find((c) => c.method === 'views.open')!;
        expect(open.auth).toBe(`Bearer ${BOT_TOKEN}`);
        const view = open.body.view as { private_metadata: string; blocks: Array<{ block_id?: string; element?: { initial_value?: string; options?: Array<{ value: string }> } }> };
        expect(view.blocks.find((x) => x.block_id === 'title')!.element!.initial_value).toBe('Pump broken @Ana Display');
        expect(view.blocks.find((x) => x.block_id === 'description')!.element!.initial_value).toBe('Pump broken @Ana Display\nsecond line & more');
        expect(view.blocks.find((x) => x.block_id === 'project')!.element!.options!.map((o) => o.value)).toEqual([a.world.projectId]);

        calls.length = 0;
        const submit = await post(
            signedRequest('/api/chat/slack/interactions', submitBody('UMEG01', view.private_metadata, { projectId: a.world.projectId, typeId: a.world.typeId, title: 'Pump broken', description: 'From Slack' })),
            undefined as never,
        );
        const answer = (await submit.json()) as { response_action: string; view: { blocks: Array<{ text: { text: string } }> } };
        expect(answer.response_action).toBe('update');
        expect(answer.view.blocks[0]!.text.text).toBe('CHA-1 created: Pump broken');
        const item = await prisma.workItem.findFirstOrThrow({ where: { tenantId: a.tenantId, projectId: a.world.projectId, number: 1 } });
        expect(item.createdByUserId).toBe(a.users.MEG);
        const links = await prisma.workItemLink.findMany({ where: { workItemId: item.id } });
        expect(links.map((l) => [l.type, l.location])).toEqual([['URL', 'https://acme.slack.com/archives/C0CHAN1/p1700000000000100']]);
        const created = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: a.tenantId, action: 'WORK_ITEM_CREATED', entityId: item.id } });
        expect(created.userId).toBe(a.users.MEG);
        expect(JSON.stringify(created.metadataJson ?? created.detailsJson)).toContain('slack');
        const identity = await prisma.chatIdentity.findFirstOrThrow({ where: { userId: a.users.MEG } });
        expect(identity.lastActedAt).not.toBeNull();
    });

    it('the form opens after at most four statements, from the message menu and from /islestone new (rule 30, decision 783)', async () => {
        const post = await interactions();
        const command = await commands();
        // Warm the process's caches (the workspace's key, the client's first connection), as every act after the first finds them.
        await post(signedRequest('/api/chat/slack/interactions', shortcutBody('UMEG01', 'warm')), undefined as never);
        statementsAtViewsOpen.length = 0;
        counter = startStatementCounter();
        try {
            await post(signedRequest('/api/chat/slack/interactions', shortcutBody('UMEG01', 'Pump broken <@UANA01>')), undefined as never);
            counter.reset();
            const slash = new URLSearchParams({ command: '/islestone', text: 'new Valve leaks', team_id: TEAM, user_id: 'UMEG01', channel_id: 'C0CHAN1', trigger_id: `trigger-${Math.random()}`, response_url: 'https://hooks.slack.com/commands/TACME01/1/abc' }).toString();
            const res = await command(signedRequest('/api/chat/slack/commands', slash), undefined as never);
            expect(res.status).toBe(200);
        } finally {
            counter.stop();
            counter = null;
        }
        expect(statementsAtViewsOpen).toHaveLength(2);
        for (const before of statementsAtViewsOpen) {
            // The connection with its workspace, token, link and member; the tenant transaction's set_config; the projects; the types.
            expect(before.length).toBeLessThanOrEqual(4);
        }
    });

    it('the submit refuses what the member may not do, beside the field, and creates nothing', async () => {
        const post = await interactions();
        const meta = JSON.stringify({ v: 1, c: connectionA });
        const noTitle = await post(signedRequest('/api/chat/slack/interactions', submitBody('UMEG01', meta, { projectId: a.world.projectId, typeId: a.world.typeId, title: '  ' })), undefined as never);
        expect(await noTitle.json()).toEqual({ response_action: 'errors', errors: { title: 'Give the work item a title.' } });
        // Another workspace's project is not one the member can see.
        const otherProject = await post(signedRequest('/api/chat/slack/interactions', submitBody('UMEG01', meta, { projectId: b.world.projectId, typeId: a.world.typeId, title: 'X' })), undefined as never);
        expect(((await otherProject.json()) as { response_action: string }).response_action).toBe('errors');
        // A Viewer is linked, but creating is refused and audited.
        const viewer = await post(signedRequest('/api/chat/slack/interactions', submitBody('UVIC01', meta, { projectId: a.world.projectId, typeId: a.world.typeId, title: 'Viewer item' })), undefined as never);
        expect(await viewer.json()).toEqual({ response_action: 'errors', errors: { project: 'You do not have permission to do this in Islestone.' } });
        expect(await prisma.workItem.count({ where: { tenantId: b.tenantId } })).toBe(0);
        expect(await prisma.workItem.count({ where: { tenantId: a.tenantId } })).toBe(1);
        const denied = await prisma.auditLog.findFirst({ where: { tenantId: a.tenantId, action: 'AUTHZ_DENIED', userId: a.users.VIC } });
        expect(denied).not.toBeNull();
    });

    it('an unlinked Slack user is answered with the link prompt, to them alone, and nothing is opened', async () => {
        const post = await interactions();
        await post(signedRequest('/api/chat/slack/interactions', shortcutBody('USTRANGER1', 'hi')), undefined as never);
        expect(calls).toEqual([]);
        expect(responseUrlPosts).toHaveLength(1);
        expect(responseUrlPosts[0]!.body).toMatchObject({ response_type: 'ephemeral', replace_original: false });
        expect(String(responseUrlPosts[0]!.body.text)).toContain(`${APP}/t/${a.slug}/account/chat`);
        // A Slack team no workspace connected: nothing at all.
        await post(signedRequest('/api/chat/slack/interactions', shortcutBody('UMEG01', 'hi', 'TNOBODY1')), undefined as never);
        expect(responseUrlPosts).toHaveLength(1);
    });

    it('`/islestone new <title>` opens the same form, and `/islestone` answers help', async () => {
        const post = await commands();
        const command = (text: string, user = 'UMEG01') =>
            new URLSearchParams({ team_id: TEAM, user_id: user, channel_id: 'C0CHAN1', command: '/islestone', text, trigger_id: 'trig-1', response_url: 'https://hooks.slack.com/commands/TACME01/1/x' }).toString();
        const res = await post(signedRequest('/api/chat/slack/commands', command('new Order valves')), undefined as never);
        expect(res.status).toBe(200);
        const open = calls.find((c) => c.method === 'views.open')!;
        const view = open.body.view as { blocks: Array<{ block_id?: string; element?: { initial_value?: string } }>; private_metadata: string };
        expect(view.blocks.find((x) => x.block_id === 'title')!.element!.initial_value).toBe('Order valves');
        expect(JSON.parse(view.private_metadata)).toEqual({ v: 1, c: connectionA });
        const help = await post(signedRequest('/api/chat/slack/commands', command('')), undefined as never);
        expect(((await help.json()) as { text: string }).text).toContain('/islestone new');
        const unlinked = await post(signedRequest('/api/chat/slack/commands', command('new X', 'USTRANGER1')), undefined as never);
        expect(((await unlinked.json()) as { text: string }).text).toContain('Link your Islestone account');
    });

    it('a shared link is previewed for the poster in an internal channel, never in a shared one, and an unlinked poster gets the prompt alone', async () => {
        const post = await events();
        const event = (user: string, eventId: string) =>
            JSON.stringify({
                type: 'event_callback',
                team_id: TEAM,
                event_id: eventId,
                event: { type: 'link_shared', channel: 'C0CHAN1', user, unfurl_id: 'unf-1', source: 'conversations_history', message_ts: '1700000000.000200', links: [{ url: `${APP}/t/${a.slug}/work-items/CHA-1` }, { url: `${APP}/t/${b.slug}/work-items/CHB-1` }] },
            });
        const res = await post(signedRequest('/api/chat/slack/events', event('UMEG01', `Ev0PREVIEW${RUN}`), 'application/json'), undefined as never);
        expect(res.status).toBe(200);
        expect(calls).toEqual([]);
        const queued = mockQueued.find((q) => q.name === 'chat-preview')!;
        // Only the connection's own workspace's link is kept.
        expect(queued.data.links).toEqual([`${APP}/t/${a.slug}/work-items/CHA-1`]);
        // The same event again is a duplicate.
        mockQueued.length = 0;
        await post(signedRequest('/api/chat/slack/events', event('UMEG01', `Ev0PREVIEW${RUN}`), 'application/json'), undefined as never);
        expect(mockQueued).toEqual([]);

        const job = queued.data as Parameters<typeof runChatPreview>[0];
        expect(await runChatPreview(job)).toBe('previewed');
        const unfurl = calls.find((c) => c.method === 'chat.unfurl')!;
        const preview = JSON.stringify(unfurl.body);
        expect(preview).toContain('CHA-1 Pump broken');
        expect(preview).not.toContain('From Slack');
        expect(preview).not.toContain('"mrkdwn"');

        calls.length = 0;
        slack.channelShared = true;
        expect(await runChatPreview(job)).toBe('none');
        expect(calls.map((c) => c.method)).toEqual(['conversations.info']);

        calls.length = 0;
        expect(await runChatPreview({ ...job, providerUserId: 'USTRANGER1' })).toBe('prompted');
        expect(calls.map((c) => c.method)).toEqual(['chat.unfurl']);
        expect(calls[0]!.body).toMatchObject({ user_auth_required: true, unfurls: {} });
    });

    it('a preview of an item the poster cannot see is not sent', async () => {
        await prisma.workItem.updateMany({ where: { tenantId: a.tenantId }, data: { deletedAt: new Date() } });
        expect(await runChatPreview({ tenantId: a.tenantId, tenantSlug: a.slug, connectionId: connectionA, providerUserId: 'UMEG01', channel: 'C0CHAN1', unfurlId: 'u', source: 'conversations_history', shareTs: null, links: [`${APP}/t/${a.slug}/work-items/CHA-1`] })).toBe('none');
        expect(calls.map((c) => c.method)).toEqual(['conversations.info']);
        await prisma.workItem.updateMany({ where: { tenantId: a.tenantId }, data: { deletedAt: null } });
    });

    it("a member unlinks their own account; another member's link is theirs to keep (an audited 403)", async () => {
        const vic = await prisma.chatIdentity.findFirstOrThrow({ where: { userId: a.users.VIC } });
        await expect(unlinkChatIdentity(ctxOf(a, 'MEG'), vic.id)).rejects.toMatchObject({ status: 403 });
        expect(await prisma.auditLog.count({ where: { tenantId: a.tenantId, action: 'AUTHZ_DENIED', userId: a.users.MEG } })).toBeGreaterThan(0);
        await unlinkChatIdentity(ctxOf(a, 'VIC'), vic.id);
        expect(await prisma.chatIdentity.count({ where: { id: vic.id } })).toBe(0);
    });

    it("signing out of every session ends the person's links in every workspace", async () => {
        const meg = await prisma.chatIdentity.findFirstOrThrow({ where: { userId: a.users.MEG } });
        expect(await endChatLinksOfPerson(a.users.MEG, 'sessions_revoked')).toBe(1);
        expect(await prisma.chatIdentity.count({ where: { id: meg.id } })).toBe(0);
        expect(await prisma.auditLog.count({ where: { tenantId: a.tenantId, action: 'CHAT_ACCOUNT_UNLINKED' } })).toBeGreaterThan(0);
        expect(await link(a, 'MEG', connectionA, 'UMEG01')).toBe('linked');
    });

    it("Slack's uninstall stops the connection: the token destroyed, the managers rung, and acts answered no more", async () => {
        const post = await events();
        const body = JSON.stringify({ type: 'event_callback', team_id: TEAM, event_id: `Ev0UNINSTALL${RUN}`, event: { type: 'app_uninstalled' } });
        await post(signedRequest('/api/chat/slack/events', body, 'application/json'), undefined as never);
        const job = mockQueued.find((q) => q.name === 'chat-event')!;
        expect(job.data).toMatchObject({ connectionId: connectionA, kind: 'app_uninstalled' });
        expect(await stopChatConnectionAtProvider({ tenantId: a.tenantId, tenantSlug: a.slug, connectionId: connectionA, reason: 'UNINSTALLED_AT_PROVIDER' })).toBe('stopped');
        const row = await prisma.chatConnection.findUniqueOrThrow({ where: { id: connectionA } });
        expect(row.state).toBe('REMOVED_AT_PROVIDER');
        expect(row.tokenEncrypted).toBeNull();
        const bells = await prisma.notification.findMany({ where: { tenantId: a.tenantId, type: 'CHAT_CONNECTION_STOPPED' } });
        expect(bells.map((n) => n.userId)).toEqual([a.users.OWNER]);
        calls.length = 0;
        const interact = await interactions();
        await interact(signedRequest('/api/chat/slack/interactions', shortcutBody('UMEG01', 'still?')), undefined as never);
        expect(calls).toEqual([]);
        expect(await stopChatConnectionAtProvider({ tenantId: a.tenantId, tenantSlug: a.slug, connectionId: connectionA, reason: 'UNINSTALLED_AT_PROVIDER' })).toBe('unchanged');
    });

    it('disconnecting removes Islestone from Slack first, then the connection and its links', async () => {
        const connectionB = await connect(b, TEAM_B);
        await expect(disconnectChatConnection(ctxOf(b, 'MEG'), connectionB)).rejects.toMatchObject({ status: 403 });
        await disconnectChatConnection(ctxOf(b, 'OWNER'), connectionB);
        expect((await prisma.chatConnection.findUniqueOrThrow({ where: { id: connectionB } })).state).toBe('DISCONNECTING');
        expect(mockQueued.find((q) => q.name === 'chat-teardown')?.data).toEqual({ tenantId: b.tenantId, connectionId: connectionB });
        calls.length = 0;
        await runChatTeardown({ tenantId: b.tenantId, connectionId: connectionB });
        expect(calls.map((c) => c.method)).toEqual(['apps.uninstall']);
        expect(await prisma.chatConnection.count({ where: { id: connectionB } })).toBe(0);
        expect(await prisma.auditLog.count({ where: { tenantId: b.tenantId, action: 'CHAT_TORN_DOWN' } })).toBe(1);
    });

    it('leaves both audit chains whole', async () => {
        for (const side of [a, b]) {
            const result = await verifyAuditChain(side.tenantId);
            expect(result.valid).toBe(true);
        }
    });
});
