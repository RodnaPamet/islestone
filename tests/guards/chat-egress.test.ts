/**
 * Slack's egress, its SDKs and the auth library's seam (sub-phase 5.4a;
 * docs/porting/maps/5.4.md, "Egress" and rules 1, 2 and 20; ADR 0022; owner
 * decisions 698 and 699):
 *
 *   1. Three modules talk to Slack. Every chat file
 *      (`src/app-layer/integrations/providers/chat/`, the chat usecases,
 *      `src/lib/chat/`, the receivers, the callbacks and the tenant chat
 *      routes) calls no fetch of any name, except `provider-http.ts`, which
 *      calls `safeFetch(` once, after the fixed-origin check
 *      (`slackUrlAllowed(url)`); `response-url.ts`, which calls `safeFetch(`
 *      once, after the pinned-host check (`isTrustedSlackResponseUrl`); and
 *      `src/lib/chat/id-token.ts`, which hands `safeFetch(` to jose as the key
 *      set's `[customFetch]`, once. So no chat code reaches a host Slack's
 *      payload or a person chose but through those checks.
 *   2. No Slack SDK and no chat SDK (decision 698: a hand-written adapter):
 *      nothing under `src/` imports `@slack/*`, `chat` or `@chat-adapter/*`.
 *   3. The Slack sign-in that links a chat account stays outside the auth
 *      library's seam (ADR 0004 A3): no chat file imports `next-auth` or
 *      `@next-auth/*`.
 *   4. The Web API methods `provider-http.ts` may call are a fixed list, read
 *      here from the source and pinned exactly (5.4b added `chat.postMessage`
 *      for a rule's post to a chat channel, decision 782; a new method is a
 *      change to this list, never a widened check).
 *
 * Population from git (`gitFiles`); comments masked (`codeOf`); proven against
 * a planted repository. Written in the pattern of `calendar-sync-egress.test.ts`.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { gitEnvFor, gitFiles, REPO_ROOT } from '../helpers/git-files';
import { codeOf } from '../helpers/source-blocks';

import { SLACK_METHODS, slackUrlAllowed } from '@/app-layer/integrations/providers/chat/provider-http';

const CHAT_PATHS = [
    /^src\/app-layer\/integrations\/providers\/chat\//,
    /^src\/app-layer\/usecases\/chat-/,
    /^src\/app-layer\/notifications\/chat\.ts$/,
    /^src\/lib\/chat\//,
    /^src\/app\/api\/chat\//,
    /^src\/app\/api\/integrations\/chat\//,
    /^src\/app\/api\/t\/\[tenantSlug\]\/chat\//,
];
const HTTP_MODULE = 'src/app-layer/integrations/providers/chat/provider-http.ts';
const RESPONSE_URL_MODULE = 'src/app-layer/integrations/providers/chat/response-url.ts';
const ID_TOKEN_MODULE = 'src/lib/chat/id-token.ts';
const ANY_FETCH_CALL = /\w*fetch\s*\(/gi;
const SDK_IMPORT = /(?:from\s+|require\(\s*|import\(\s*)'(@slack\/[^']+|chat|chat\/[^']+|@chat-adapter\/[^']+)'/;
const NEXT_AUTH_IMPORT = /from\s+'(next-auth|@next-auth\/[^']+)(\/[^']*)?'|require\(\s*'next-auth/;

function sources(root: string) {
    return gitFiles(root)
        .filter((rel) => rel.startsWith('src/') && /\.tsx?$/.test(rel))
        .map((rel) => ({ rel, code: codeOf(fs.readFileSync(path.join(root, rel), 'utf8')) }));
}
const isChat = (rel: string) => CHAT_PATHS.some((re) => re.test(rel));

/** One `safeFetch(` and no other fetch, and `check` written before it. */
function oneSafeFetchAfter(code: string, check: string): boolean {
    const found = code.match(ANY_FETCH_CALL) ?? [];
    if (found.length !== 1 || !/^safeFetch\s*\(/.test(found[0]!)) return false;
    const at = code.indexOf(check);
    return at > -1 && at < code.indexOf('safeFetch(');
}

export function chatFetchSinks(root: string): string[] {
    return sources(root)
        .filter(({ rel }) => isChat(rel))
        .flatMap(({ rel, code }) => {
            const found = code.match(ANY_FETCH_CALL) ?? [];
            if (rel === HTTP_MODULE) return oneSafeFetchAfter(code, 'slackUrlAllowed(url)') ? [] : [rel];
            if (rel === RESPONSE_URL_MODULE) return oneSafeFetchAfter(code, 'isTrustedSlackResponseUrl(responseUrl)') ? [] : [rel];
            if (rel === ID_TOKEN_MODULE) {
                // The key set's fetcher, once, as jose's `[customFetch]`.
                const ok = found.length === 1 && /^safeFetch\s*\(/.test(found[0]!) && /\[customFetch\]\s*:\s*\([^)]*\)\s*=>\s*safeFetch\(/.test(code);
                return ok ? [] : [rel];
            }
            return found.length > 0 ? [rel] : [];
        });
}

export function slackSdkImporters(root: string): string[] {
    return sources(root).filter(({ code }) => SDK_IMPORT.test(code)).map(({ rel }) => rel);
}

export function chatNextAuthImports(root: string): string[] {
    return sources(root).filter(({ rel, code }) => isChat(rel) && NEXT_AUTH_IMPORT.test(code.replace(/import type[^;]+;/g, ''))).map(({ rel }) => rel);
}

describe('chat egress, in this repository', () => {
    it('the population is real: the three egress modules, the adapter and the usecases are found', () => {
        const rels = sources(REPO_ROOT).map((s) => s.rel).filter(isChat);
        expect(rels).toEqual(
            expect.arrayContaining([
                HTTP_MODULE,
                RESPONSE_URL_MODULE,
                ID_TOKEN_MODULE,
                'src/app-layer/integrations/providers/chat/slack.ts',
                'src/app-layer/usecases/chat-slack.ts',
                'src/app-layer/usecases/chat-connection.ts',
                'src/app-layer/usecases/chat-identity.ts',
                'src/app-layer/usecases/chat-channel.ts',
                'src/app/api/t/[tenantSlug]/chat/channels/route.ts',
                'src/app/api/t/[tenantSlug]/chat/channels/[channelId]/route.ts',
                'src/app/api/chat/slack/events/route.ts',
                'src/app/api/integrations/chat/slack/callback/route.ts',
            ]),
        );
    });

    it('only the three egress modules fetch, each once, through safeFetch, after its check', () => {
        expect(chatFetchSinks(REPO_ROOT)).toEqual([]);
    });

    it('the Web API methods are the fixed list, and only they pass the origin check (5.4b: chat.postMessage)', () => {
        expect([...SLACK_METHODS].sort()).toEqual(
            [
                'apps.uninstall',
                'chat.getPermalink',
                'chat.postEphemeral',
                'chat.postMessage',
                'chat.unfurl',
                'conversations.info',
                'oauth.v2.access',
                'openid.connect.token',
                'users.info',
                'views.open',
            ].sort(),
        );
        for (const method of SLACK_METHODS) expect(slackUrlAllowed(`https://slack.com/api/${method}`)).toBe(true);
        for (const method of ['chat.update', 'chat.delete', 'conversations.join', 'conversations.list', 'files.upload']) {
            expect(slackUrlAllowed(`https://slack.com/api/${method}`)).toBe(false);
        }
    });

    it('no Slack SDK or chat SDK is imported anywhere under src/ (decision 698)', () => {
        expect(slackSdkImporters(REPO_ROOT)).toEqual([]);
    });

    it('no chat file imports the auth library (ADR 0004 A3)', () => {
        expect(chatNextAuthImports(REPO_ROOT)).toEqual([]);
    });
});

describe('the detectors, against a planted repository', () => {
    let root: string;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'islestone-chat-egress-'));
        execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnvFor() });
        const plant: Record<string, string> = {
            // The fetch before its check: flagged.
            [HTTP_MODULE]: "import { safeFetch } from 'x';\nconst res = await safeFetch(url, init);\nif (!slackUrlAllowed(url)) throw new Error('late');\n",
            // Fine: the check, then one safeFetch.
            [RESPONSE_URL_MODULE]: "import { safeFetch } from 'x';\nif (!isTrustedSlackResponseUrl(responseUrl)) return false;\nconst res = await safeFetch(responseUrl, init);\n",
            // A plain fetch beside the custom fetcher: flagged.
            [ID_TOKEN_MODULE]: "const keys = createRemoteJWKSet(u, { [customFetch]: (url, init) => safeFetch(url, init) });\nawait fetch(u);\n",
            'src/app-layer/usecases/chat-slack.ts': 'const r = await safeFetch(payload.response_url);\n',
            'src/lib/chat/fine.ts': "// fetch(x) in a comment\nimport type { Session } from 'next-auth';\nexport const a = 1;\n",
            'src/app/api/integrations/chat/slack/callback/route.ts': "import { getServerSession } from 'next-auth';\n",
            'src/lib/somewhere.ts': "import { WebClient } from '@slack/web-api';\n",
            'src/lib/other.ts': "import { Chat } from 'chat';\nimport { slack } from '@chat-adapter/slack';\n",
            'src/lib/unrelated.ts': "import { chatty } from 'chatty';\nawait fetch(u);\n",
        };
        for (const [rel, content] of Object.entries(plant)) {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), content);
        }
    });

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('flags a chat file with its own fetch of any name, an egress module fetching before its check, or a second fetch, never a comment or a file outside chat', () => {
        expect(chatFetchSinks(root).sort()).toEqual([HTTP_MODULE, 'src/app-layer/usecases/chat-slack.ts', ID_TOKEN_MODULE].sort());
    });

    it('flags an import of a Slack SDK or a chat SDK anywhere, never a package that only starts with the word', () => {
        expect(slackSdkImporters(root).sort()).toEqual(['src/lib/other.ts', 'src/lib/somewhere.ts']);
    });

    it('flags an auth-library import in a chat file, never a type-only one', () => {
        expect(chatNextAuthImports(root)).toEqual(['src/app/api/integrations/chat/slack/callback/route.ts']);
    });
});
