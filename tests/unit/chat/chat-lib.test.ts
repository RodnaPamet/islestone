/**
 * The pure parts of the Slack adapter (sub-phase 5.4a): a message's text as
 * plain words, the links a preview is built for, the response URL's pinned
 * host, the payloads' parsers, `/islestone`'s words and the blocks
 * Islestone sends (`plain_text` only, Slack's limits held, links escaped),
 * and (5.4b) a rule's channel post.
 */
import * as fc from 'fast-check';

import messages from '../../../messages/en.json';
import { catalogueTranslator } from '@/lib/i18n/catalogue-format';
import { PREVIEW_LINKS_MAX, previewableItemLink } from '@/lib/chat/item-links';
import {
    SLACK_LIMITS,
    channelPostBlocks,
    createWorkItemModal,
    createdModal,
    ephemeralText,
    ephemeralWithLink,
    escapeMrkdwn,
    inChannelText,
    itemPreviewBlocks,
    mrkdwnLink,
    plainValue,
    projectOptions,
} from '@/lib/chat/slack/blocks';
import {
    interactionPayloadOf,
    parseOptionsLoad,
    parseSlackEventDelivery,
    parseSlackInteraction,
    parseSlashCommand,
    slashCommandIntent,
} from '@/lib/chat/slack/payloads';
import { isTrustedSlackResponseUrl } from '@/lib/chat/slack/response-url';
import { firstLineOf, mentionedSlackUserIds, slackTextToPlain } from '@/lib/chat/slack/text';

import { assertFuzz, bestTimeMs } from '../../helpers/fuzz';

const t = catalogueTranslator(messages, 'chat');

type Block = {
    label: { text: string };
    optional?: boolean;
    element: { type: string; initial_option?: { value: string }; initial_value?: string };
    elements: Array<{ text: string }>;
};
const APP = 'https://islestone.example';

describe("a Slack message's text as plain words", () => {
    it('keeps the words and the links, names people from the lookup, and drops the rest of the markup', () => {
        const names = new Map([['U0123ABC', 'Ana']]);
        const text = 'Hi <@U0123ABC> and <@U0999ZZZ|bob>, see <https://x.example/a|the doc> in <#C0123|general> &lt;now&gt; &amp; <!here> <mailto:a@b.example|a@b.example>';
        expect(slackTextToPlain(text, names)).toBe('Hi @Ana and @bob, see the doc (https://x.example/a) in #general <now> & @here a@b.example');
        expect(slackTextToPlain('<@U0999ZZZ>', new Map())).toBe('@Slack user');
        expect(slackTextToPlain('<!subteam^S01|@design>', new Map())).toBe('@design');
        expect(slackTextToPlain('<https://plain.example>', new Map())).toBe('https://plain.example');
    });

    it('names each mentioned person once, in order, at most ten', () => {
        expect(mentionedSlackUserIds('<@U1AB> <@W2CD|x> <@U1AB> <#C1|c> <@nope>')).toEqual(['U1AB', 'W2CD']);
        const many = Array.from({ length: 15 }, (_, i) => `<@U${String(i).padStart(3, '0')}>`).join(' ');
        expect(mentionedSlackUserIds(many)).toHaveLength(10);
    });

    it("takes the first line that holds text as the item's title, cut to 200 characters", () => {
        expect(firstLineOf('\n  \n  First line  \nsecond')).toBe('First line');
        expect(firstLineOf('é'.repeat(250))).toHaveLength(200);
        expect(firstLineOf('')).toBe('');
    });

    it('stays linear on a long hostile message (H2f)', () => {
        const hostile = '<'.repeat(200_000) + '@U1'.repeat(10_000);
        expect(bestTimeMs(() => slackTextToPlain(hostile, new Map()), 500)).toBeLessThan(500);
    });

    it('never throws, and leaves no Slack token for a known person (fuzzed)', () => {
        assertFuzz(
            fc.property(fc.string({ maxLength: 500 }), (text) => {
                const out = slackTextToPlain(text, new Map([['U1AB', 'Ana']]));
                expect(out).not.toContain('<@U1AB>');
            }),
        );
    });
});

describe('the links a preview is built for', () => {
    it("is a work item's page on Islestone's own origin, and nothing else", () => {
        expect(previewableItemLink(`${APP}/t/acme/work-items/isl-12`, APP)).toEqual({ url: `${APP}/t/acme/work-items/isl-12`, tenantSlug: 'acme', key: 'ISL-12' });
        expect(previewableItemLink(`${APP}/t/acme/work-items/ISL-12/`, APP)?.key).toBe('ISL-12');
        expect(previewableItemLink(`https://evil.example/t/acme/work-items/ISL-12`, APP)).toBeNull();
        expect(previewableItemLink(`http://islestone.example/t/acme/work-items/ISL-12`, APP)).toBeNull();
        expect(previewableItemLink(`https://user:pw@islestone.example/t/acme/work-items/ISL-12`, APP)).toBeNull();
        expect(previewableItemLink(`${APP}/t/acme/pages/abc`, APP)).toBeNull();
        expect(previewableItemLink(`${APP}/t/acme/work-items/ISL-12/edit`, APP)).toBeNull();
        expect(previewableItemLink(`${APP}/t/acme/work-items/ISL-12`, null)).toBeNull();
        expect(previewableItemLink('not a url', APP)).toBeNull();
        expect(PREVIEW_LINKS_MAX).toBe(5);
    });
});

describe("the response URL's pinned host", () => {
    it("is https on hooks.slack.com under /actions or /commands, with no credentials, port, query or fragment", () => {
        expect(isTrustedSlackResponseUrl('https://hooks.slack.com/actions/T1/123/abc')).toBe(true);
        expect(isTrustedSlackResponseUrl('https://hooks.slack.com/commands/T1/123/abc')).toBe(true);
        for (const refused of [
            'http://hooks.slack.com/actions/T1/1/a',
            'https://hooks.slack.com.evil.example/actions/T1/1/a',
            'https://evil.example/actions/T1/1/a',
            'https://u:p@hooks.slack.com/actions/T1/1/a',
            'https://hooks.slack.com:8443/actions/T1/1/a',
            'https://hooks.slack.com/actions/T1/1/a?x=1',
            'https://hooks.slack.com/services/T1/1/a',
            undefined,
            42,
            `https://hooks.slack.com/actions/${'a'.repeat(600)}`,
        ]) {
            expect(isTrustedSlackResponseUrl(refused)).toBe(false);
        }
    });
});

describe("Slack's payloads", () => {
    const envelope = (event: Record<string, unknown>) => ({ type: 'event_callback', team_id: 'T0123', event_id: 'Ev0123ABC', event });

    it('reads the four deliveries Islestone handles and ignores everything else', () => {
        expect(parseSlackEventDelivery({ type: 'url_verification', challenge: 'abc' })).toEqual({ kind: 'url_verification', challenge: 'abc' });
        const shared = parseSlackEventDelivery(envelope({ type: 'link_shared', channel: 'C0123', user: 'U0123', unfurl_id: 'u1', source: 'conversations_history', links: [{ url: `${APP}/t/a/work-items/A-1` }] }));
        expect(shared.kind).toBe('link_shared');
        expect(parseSlackEventDelivery(envelope({ type: 'app_uninstalled' }))).toEqual({ kind: 'app_uninstalled', teamId: 'T0123', eventId: 'Ev0123ABC' });
        expect(parseSlackEventDelivery(envelope({ type: 'tokens_revoked', tokens: { bot: ['B1'] } }))).toEqual({ kind: 'tokens_revoked', teamId: 'T0123', eventId: 'Ev0123ABC', botRevoked: true });
        expect(parseSlackEventDelivery(envelope({ type: 'tokens_revoked', tokens: { oauth: ['U1'] } }))).toMatchObject({ botRevoked: false });
        expect(parseSlackEventDelivery(envelope({ type: 'message', text: 'hi' }))).toEqual({ kind: 'ignored' });
        expect(parseSlackEventDelivery({ ...envelope({ type: 'app_uninstalled' }), team_id: 'nope' })).toEqual({ kind: 'ignored' });
        expect(parseSlackEventDelivery(envelope({ type: 'link_shared', channel: 'C1', user: 'U0123', links: Array.from({ length: 21 }, () => ({ url: 'x' })) }))).toEqual({ kind: 'ignored' });
    });

    it('reads a message shortcut and a modal submission from the form body, refusing a malformed one', () => {
        const shortcut = {
            type: 'message_action',
            callback_id: 'create_work_item',
            trigger_id: 't1',
            team: { id: 'T0123' },
            user: { id: 'U0123' },
            channel: { id: 'C0123' },
            message: { ts: '1700000000.000100', text: 'hello' },
        };
        const body = new URLSearchParams({ payload: JSON.stringify(shortcut) }).toString();
        expect(parseSlackInteraction(interactionPayloadOf(body)).kind).toBe('message_shortcut');
        expect(parseSlackInteraction(interactionPayloadOf('payload=%7Bnot-json'))).toEqual({ kind: 'ignored' });
        expect(interactionPayloadOf('other=1')).toBeNull();
        expect(parseSlackInteraction({ ...shortcut, team: { id: 'x' } })).toEqual({ kind: 'ignored' });
        expect(parseOptionsLoad({ type: 'block_suggestion', team: { id: 'T0123' }, user: { id: 'U0123' }, action_id: 'project_value', value: 'des' })?.value).toBe('des');
        expect(parseOptionsLoad({ type: 'block_suggestion' })).toBeNull();
    });

    it("reads the slash command's form fields and its words", () => {
        const body = new URLSearchParams({ team_id: 'T0123', user_id: 'U0123', channel_id: 'C0123', command: '/islestone', text: 'new  Fix the pump', trigger_id: 't1' }).toString();
        const command = parseSlashCommand(body);
        expect(command?.text).toBe('new  Fix the pump');
        expect(slashCommandIntent(command!.text)).toEqual({ word: 'new', title: 'Fix the pump' });
        expect(slashCommandIntent('NEW')).toEqual({ word: 'new', title: '' });
        expect(slashCommandIntent('link')).toEqual({ word: 'link' });
        expect(slashCommandIntent('link me')).toEqual({ word: 'help' });
        // 5.4b: `channel add` and `channel remove`; any other channel word answers help.
        expect(slashCommandIntent('channel add')).toEqual({ word: 'channelAdd' });
        expect(slashCommandIntent('Channel REMOVE')).toEqual({ word: 'channelRemove' });
        expect(slashCommandIntent('channel')).toEqual({ word: 'help' });
        expect(slashCommandIntent('channel add general')).toEqual({ word: 'help' });
        expect(slashCommandIntent('channel list')).toEqual({ word: 'help' });
        expect(slashCommandIntent('')).toEqual({ word: 'help' });
        expect(slashCommandIntent('delete everything')).toEqual({ word: 'help' });
        expect(parseSlashCommand('team_id=T0123')).toBeNull();
    });

    it('never throws on a hostile body (fuzzed)', () => {
        assertFuzz(
            fc.property(fc.string({ maxLength: 300 }), fc.anything(), (raw, value) => {
                parseSlashCommand(raw);
                parseSlackInteraction(interactionPayloadOf(raw));
                parseSlackEventDelivery(value);
                parseOptionsLoad(value);
                slashCommandIntent(raw);
            }),
        );
    });
});

describe('the blocks Islestone sends', () => {
    it("writes text as plain_text within Slack's limits, never empty, without control characters", () => {
        expect(plainValue('  a\u0000b  ', 10)).toBe('ab');
        expect(plainValue('', 10)).toBe('—');
        expect(plainValue('x'.repeat(30), 10)).toBe(`${'x'.repeat(9)}…`);
        assertFuzz(
            fc.property(fc.string({ maxLength: 300 }), fc.integer({ min: 2, max: 200 }), (value, max) => {
                const out = plainValue(value, max);
                expect(Array.from(out).length).toBeLessThanOrEqual(max);
                expect(out.length).toBeGreaterThan(0);
                expect(out).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/);
            }),
        );
    });

    it("escapes Slack's mrkdwn and refuses a link that is not an http URL", () => {
        expect(escapeMrkdwn('<!channel> & <@U1>')).toBe('&lt;!channel&gt; &amp; &lt;@U1&gt;');
        expect(mrkdwnLink(`${APP}/t/a`, 'Open | <x>')).toBe(`<${APP}/t/a|Open ¦ &lt;x&gt;>`);
        expect(mrkdwnLink('javascript:alert(1)', 'Open')).toBe('Open');
        expect(mrkdwnLink(`${APP}/a|b`, 'Open')).toBe('Open');
        expect(ephemeralText('<!here> hi')).toEqual({ response_type: 'ephemeral', text: '&lt;!here&gt; hi' });
        expect(ephemeralWithLink('Link <it>', `${APP}/x`, 'here').text).toBe(`Link &lt;it&gt; <${APP}/x|here>`);
    });

    it("builds the create modal: the projects as a static select up to 100, else an external one, the type, the title and the optional description", () => {
        const projects = [{ id: 'p1', label: 'Pumps' }];
        const modal = createWorkItemModal(t, { projects, projectsBeyondStatic: false, types: [{ id: 'ty1', label: 'Task' }], title: 'Fix \u0007it', description: '', linksBack: true, privateMetadata: '{"v":1}' });
        expect(modal.title.text).toBe('Create work item');
        expect(modal.private_metadata).toBe('{"v":1}');
        const [project, type, title, description, context] = modal.blocks as unknown as Block[];
        expect(project!.element.type).toBe('static_select');
        expect(project!.element.initial_option?.value).toBe('p1');
        expect(type!.element.initial_option?.value).toBe('ty1');
        expect(title!.label.text).toBe('Title');
        expect(title!.element.initial_value).toBe('Fix it');
        expect(description!.optional).toBe(true);
        expect(description!.element.initial_value).toBeUndefined();
        expect(context!.elements[0]!.text).toBe('The work item will link back to this message.');
        const many = createWorkItemModal(t, { projects: [], projectsBeyondStatic: true, types: [], title: '', description: 'd'.repeat(5000), linksBack: false, privateMetadata: 'm'.repeat(4000) });
        const blocks = many.blocks as unknown as Block[];
        expect(blocks[0]!.element.type).toBe('external_select');
        expect(blocks[3]!.element.initial_value).toHaveLength(SLACK_LIMITS.plainInput);
        expect(many.private_metadata).toHaveLength(3000);
        expect(projectOptions(Array.from({ length: 150 }, (_, i) => ({ id: `p${i}`, label: `P${i}` }))).options).toHaveLength(100);
    });

    it("shows a preview's fields as plain text with one button to the item, and the created item the same way", () => {
        const preview = itemPreviewBlocks(t, { key: 'ISL-1', title: '<!channel> *bold*', statusName: 'In progress', assigneeName: null, dueDate: '2026-12-31', projectKey: 'ISL', url: `${APP}/t/a/work-items/ISL-1` });
        const json = JSON.stringify(preview);
        expect(json).not.toContain('"mrkdwn"');
        expect(preview.blocks[0]!.text).toEqual({ type: 'plain_text', text: 'ISL-1 <!channel> *bold*', emoji: false });
        expect(preview.blocks[1]!.elements!.map((e) => e.text)).toEqual(['Status: In progress', 'Unassigned', 'Due 2026-12-31', 'Project ISL']);
        const created = createdModal(t, { key: 'ISL-2', title: 'Pump', url: `${APP}/x` });
        expect(created.blocks[0]!.text.text).toBe('ISL-2 created: Pump');
        expect(created.blocks[0]!.accessory.url).toBe(`${APP}/x`);
    });

    it("posts a rule's words as plain text, then the item's preview or a button, its fallback text escaped (5.4b)", () => {
        const item = { key: 'ISL-3', title: 'Pump <b>', statusName: 'Done', assigneeName: 'Ana', dueDate: null, projectKey: 'ISL', url: `${APP}/t/a/work-items/ISL-3` };
        const withItem = channelPostBlocks(t, { words: 'Done: <!here> & *ISL-3*', item, link: null });
        expect(JSON.stringify(withItem.blocks)).not.toContain('"mrkdwn"');
        expect(withItem.blocks[0]).toEqual({ type: 'section', text: { type: 'plain_text', text: 'Done: <!here> & *ISL-3*', emoji: false } });
        expect(withItem.blocks.slice(1)).toEqual(itemPreviewBlocks(t, item).blocks);
        expect(withItem.text).toBe('Done: &lt;!here&gt; &amp; *ISL-3*');
        const withLink = channelPostBlocks(t, { words: 'A page changed', item: null, link: `${APP}/t/a/pages/p1` });
        expect(withLink.blocks).toHaveLength(2);
        expect(JSON.stringify(withLink.blocks[1])).toContain(`${APP}/t/a/pages/p1`);
        expect(channelPostBlocks(t, { words: 'Words only', item: null, link: null }).blocks).toHaveLength(1);
        expect(inChannelText('a <b> & c')).toEqual({ response_type: 'in_channel', text: 'a &lt;b&gt; &amp; c' });
    });
});
