/**
 * Chat channels and the posts automation rules make to them (sub-phase 5.4b;
 * ADR 0022; docs/chat.md, "Chat channels"; docs/porting/maps/5.4.md,
 * "Channel posts (C13 to C15)" and rules 2, 5, 22, 24, 26 and 27; owner
 * decisions 710 to 712).
 *
 *   - **Adding** (C14): a linked member holding `integrations.manage` runs
 *     `/islestone channel add` in a Slack channel the app was invited to.
 *     Slack's `conversations.info` is asked first: the app must be in the
 *     channel, and a channel shared with another organisation (or one Slack
 *     does not say is the organisation's own) is refused
 *     (`CHANNEL_SHARED_OUTSIDE`, decision 712). The channel's id and name are
 *     recorded (the name encrypted), at most fifty a workspace, audited
 *     `CHAT_CHANNEL_ADDED` with `via: 'slack'`, answered in the channel.
 *   - **Removing**: `/islestone channel remove` in the channel, or "Remove"
 *     in Settings → Chat (through the undo toast), deletes the row, audited
 *     `CHAT_CHANNEL_REMOVED`. A rule still naming it fails
 *     `CHAT_CHANNEL_GONE` until changed.
 *   - **Posting** (C13): Notify queues one `chat-channel-post` job per
 *     postable channel after its bells commit (`queueChatChannelPosts`); the
 *     job (`runChatChannelPost`) re-reads the rule's words and the item's C12
 *     fields under the rule's scope when it runs, asks `conversations.info`
 *     again (C15) and calls `chat.postMessage`. Three attempts on a 429 (its
 *     `Retry-After` up to 60 seconds) and a 5xx; any other answer is final.
 *     Slack's `not_in_channel`, `channel_not_found` and `is_archived` mark
 *     the channel REMOVED, and a channel that became shared stops taking
 *     posts, each with one `CHAT_CHANNEL_REMOVED` bell. Posts are never
 *     stored.
 *
 * Nothing from Slack or a post reaches a log line, an audit entry or a metric
 * but ids, codes and statuses (rule 24). Written fresh for Islestone.
 */
import type { ChatChannelRemovalReason } from '@prisma/client';

import { logEvent } from '../events/audit';
import { IntegrationAuthError, IntegrationRateLimitedError, ProviderHttpError } from '../integrations/http-errors';
import { postSlackChannelMessage, slackChannelInfo, type SlackChannelInfo } from '../integrations/providers/chat/slack';
import { enqueue } from '../jobs/queue';
import { appLink } from '../notifications/app-link';
import { createChatChannelRemovedNotifications, type ChatChannelStopCause } from '../notifications/chat';
import { assertMayManageChat, assertMayReadChatSettings, mayManageChat } from '../policies/chat.policies';
import { visibleProjects, type ProjectVisibility } from '../policies/project-visibility';
import { AutomationRuleRepository } from '../repositories/AutomationRuleRepository';
import { CHAT_CHANNELS_PER_WORKSPACE, ChatRepository, type ChatChannelRow } from '../repositories/ChatRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { ProjectRepository } from '../repositories/ProjectRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { buildTenantSystemJobContext } from '../context-system';
import { chatJobId, stopOnRefusedCredential } from './chat-connection';
import { NOTICE_WORDS_MAX, parseActionConfig, type NotifyActionConfig } from '@/lib/automation/action-config';
import { channelPostBlocks, ephemeralText, inChannelText, type PreviewFields } from '@/lib/chat/slack/blocks';
import type { SlashCommand } from '@/lib/chat/slack/payloads';
import { isSlackAvailable } from '@/lib/chat/switch';
import type { ChatChannelData, ChatChannelPostQueueResult, ChatChannelsView } from '@/lib/chat/types';
import { chatWords } from '@/lib/chat/words';
import { runInTenantContext, runInTenantReadContext } from '@/lib/db-context';
import { NotFoundError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { recordChatAct, recordChatChannelPost } from '@/lib/observability/metrics';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { tenantPagePath } from '@/lib/pages/paths';

/** Slack's public and private channel ids; a direct message (`D…`) is not a channel. */
export const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{2,30}$/;
/** A post is tried at most this many times (the map's "Delivery"). */
export const CHAT_POST_ATTEMPTS = 3;
/** A 429's `Retry-After` is honoured up to this many seconds. */
export const CHAT_POST_RETRY_AFTER_MAX_S = 60;
/** The wait before the next attempt after a 5xx or a lost answer, by the attempt that failed. */
export const CHAT_POST_BACKOFF_S: Readonly<Record<number, number>> = { 1: 5, 2: 30 };

/** Slack's answers that mean Islestone can no longer post to the channel (the map's "Delivery"). */
const REMOVAL_CODES: Readonly<Record<string, ChatChannelRemovalReason>> = {
    not_in_channel: 'NOT_IN_CHANNEL',
    channel_not_found: 'CHANNEL_NOT_FOUND',
    is_archived: 'ARCHIVED',
};

// ─── Reads ───────────────────────────────────────────────────────────

/** Whether a rule's post reaches the channel now. */
function postable(row: ChatChannelRow): boolean {
    return row.status === 'ENABLED' && !row.sharedOutside && row.connection.state === 'CONNECTED';
}

/** A stored rule's Notify configuration, or null for another action or one that does not parse. */
function notifyOf(rule: { actionType: string; actionConfigJson: unknown }): NotifyActionConfig | null {
    if (rule.actionType !== 'NOTIFY') return null;
    try {
        const raw = typeof rule.actionConfigJson === 'string' ? (JSON.parse(rule.actionConfigJson) as unknown) : rule.actionConfigJson;
        const action = parseActionConfig('NOTIFY', raw);
        return action?.actionType === 'NOTIFY' ? action.config : null;
    } catch {
        return null;
    }
}

/**
 * Settings → Chat's channels and the rule builder's picker (C14): each
 * channel with its name, who added it, whether a post reaches it, and the
 * live rules that post to it (how many, and their projects). Under
 * `integrations.manage`.
 */
export async function listChatChannels(ctx: RequestContext): Promise<ChatChannelsView> {
    assertMayReadChatSettings(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        const rows = await ChatRepository.channels(db, ctx);
        const rules = rows.length > 0 ? await AutomationRuleRepository.list(db, ctx.tenantId) : [];
        const byChannel = new Map<string, Array<string | null>>();
        for (const rule of rules) {
            const config = notifyOf(rule);
            for (const channelId of config?.chatChannelIds ?? []) byChannel.set(channelId, [...(byChannel.get(channelId) ?? []), rule.projectId]);
        }
        const projectIds = [...new Set([...byChannel.values()].flat().filter((id): id is string => !!id))];
        const v = await visibleProjects(ctx, db);
        const projects = await ProjectRepository.visibleByIds(db, ctx, v, projectIds);
        const projectName = new Map(projects.map((p) => [p.id, p.name]));
        const people = new Map((await MembershipRepository.partiesOf(db, ctx, [...new Set(rows.map((r) => r.addedByUserId))])).map((p) => [p.userId, p.name]));
        const channels: ChatChannelData[] = rows.map((r) => {
            const scopes = byChannel.get(r.id) ?? [];
            const named = [...new Set(scopes.filter((id): id is string => !!id))].flatMap((id) => (projectName.has(id) ? [{ id, name: projectName.get(id)! }] : []));
            return {
                id: r.id,
                provider: r.connection.provider,
                connectionId: r.connectionId,
                name: r.nameEncrypted,
                status: r.status,
                removalReason: r.removalReason,
                sharedOutside: r.sharedOutside,
                postable: postable(r),
                addedBy: { userId: r.addedByUserId, name: people.get(r.addedByUserId) ?? null },
                addedAt: r.createdAt.toISOString(),
                rules: { count: scopes.length, workspaceRules: scopes.filter((id) => id === null).length, projects: named.sort((a, b) => a.name.localeCompare(b.name)) },
                version: r.version,
            };
        });
        return { slackAvailable: isSlackAvailable(), channels, channelLimit: CHAT_CHANNELS_PER_WORKSPACE };
    });
}

// ─── Removing from Settings ──────────────────────────────────────────

/** "Remove" in Settings → Chat (through the undo toast): the row deleted, audited; rules naming it fail until changed. */
export async function removeChatChannel(ctx: RequestContext, channelId: string): Promise<{ removed: true }> {
    assertMayManageChat(ctx);
    await runInTenantContext(ctx, async (db) => {
        if (!(await ChatRepository.lockChannel(db, ctx, channelId))) throw new NotFoundError('Chat channel not found.');
        const row = await ChatRepository.channel(db, ctx, channelId);
        if (!row) throw new NotFoundError('Chat channel not found.');
        await ChatRepository.deleteChannel(db, ctx, channelId);
        await logEvent(db, ctx, {
            action: 'CHAT_CHANNEL_REMOVED',
            entityType: 'ChatChannel',
            entityId: channelId,
            details: 'Removed a Slack channel',
            detailsJson: { category: 'entity_lifecycle', entityName: 'ChatChannel', operation: 'deleted' },
            metadata: { provider: row.connection.provider, connectionId: row.connectionId, via: 'web' },
        });
    });
    return { removed: true };
}

// ─── `/islestone channel add` and `channel remove` (C14) ─────────────

/** The linked member behind a slash command, as `chat-slack.ts` resolved it. */
export interface ChannelActor {
    ctx: RequestContext;
    token: string;
    connection: { tenantId: string; tenantSlug: string; connectionId: string };
}

type Answer = Record<string, unknown>;
type Refuse = (ctx: RequestContext, verb: string, reason: string) => Promise<void>;

const ephemeral = (text: string): Answer => ephemeralText(text);

/** Network errors and Slack's throttles while answering: one sentence, the connection stopped on a refused credential. */
async function answerFailure(actor: ChannelActor, act: 'channel_add' | 'channel_remove', err: unknown): Promise<Answer> {
    if (err instanceof IntegrationAuthError) await stopOnRefusedCredential(actor.connection.tenantId, actor.connection.tenantSlug, actor.connection.connectionId);
    logger.warn('slack channel act failed', { component: 'chat', tenantId: actor.ctx.tenantId, act, error: err instanceof Error ? err.name : 'unknown' });
    recordChatAct({ act, outcome: 'failed' });
    return ephemeral(chatWords()('answers.failed'));
}

/**
 * `/islestone channel add` (C14, decision 711): the linked member must hold
 * `integrations.manage` (a refusal audited `AUTHZ_DENIED`); the command run
 * in a channel; the app in it; the channel the organisation's own (decision
 * 712). Network first, then one transaction. Answered in the channel.
 */
export async function addChatChannelFromSlack(actor: ChannelActor, command: Pick<SlashCommand, 'channel_id'>, refuse: Refuse): Promise<Answer> {
    const t = chatWords();
    const ctx = actor.ctx;
    if (!mayManageChat(ctx)) {
        await refuse(ctx, 'add_chat_channel', 'INTEGRATIONS_MANAGE_REQUIRED');
        recordChatAct({ act: 'channel_add', outcome: 'refused' });
        return ephemeral(t('answers.channelNotAllowed'));
    }
    if (!SLACK_CHANNEL_ID.test(command.channel_id)) {
        recordChatAct({ act: 'channel_add', outcome: 'skipped' });
        return ephemeral(t('answers.channelNotAChannel'));
    }
    let info: SlackChannelInfo;
    try {
        info = await slackChannelInfo(actor.token, command.channel_id);
    } catch (err) {
        return answerFailure(actor, 'channel_add', err);
    }
    if (info.state === 'refused') return answerFailure(actor, 'channel_add', new Error('refused'));
    if (info.state === 'gone' || (!info.isMember && info.state !== 'shared' && info.state !== 'unknown')) {
        recordChatAct({ act: 'channel_add', outcome: 'skipped' });
        return ephemeral(t('answers.channelInviteFirst'));
    }
    if (info.state === 'archived') {
        recordChatAct({ act: 'channel_add', outcome: 'skipped' });
        return ephemeral(t('answers.channelArchived'));
    }
    if (info.state !== 'internal') {
        recordChatAct({ act: 'channel_add', outcome: 'refused' });
        return ephemeral(t('answers.channelShared'));
    }
    if (!info.isMember) {
        recordChatAct({ act: 'channel_add', outcome: 'skipped' });
        return ephemeral(t('answers.channelInviteFirst'));
    }
    const name = sanitizePlainText(info.name ?? '').trim().slice(0, 200) || command.channel_id;
    const outcome = await runInTenantContext(ctx, async (db) => {
        await ChatRepository.lockConnection(db, ctx, actor.connection.connectionId);
        const existing = await ChatRepository.channelOfProvider(db, ctx, actor.connection.connectionId, command.channel_id);
        if (existing && existing.status === 'ENABLED' && !existing.sharedOutside) return 'already' as const;
        let channelId: string;
        if (existing) {
            await ChatRepository.enableChannel(db, ctx, existing.id, { name, addedByUserId: ctx.userId });
            channelId = existing.id;
        } else {
            if ((await ChatRepository.countChannels(db, ctx)) >= CHAT_CHANNELS_PER_WORKSPACE) return 'limit' as const;
            channelId = (await ChatRepository.createChannel(db, ctx, { connectionId: actor.connection.connectionId, providerChannelId: command.channel_id, name, addedByUserId: ctx.userId })).id;
        }
        await logEvent(db, ctx, {
            action: 'CHAT_CHANNEL_ADDED',
            entityType: 'ChatChannel',
            entityId: channelId,
            details: 'Added a Slack channel for automation posts',
            detailsJson: existing
                ? { category: 'status_change', entityName: 'ChatChannel', fromStatus: existing.sharedOutside ? 'SHARED_OUTSIDE' : existing.status, toStatus: 'ENABLED' }
                : { category: 'entity_lifecycle', entityName: 'ChatChannel', operation: 'created' },
            metadata: { provider: 'SLACK', connectionId: actor.connection.connectionId, via: 'slack' },
        });
        await ChatRepository.touchReceived(db, ctx, actor.connection.connectionId, new Date());
        return 'added' as const;
    });
    if (outcome === 'limit') {
        recordChatAct({ act: 'channel_add', outcome: 'refused' });
        return ephemeral(t('answers.channelLimit'));
    }
    if (outcome === 'already') {
        recordChatAct({ act: 'channel_add', outcome: 'skipped' });
        return ephemeral(t('answers.channelAlreadyAdded'));
    }
    recordChatAct({ act: 'channel_add', outcome: 'done' });
    return inChannelText(t('answers.channelAdded'));
}

/** `/islestone channel remove` in the channel: the same person and key as adding; the row deleted, audited. */
export async function removeChatChannelFromSlack(actor: ChannelActor, command: Pick<SlashCommand, 'channel_id'>, refuse: Refuse): Promise<Answer> {
    const t = chatWords();
    const ctx = actor.ctx;
    if (!mayManageChat(ctx)) {
        await refuse(ctx, 'remove_chat_channel', 'INTEGRATIONS_MANAGE_REQUIRED');
        recordChatAct({ act: 'channel_remove', outcome: 'refused' });
        return ephemeral(t('answers.channelNotAllowed'));
    }
    if (!SLACK_CHANNEL_ID.test(command.channel_id)) {
        recordChatAct({ act: 'channel_remove', outcome: 'skipped' });
        return ephemeral(t('answers.channelNotAChannel'));
    }
    const removed = await runInTenantContext(ctx, async (db) => {
        const row = await ChatRepository.channelOfProvider(db, ctx, actor.connection.connectionId, command.channel_id);
        if (!row || !(await ChatRepository.lockChannel(db, ctx, row.id))) return false;
        if ((await ChatRepository.deleteChannel(db, ctx, row.id)) === 0) return false;
        await logEvent(db, ctx, {
            action: 'CHAT_CHANNEL_REMOVED',
            entityType: 'ChatChannel',
            entityId: row.id,
            details: 'Removed a Slack channel',
            detailsJson: { category: 'entity_lifecycle', entityName: 'ChatChannel', operation: 'deleted' },
            metadata: { provider: 'SLACK', connectionId: actor.connection.connectionId, via: 'slack' },
        });
        return true;
    });
    recordChatAct({ act: 'channel_remove', outcome: removed ? 'done' : 'skipped' });
    return removed ? inChannelText(t('answers.channelRemoved')) : ephemeral(t('answers.channelNotAdded'));
}

// ─── Notify's posts (C13) ────────────────────────────────────────────

export interface ChannelPostsOutcome {
    /** Each named channel's id and what became of it. */
    channels: Array<{ id: string; result: ChatChannelPostQueueResult }>;
    /** How many posts were queued. */
    queued: number;
}

/**
 * Notify's channels for one execution (C13; rule 22), called after its bells
 * committed: each named channel read under the workspace (a channel of
 * another workspace is never read: row-level security), and one
 * `chat-channel-post` job queued for each that a post reaches now. Never
 * throws; a job that cannot be queued is `not_queued`.
 */
export async function queueChatChannelPosts(
    ctx: RequestContext,
    input: { ruleId: string; executionId: string; tenantSlug: string | null; channelIds: readonly string[]; workItemId: string | null; entityType: string; entityId: string },
): Promise<ChannelPostsOutcome> {
    const ids = [...new Set(input.channelIds)];
    if (!isSlackAvailable()) return { channels: ids.map((id) => ({ id, result: 'unavailable' })), queued: 0 };
    const rows = await runInTenantContext(ctx, (db) => ChatRepository.channelsByIds(db, ctx, ids));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const channels: ChannelPostsOutcome['channels'] = [];
    for (const id of ids) {
        const row = byId.get(id);
        if (!row) channels.push({ id, result: 'gone' });
        else if (row.status === 'REMOVED') channels.push({ id, result: 'removed' });
        else if (row.sharedOutside) channels.push({ id, result: 'shared' });
        else if (row.connection.state !== 'CONNECTED') channels.push({ id, result: 'disconnected' });
        else {
            try {
                // guardrail-allow: n+1 — at most five channels a rule, one queue call each.
                await enqueue(
                    'chat-channel-post',
                    {
                        tenantId: ctx.tenantId,
                        tenantSlug: input.tenantSlug,
                        executionId: input.executionId,
                        ruleId: input.ruleId,
                        channelId: id,
                        workItemId: input.workItemId,
                        entityType: input.entityType,
                        entityId: input.entityId,
                        attempt: 1,
                    },
                    { jobId: chatJobId('chat-channel-post', `${input.executionId}-${id}-1`) },
                );
                channels.push({ id, result: 'queued' });
            } catch (err) {
                logger.warn('chat channel post could not be queued', { component: 'chat', tenantId: ctx.tenantId, error: err instanceof Error ? err.name : 'unknown' });
                channels.push({ id, result: 'not_queued' });
            }
        }
    }
    return { channels, queued: channels.filter((c) => c.result === 'queued').length };
}

// ─── The `chat-channel-post` job ─────────────────────────────────────

export type ChatChannelPostOutcome = 'posted' | 'retried' | 'skipped' | 'removed' | 'shared' | 'failed';

export interface ChatChannelPostInput {
    tenantId: string;
    tenantSlug: string | null;
    executionId: string;
    ruleId: string;
    channelId: string;
    workItemId: string | null;
    entityType: string;
    entityId: string;
    attempt: number;
}

/** The item's C12 fields, read under the rule's scope (a project's rule only its own project's items), or null. */
async function itemFields(ctx: RequestContext, v: ProjectVisibility, itemId: string, tenantSlug: string | null): Promise<(PreviewFields & { stateName: string }) | null> {
    return runInTenantReadContext(ctx, async (db) => {
        const [ref] = await WorkItemRepository.refsByIds(db, ctx, v, [itemId]);
        if (!ref) return null;
        const [assignee] = ref.assigneeId ? await MembershipRepository.partiesOf(db, ctx, [ref.assigneeId]) : [];
        const key = `${ref.project.keyPrefix}-${ref.number}`;
        return {
            key,
            title: ref.title,
            statusName: ref.state?.name ?? '',
            stateName: ref.state?.name ?? '',
            assigneeName: assignee?.name ?? null,
            dueDate: ref.dueDate ? ref.dueDate.toISOString().slice(0, 10) : null,
            projectKey: ref.project.keyPrefix,
            url: appLink(tenantSlug ? `/t/${tenantSlug}/work-items/${key}` : '/'),
        };
    });
}

/** A rule's words with the item's key, title and state placed (as Notify places them), sanitised. */
function wordsOf(config: NotifyActionConfig, item: { key: string; title: string; stateName: string } | null): string {
    const placed = config.words
        .replaceAll('{key}', item?.key ?? '')
        .replaceAll('{title}', item?.title ?? '')
        .replaceAll('{state}', item?.stateName ?? '');
    return sanitizePlainText(placed).trim().slice(0, NOTICE_WORDS_MAX);
}

/**
 * Slack's answer stops the channel: REMOVED with its reason, or (C15) shared
 * outside, under the row's lock, with one `CHAT_CHANNEL_REMOVED` bell to the
 * holders of `integrations.manage` and an audit entry; a second job meeting
 * the same answer changes nothing and rings nobody.
 */
async function stopChannel(ctx: RequestContext, input: ChatChannelPostInput, cause: ChatChannelStopCause): Promise<void> {
    const at = new Date();
    await runInTenantContext(ctx, async (db) => {
        if (!(await ChatRepository.lockChannel(db, ctx, input.channelId))) return;
        const changed =
            cause === 'SHARED_OUTSIDE'
                ? await ChatRepository.markChannelShared(db, ctx, input.channelId)
                : await ChatRepository.markChannelRemoved(db, ctx, input.channelId, cause);
        if (changed === 0) return;
        await logEvent(db, ctx, {
            action: cause === 'SHARED_OUTSIDE' ? 'CHAT_CHANNEL_SHARED' : 'CHAT_CHANNEL_REMOVED',
            entityType: 'ChatChannel',
            entityId: input.channelId,
            details: cause === 'SHARED_OUTSIDE' ? 'Slack said a channel is shared outside: posts stopped' : 'Slack said Islestone can no longer post to a channel',
            detailsJson: { category: 'status_change', entityName: 'ChatChannel', fromStatus: 'ENABLED', toStatus: cause === 'SHARED_OUTSIDE' ? 'SHARED_OUTSIDE' : 'REMOVED' },
            metadata: { provider: 'SLACK', reason: cause, executionId: input.executionId },
        });
        await createChatChannelRemovedNotifications(db, ctx.tenantId, { channelId: input.channelId, cause, at, tenantSlug: input.tenantSlug });
    });
}

/** The next attempt after a 429 or a 5xx, or `failed` past the third. */
async function retryOrFail(input: ChatChannelPostInput, delaySeconds: number): Promise<ChatChannelPostOutcome> {
    if (input.attempt >= CHAT_POST_ATTEMPTS) {
        recordChatChannelPost({ outcome: 'failed' });
        return 'failed';
    }
    const next = input.attempt + 1;
    try {
        await enqueue('chat-channel-post', { ...input, attempt: next }, { jobId: chatJobId('chat-channel-post', `${input.executionId}-${input.channelId}-${next}`), delay: Math.round(delaySeconds * 1000) });
    } catch (err) {
        logger.warn('chat channel post retry could not be queued', { component: 'chat', tenantId: input.tenantId, error: err instanceof Error ? err.name : 'unknown' });
        recordChatChannelPost({ outcome: 'failed' });
        return 'failed';
    }
    recordChatChannelPost({ outcome: 'retried' });
    return 'retried';
}

/**
 * One post (the `chat-channel-post` job), as the workspace's system user:
 * the rule's current words (a rule archived, changed to another action or no
 * longer naming the channel posts nothing), the item's fields under the
 * rule's scope, Slack's word on the channel (C15), then `chat.postMessage`.
 */
export async function runChatChannelPost(input: ChatChannelPostInput): Promise<ChatChannelPostOutcome> {
    if (!isSlackAvailable()) return 'skipped';
    const ctx = await buildTenantSystemJobContext({ tenantId: input.tenantId, tenantSlug: input.tenantSlug ?? undefined, job: 'chat-channel-post', discriminator: input.channelId });
    const read = await runInTenantReadContext(ctx, async (db) => {
        const [rule, channel] = await Promise.all([AutomationRuleRepository.getById(db, ctx.tenantId, input.ruleId), ChatRepository.channel(db, ctx, input.channelId)]);
        const token = channel && postable(channel) ? await ChatRepository.tokenOf(db, ctx, channel.connectionId) : null;
        return { rule, channel, token };
    });
    const config = read.rule && !read.rule.deletedAt ? notifyOf(read.rule) : null;
    if (!config || !config.chatChannelIds.includes(input.channelId) || !read.channel) {
        recordChatChannelPost({ outcome: 'skipped' });
        return 'skipped';
    }
    if (!read.token || !postable(read.channel)) {
        recordChatChannelPost({ outcome: read.channel.sharedOutside ? 'shared' : 'skipped' });
        return read.channel.sharedOutside ? 'shared' : 'skipped';
    }
    const v: ProjectVisibility = read.rule!.projectId ? { kind: 'GRANTED', projectIds: [read.rule!.projectId] } : { kind: 'ALL' };
    const item = input.workItemId ? await itemFields(ctx, v, input.workItemId, input.tenantSlug) : null;
    if (input.workItemId && !item) {
        // Gone, deleted, or outside the rule's scope (decision 654's reasoning): nothing of it is posted.
        recordChatChannelPost({ outcome: 'skipped' });
        return 'skipped';
    }
    const words = wordsOf(config, item);
    if (!words) {
        recordChatChannelPost({ outcome: 'skipped' });
        return 'skipped';
    }
    const link = !item && input.tenantSlug && input.entityType === 'Page' ? appLink(tenantPagePath(input.tenantSlug, input.entityId)) : null;
    const token = read.token;
    const providerChannelId = read.channel.providerChannelId;
    try {
        const info = await slackChannelInfo(token, providerChannelId);
        if (info.state === 'refused') {
            // Another of Slack's codes says nothing about the channel: no post, the channel kept (final).
            logger.warn('slack refused a channel read', { component: 'chat', tenantId: input.tenantId, code: info.error ?? 'unknown' });
            recordChatChannelPost({ outcome: 'failed' });
            return 'failed';
        }
        if (info.state === 'shared' || info.state === 'unknown') {
            await stopChannel(ctx, input, 'SHARED_OUTSIDE');
            recordChatChannelPost({ outcome: 'shared' });
            return 'shared';
        }
        if (info.state === 'gone' || info.state === 'archived' || !info.isMember) {
            await stopChannel(ctx, input, info.state === 'archived' ? 'ARCHIVED' : info.state === 'gone' ? 'CHANNEL_NOT_FOUND' : 'NOT_IN_CHANNEL');
            recordChatChannelPost({ outcome: 'removed' });
            return 'removed';
        }
        const answer = await postSlackChannelMessage(token, providerChannelId, channelPostBlocks(chatWords(), { words, item, link }));
        if (answer.ok) {
            recordChatChannelPost({ outcome: 'posted' });
            return 'posted';
        }
        const removal = REMOVAL_CODES[answer.error];
        if (removal) {
            await stopChannel(ctx, input, removal);
            recordChatChannelPost({ outcome: 'removed' });
            return 'removed';
        }
        // Any other answer is final (the map's "Delivery"), named by its code only.
        logger.warn('slack refused a channel post', { component: 'chat', tenantId: input.tenantId, code: answer.error });
        recordChatChannelPost({ outcome: 'failed' });
        return 'failed';
    } catch (err) {
        if (err instanceof IntegrationRateLimitedError) return retryOrFail(input, Math.min(Math.max(err.retryAfterSeconds ?? 1, 1), CHAT_POST_RETRY_AFTER_MAX_S));
        if (err instanceof IntegrationAuthError) {
            await stopOnRefusedCredential(input.tenantId, input.tenantSlug, read.channel.connectionId);
            recordChatChannelPost({ outcome: 'failed' });
            return 'failed';
        }
        if (err instanceof ProviderHttpError && err.status < 500) {
            recordChatChannelPost({ outcome: 'failed' });
            return 'failed';
        }
        // A 5xx, a timeout or a lost connection: tried again, at most three times in all.
        logger.warn('slack channel post failed', { component: 'chat', tenantId: input.tenantId, attempt: input.attempt, error: err instanceof Error ? err.name : 'unknown' });
        return retryOrFail(input, CHAT_POST_BACKOFF_S[input.attempt] ?? 30);
    }
}
