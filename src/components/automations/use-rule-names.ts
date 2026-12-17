'use client';

/**
 * Names by id for whatever a rule names (sub-phase 5.1b): projects, states,
 * labels, types, cycles, milestones and goals from the page's view
 * configuration, people from the roster, recipient lists from their route,
 * and rules from the rules read. An id none of them holds reads "unknown"
 * (`rule-words.ts`), never an id.
 *
 * Written fresh for Islestone.
 */
import { useMemo } from 'react';

import { useAllUsableRecipientLists } from '@/components/recipient-lists/use-recipient-lists';
import { memberLabel, useMembers, useWorkConfig } from '@/components/work-items/data/use-work-config';
import type { AutomationRuleData } from '@/lib/automation/types';

import { useChatChannels } from '@/components/chat/data/use-chat';

import { useWebhookChoices } from './data/use-automations';
import type { RuleNames } from './rule-words';

/**
 * `webhooks`: read the webhooks' names (5.1d) and the chat channels' (5.4b)
 * only for a viewer who may read them (`integrations.manage`, from the page's
 * held keys), and only when a rule calls one or posts to one.
 */
export function useRuleNames(rules: readonly AutomationRuleData[], opts: { lists?: boolean; webhooks?: boolean } = {}): RuleNames {
    const config = useWorkConfig();
    const { byId: members } = useMembers();
    const { data: lists } = useAllUsableRecipientLists(opts.lists !== false);
    const { data: hooks } = useWebhookChoices(opts.webhooks === true && rules.some((r) => r.actionType === 'WEBHOOK'));
    // 5.4b: the chat channels' names, for the same reader, only when a rule posts to one.
    const { data: channels } = useChatChannels(opts.webhooks === true && rules.some((r) => r.actionType === 'NOTIFY' && hasChannels(r.actionConfig)));
    return useMemo(() => {
        const webhookById = new Map((hooks?.webhooks ?? []).map((w) => [w.id, w.name]));
        const channelById = new Map((channels?.channels ?? []).map((c) => [c.id, c.name]));
        const listById = new Map((lists ?? []).map((l) => [l.id, l.name]));
        const ruleById = new Map(rules.map((r) => [r.id, r.name]));
        const goalById = new Map((config.goals ?? []).map((g) => [g.id, g.title]));
        const teamName = new Map(config.teams.map((t) => [t.id, t.name]));
        return {
            project: (id) => config.projectById.get(id)?.name,
            state: (id) => {
                const s = config.stateById.get(id);
                if (!s) return undefined;
                const team = teamName.get(s.teamId);
                return team ? `${s.name} (${team})` : s.name;
            },
            label: (id) => config.labelById.get(id)?.name,
            type: (id) => config.typeById.get(id)?.name,
            cycle: (id) => {
                const c = config.cycleById.get(id);
                return c ? (c.name?.trim() || `#${c.number}`) : undefined;
            },
            milestone: (id) => config.milestoneById.get(id)?.name,
            goal: (id) => goalById.get(id),
            person: (id) => {
                const m = members.get(id);
                return m ? (memberLabel(m) ?? undefined) : undefined;
            },
            list: (id) => listById.get(id),
            rule: (id) => ruleById.get(id),
            webhook: (id) => webhookById.get(id),
            chatChannel: (id) => channelById.get(id),
        };
    }, [config, members, lists, rules, hooks, channels]);
}

function hasChannels(config: unknown): boolean {
    const ids = (config as { chatChannelIds?: unknown } | null)?.chatChannelIds;
    return Array.isArray(ids) && ids.length > 0;
}
