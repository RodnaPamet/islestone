/**
 * A Notify that posts to chat channels, in words (sub-phase 5.4b): the
 * channels named for a reader of them, "a chat channel" for anyone else, and
 * a rule posting to channels only says so without "Notify".
 */
import { useTranslations as translationsOf } from 'next-intl';

import { actionWords, type RuleNames, type Translate } from '@/components/automations/rule-words';

// The repository's manual mock of next-intl formats against messages/en.json.
const t = translationsOf('automations') as unknown as Translate;

const names = (channel: (id: string) => string | undefined): RuleNames => ({
    project: () => undefined,
    state: () => undefined,
    label: () => undefined,
    type: () => undefined,
    cycle: () => undefined,
    milestone: () => undefined,
    goal: () => undefined,
    person: (id) => (id === 'cmperson00000000000000001' ? 'Max' : undefined),
    list: () => undefined,
    rule: () => undefined,
    webhook: () => undefined,
    chatChannel: channel,
});

const PERSON = 'cmperson00000000000000001';
const CH = 'cmchannel0000000000000001';

describe('Notify with chat channels, in words', () => {
    it('names the people and the channels for a reader of the channels', () => {
        expect(actionWords(t, { actionType: 'NOTIFY', actionConfig: { words: 'x', userIds: [PERSON], chatChannelIds: [CH] } }, names(() => 'ops'))).toBe('Notify Max and post to #ops');
    });

    it('says only "a chat channel" to anyone who may not read the channels', () => {
        expect(actionWords(t, { actionType: 'NOTIFY', actionConfig: { words: 'x', userIds: [PERSON], chatChannelIds: [CH] } }, names(() => undefined))).toBe('Notify Max and post to a chat channel');
    });

    it('a rule posting only to channels says so without "Notify"', () => {
        expect(actionWords(t, { actionType: 'NOTIFY', actionConfig: { words: 'x', chatChannelIds: [CH] } }, names(() => 'ops'))).toBe('Post to #ops');
    });

    it('a rule naming no channel reads as before', () => {
        expect(actionWords(t, { actionType: 'NOTIFY', actionConfig: { words: 'x', userIds: [PERSON] } }, names(() => 'ops'))).toBe('Notify Max');
    });
});
