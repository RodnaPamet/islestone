/**
 * Slack's two switches and its sealed OAuth state (sub-phase 5.4a; the map's
 * rules 5, 6 and 20): `CHAT_SLACK` closed in production unless set, the
 * deployment's Slack app complete before anything is offered, production
 * refusing an open switch without the app; and a state cookie that is
 * Islestone's, whole, of its purpose and at most ten minutes old.
 */
import { CHAT_STATE_MAX_AGE_MS, chatStateMatches, newChatNonces, sealChatState, unsealChatState } from '@/lib/chat/oauth-state';
import { isSlackAvailable, isSlackConfigured, isSlackOpen } from '@/lib/chat/switch';
import { SLACK_APP_VALUES, checkProductionSlack } from '@/lib/security/startup-chat-check';

const KEYS = ['NODE_ENV', 'CHAT_SLACK', ...SLACK_APP_VALUES] as const;

describe("Slack's switches", () => {
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
        for (const k of KEYS) saved[k] = process.env[k];
    });
    afterEach(() => {
        const env = process.env as Record<string, string | undefined>;
        for (const k of KEYS) {
            if (saved[k] === undefined) delete env[k];
            else env[k] = saved[k];
        }
    });
    const set = (values: Partial<Record<(typeof KEYS)[number], string | undefined>>) => {
        const env = process.env as Record<string, string | undefined>;
        for (const [k, v] of Object.entries(values)) {
            if (v === undefined) delete env[k];
            else env[k] = v;
        }
    };
    const app = { SLACK_APP_ID: 'A1', SLACK_CLIENT_ID: '1.2', SLACK_CLIENT_SECRET: 'c', SLACK_SIGNING_SECRET: 's' }; // pragma: allowlist secret

    it('is closed in production unless CHAT_SLACK=1, open elsewhere unless CHAT_SLACK=0', () => {
        set({ NODE_ENV: 'production', CHAT_SLACK: undefined });
        expect(isSlackOpen()).toBe(false);
        set({ CHAT_SLACK: '1' });
        expect(isSlackOpen()).toBe(true);
        set({ NODE_ENV: 'development', CHAT_SLACK: undefined });
        expect(isSlackOpen()).toBe(true);
        set({ CHAT_SLACK: '0' });
        expect(isSlackOpen()).toBe(false);
    });

    it('offers nothing until the Slack app is complete', () => {
        set({ NODE_ENV: 'development', CHAT_SLACK: '1', ...app, SLACK_SIGNING_SECRET: undefined });
        expect(isSlackConfigured()).toBe(false);
        expect(isSlackAvailable()).toBe(false);
        set({ SLACK_SIGNING_SECRET: 's' });
        expect(isSlackAvailable()).toBe(true);
        set({ CHAT_SLACK: '0' });
        expect(isSlackAvailable()).toBe(false);
    });

    it('production refuses an open switch without the whole app, naming what is missing', () => {
        expect(checkProductionSlack({ NODE_ENV: 'production', CHAT_SLACK: '1', ...app })).toEqual({ ok: true });
        const refused = checkProductionSlack({ NODE_ENV: 'production', CHAT_SLACK: '1', SLACK_APP_ID: 'A1' });
        expect(refused.ok).toBe(false);
        expect(!refused.ok && refused.reason).toContain('SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, SLACK_SIGNING_SECRET');
        expect(checkProductionSlack({ NODE_ENV: 'production' })).toEqual({ ok: true });
        expect(checkProductionSlack({ NODE_ENV: 'development', CHAT_SLACK: '1' })).toEqual({ ok: true });
    });
});

describe("Slack's sealed OAuth state", () => {
    const NOW = 1_800_000_000_000;
    const { nonce, oidcNonce } = newChatNonces();
    const link = sealChatState({ purpose: 'link', nonce, oidcNonce, tenantSlug: 'acme', userId: 'user_1' }, NOW);
    const connect = sealChatState({ purpose: 'connect', nonce, tenantSlug: 'acme', userId: 'user_1' }, NOW);

    it('reads back a whole, young state of its own purpose', () => {
        expect(unsealChatState(link, 'link', NOW + 1000)).toMatchObject({ purpose: 'link', nonce, oidcNonce, tenantSlug: 'acme', userId: 'user_1' });
        expect(unsealChatState(connect, 'connect', NOW)).toMatchObject({ purpose: 'connect', nonce });
        expect(chatStateMatches(nonce, unsealChatState(link, 'link', NOW)!)).toBe(true);
        expect(chatStateMatches(`${nonce}x`, unsealChatState(link, 'link', NOW)!)).toBe(false);
        expect(chatStateMatches(null, unsealChatState(link, 'link', NOW)!)).toBe(false);
    });

    it('refuses another purpose, an edited or forged cookie, and an old or future one', () => {
        expect(unsealChatState(link, 'connect', NOW)).toBeNull();
        expect(unsealChatState(connect, 'link', NOW)).toBeNull();
        const [payload, mac] = link.split('.') as [string, string];
        const edited = Buffer.from(Buffer.from(payload, 'base64url').toString('utf8').replace('acme', 'evil')).toString('base64url');
        expect(unsealChatState(`${edited}.${mac}`, 'link', NOW)).toBeNull();
        expect(unsealChatState(`${payload}.${mac.slice(1)}`, 'link', NOW)).toBeNull();
        expect(unsealChatState(`${payload}.${mac}.x`, 'link', NOW)).toBeNull();
        expect(unsealChatState(link, 'link', NOW + CHAT_STATE_MAX_AGE_MS + 1)).toBeNull();
        expect(unsealChatState(link, 'link', NOW - 1)).toBeNull();
        expect(unsealChatState(undefined, 'link', NOW)).toBeNull();
        expect(unsealChatState('x'.repeat(3000), 'link', NOW)).toBeNull();
    });
});
