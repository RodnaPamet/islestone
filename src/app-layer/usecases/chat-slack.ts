/**
 * What arrives from Slack, after `acceptSlackRequest` verified it (sub-phase
 * 5.4a; ADR 0022; docs/chat.md; the map's "Receiving", "Create a work item from
 * a message", "Item previews", "Authority (ADR 0003)" and rules 6 to 8, 11,
 * 14 to 17, 23, 24 and 27 to 30; owner decisions 705 to 709).
 *
 *   - **The workspace** is resolved from the payload's Slack team id alone,
 *     under `runWithoutRls({ reason: 'webhook-ingest' })` (the surface's one
 *     pre-workspace read); an unknown team, or one not CONNECTED, stores
 *     nothing (a 200, `chat.received` `unknown_workspace`).
 *   - **Events** are acknowledged at once: deduplicated on `event_id` in Redis
 *     for two hours (and by the job's id), then queued: `link_shared` as
 *     `chat-preview`, `app_uninstalled` and `tokens_revoked` as `chat-event`.
 *   - **A person's act** (the shortcut, the modal's submit, `/islestone`, the
 *     project options) runs as the member the Slack user linked, re-read on
 *     the act (by `resolveMemberContext`'s rule: ACTIVE, the act's keys; a Guest holds
 *     none, decision 204), with `ctx.chatAct` so every audit entry it writes
 *     carries `via: 'slack'` and the connection and link ids. A Slack user
 *     with no link is asked to link and nothing else happens.
 *   - **The act's reads** (owner decision 783): the connection, its
 *     workspace, the link and the member in one statement, then the form's
 *     choices in one tenant transaction, at most four statements before
 *     `views.open`.
 *   - **Create** goes through `createWorkItemInTx` in the project's create
 *     queue, refused after a 1.5-second wait rather than answered late (rule
 *     30); the description is the modal's text as a plain string, recording
 *     no mention (decision 129); the message's permalink becomes a URL link in
 *     the same transaction.
 *   - **Previews** are built in the `chat-preview` job for the poster's linked
 *     membership only (decision 708), C12's fields (decision 709), never in a
 *     channel Slack does not confirm is the organisation's own (decision 712).
 *
 * Nothing from a payload reaches a log line, an audit entry or a metric but
 * ids, codes and statuses (rule 24). Written fresh for Islestone.
 */
import type { MembershipStatus, Role } from '@prisma/client';

import { logEvent } from '../events/audit';
import { IntegrationAuthError } from '../integrations/http-errors';
import {
    openSlackView,
    sendSlackUnfurl,
    slackChannelSharing,
    slackDisplayNames,
    slackPermalink,
} from '../integrations/providers/chat/slack';
import { postToSlackResponseUrl } from '../integrations/providers/chat/response-url';
import { enqueue } from '../jobs/queue';
import { appLink } from '../notifications/app-link';
import { visibleProjects } from '../policies/project-visibility';
import { ChatRepository } from '../repositories/ChatRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { ProjectRepository } from '../repositories/ProjectRepository';
import { WorkItemTypeRepository } from '../repositories/WorkItemTypeRepository';
import { WorkItemLinkRepository } from '../repositories/WorkItemRepository';
import type { RequestContext } from '../types';
import { memberContextFromMembership, resolveMemberContext } from '../context-system';
import { enqueueCalendarSync } from './calendar-sync-enqueue';
import { addChatChannelFromSlack, removeChatChannelFromSlack } from './chat-channel';
import { chatJobId, stopOnRefusedCredential } from './chat-connection';
import { FIELD_HIDDEN, FIELD_SET_UNMET } from './field-set';
import { inProjectSequenceQueue } from './project-sequence-queue';
import { createWorkItemInTx, emitCreatedItemBells, getWorkItemByKey } from './work-item';
import { getWorkItemRefs } from './work-item-refs';
import { appendAuditEntryOrQueue } from '@/lib/audit';
import { PREVIEW_LINKS_MAX, previewableItemLink } from '@/lib/chat/item-links';
import {
    ACTION,
    BLOCK,
    CREATE_MODAL_CALLBACK_ID,
    CREATE_SHORTCUT_CALLBACK_ID,
    createWorkItemModal,
    createdModal,
    ephemeralText,
    ephemeralWithLink,
    itemPreviewBlocks,
    projectOptions,
    type ModalChoice,
} from '@/lib/chat/slack/blocks';
import type { LinkSharedEvent, MessageShortcut, OptionsLoad, SlashCommand, ViewSubmission } from '@/lib/chat/slack/payloads';
import { slashCommandIntent } from '@/lib/chat/slack/payloads';
import { isTrustedSlackResponseUrl } from '@/lib/chat/slack/response-url';
import { firstLineOf, mentionedSlackUserIds, slackTextToPlain } from '@/lib/chat/slack/text';
import { isSlackAvailable } from '@/lib/chat/switch';
import { chatWords } from '@/lib/chat/words';
import { runInTenantContext, runInTenantJobContext, runInTenantReadContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { AppError } from '@/lib/errors/types';
import { recordChatAct, recordChatReceived } from '@/lib/observability/metrics';
import { logger } from '@/lib/observability/logger';
import { getRedis } from '@/lib/redis';
import { hasPermission } from '@/lib/security/permission-key';
import { tenantFieldDecrypter } from '@/lib/security/tenant-field-encryption';

/** A create waits at most this long for the project's create queue before answering "busy" (rule 30). */
export const CHAT_CREATE_QUEUE_WAIT_MS = 1500;
/** The projects a modal's static select holds; more open the external select (Slack's cap is 100). */
export const CHAT_MODAL_STATIC_PROJECTS = 100;
/** Events are deduplicated on their id for two hours (Slack retries within about five minutes). */
export const CHAT_EVENT_DEDUPE_MS = 2 * 60 * 60 * 1000;
/** A display-name read before the modal opens waits at most this long (Slack's trigger lives three seconds). */
const NAMES_DEADLINE_MS = 800;

const ID = /^[a-z0-9]{20,40}$/;

// ─── The workspace ───────────────────────────────────────────────────

export interface ResolvedChatConnection {
    tenantId: string;
    tenantSlug: string;
    connectionId: string;
}

/** The connection a Slack team names (rule 11): CONNECTED in a live workspace, or null. */
export async function resolveSlackConnection(teamId: string): Promise<ResolvedChatConnection | null> {
    const row = await runWithoutRls({ reason: 'webhook-ingest' }, (db) => ChatRepository.byProviderWorkspace(db, 'SLACK', teamId));
    if (!row || row.state !== 'CONNECTED' || !row.tenant || row.tenant.deletedAt) return null;
    return { tenantId: row.tenantId, tenantSlug: row.tenant.slug, connectionId: row.id };
}

function appOrigin(): string | null {
    const url = appLink('/');
    return /^https?:\/\//.test(url) ? new URL(url).origin : null;
}

function accountPageUrl(slug: string): string {
    return appLink(`/t/${slug}/account/chat`);
}

// ─── Events ──────────────────────────────────────────────────────────

/** Claim an event id once; true when this delivery is the first. Redis unavailable: the job's id is the dedupe. */
async function firstDelivery(eventId: string): Promise<boolean> {
    const redis = getRedis();
    if (!redis) return true;
    try {
        const answer = await Promise.race([
            redis.set(`chat-event:${eventId}`, '1', 'PX', CHAT_EVENT_DEDUPE_MS, 'NX'),
            new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1000).unref()),
        ]);
        return answer !== null;
    } catch {
        return true;
    }
}

export type SlackEventInput =
    | { kind: 'link_shared'; teamId: string; eventId: string; event: LinkSharedEvent }
    | { kind: 'app_uninstalled' | 'tokens_revoked'; teamId: string; eventId: string };

export type SlackEventOutcome = 'queued' | 'duplicate' | 'ignored' | 'unknown_workspace';

/** An Events API delivery, after the signature: resolved, deduplicated and queued. Never fetches. */
export async function receiveSlackEvent(input: SlackEventInput): Promise<SlackEventOutcome> {
    const connection = await resolveSlackConnection(input.teamId);
    if (!connection) {
        recordChatReceived({ kind: 'event', outcome: 'unknown_workspace' });
        return 'unknown_workspace';
    }
    const jobKey = input.eventId.replace(/[^A-Za-z0-9_-]/g, '');
    if (input.kind === 'link_shared') {
        const links = previewLinksOf(input.event, connection.tenantSlug);
        // Typed in the composer (no channel Slack can describe yet), or no work-item link of this workspace: nothing to preview.
        if (links.length === 0 || input.event.source === 'composer') {
            recordChatReceived({ kind: 'event', outcome: 'ignored' });
            return 'ignored';
        }
        if (!(await firstDelivery(input.eventId))) {
            recordChatReceived({ kind: 'event', outcome: 'duplicate' });
            return 'duplicate';
        }
        await enqueue(
            'chat-preview',
            {
                tenantId: connection.tenantId,
                tenantSlug: connection.tenantSlug,
                connectionId: connection.connectionId,
                providerUserId: input.event.user,
                channel: input.event.channel,
                unfurlId: input.event.unfurl_id ?? null,
                source: input.event.source ?? null,
                shareTs: input.event.message_ts ?? null,
                links,
            },
            { jobId: chatJobId('chat-preview', jobKey) },
        );
    } else {
        if (!(await firstDelivery(input.eventId))) {
            recordChatReceived({ kind: 'event', outcome: 'duplicate' });
            return 'duplicate';
        }
        await enqueue(
            'chat-event',
            { tenantId: connection.tenantId, tenantSlug: connection.tenantSlug, connectionId: connection.connectionId, kind: input.kind },
            { jobId: chatJobId('chat-event', jobKey) },
        );
    }
    recordChatReceived({ kind: 'event', outcome: 'accepted' });
    return 'queued';
}

/** The event's work-item links on this deployment's host that name the connection's own workspace (rule 16), at most five. */
export function previewLinksOf(event: Pick<LinkSharedEvent, 'links'>, tenantSlug: string, origin: string | null = appOrigin()): string[] {
    const out: string[] = [];
    for (const link of event.links) {
        const item = previewableItemLink(link.url, origin);
        if (!item || item.tenantSlug !== tenantSlug || out.includes(link.url)) continue;
        out.push(link.url);
        if (out.length >= PREVIEW_LINKS_MAX) break;
    }
    return out;
}

// ─── The person behind an act ────────────────────────────────────────

type ActorResolution =
    | { kind: 'member'; ctx: RequestContext; connection: ResolvedChatConnection; token: string; identityId: string }
    | { kind: 'not_linked'; connection: ResolvedChatConnection }
    | { kind: 'not_active'; connection: ResolvedChatConnection }
    | { kind: 'unknown' };

/**
 * The Slack user's link and member, re-read on the act (rule 7), and the
 * connection's token, in ONE statement (owner decision 783: with the form's
 * choices, at most four statements before `views.open`): the connection, its
 * workspace, the link and the member under `webhook-ingest`
 * (`ChatRepository.slackActorOf`), the member resolved by the rule
 * `resolveMemberContext` applies (`memberContextFromMembership`), and the
 * token decrypted with the workspace's key only for a member.
 */
async function resolveSlackActor(teamId: string, providerUserId: string, job: string): Promise<ActorResolution> {
    const row = await runWithoutRls({ reason: 'webhook-ingest' }, (db) => ChatRepository.slackActorOf(db, teamId, providerUserId));
    if (!row || row.state !== 'CONNECTED' || row.tenantDeletedAt || !row.tokenEncrypted) return { kind: 'unknown' };
    const connection: ResolvedChatConnection = { tenantId: row.tenantId, tenantSlug: row.tenantSlug, connectionId: row.connectionId };
    if (!row.identityId || !row.userId) return { kind: 'not_linked', connection };
    const resolved = memberContextFromMembership(
        row.memberRole && row.memberStatus
            ? {
                  role: row.memberRole as Role,
                  status: row.memberStatus as MembershipStatus,
                  customRole: row.customRoleId && row.customRoleBaseRole ? { baseRole: row.customRoleBaseRole as Role, grantsJson: row.customRoleGrantsJson } : null,
              }
            : null,
        { tenantId: row.tenantId, userId: row.userId, job, discriminator: row.identityId, tenantSlug: row.tenantSlug },
    );
    if (!resolved.ok) return { kind: 'not_active', connection };
    let token: string;
    try {
        token = (await tenantFieldDecrypter(row.tenantId))(row.tokenEncrypted);
    } catch (err) {
        logger.warn('slack token could not be read', { component: 'chat', tenantId: row.tenantId, error: err instanceof Error ? err.name : 'unknown' });
        return { kind: 'unknown' };
    }
    return {
        kind: 'member',
        connection,
        token,
        identityId: row.identityId,
        ctx: { ...resolved.ctx, chatAct: { provider: 'slack', connectionId: row.connectionId, identityId: row.identityId } },
    };
}

/** A refusal of a linked member's act: audited `AUTHZ_DENIED` with `via`, answered with one sentence. */
async function refuseAct(ctx: RequestContext, verb: string, reason: string): Promise<void> {
    await appendAuditEntryOrQueue({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        actorType: 'USER',
        entity: 'ChatIdentity',
        entityId: ctx.chatAct?.identityId ?? 'unknown',
        action: 'AUTHZ_DENIED',
        details: `A Slack act was refused (${verb})`,
        detailsJson: { category: 'access', event: 'authz_denied', reason, role: ctx.role },
        requestId: ctx.requestId,
        metadataJson: { role: ctx.role, verb, via: 'slack', chatConnectionId: ctx.chatAct?.connectionId ?? null },
    });
}

function mayCreateFromChat(ctx: RequestContext): boolean {
    return ctx.permissions.canWrite && hasPermission(ctx.appPermissions, 'work_items.create') && hasPermission(ctx.appPermissions, 'projects.view');
}

/** The ephemeral "Link your Islestone account" answer (never links by itself). */
function linkPrompt(slug: string) {
    const t = chatWords();
    return ephemeralWithLink(t('answers.linkPrompt'), accountPageUrl(slug), t('answers.linkLabel'));
}

function touchActed(ctx: RequestContext, identityId: string): Promise<void> {
    return runInTenantContext(ctx, async (db) => {
        const now = new Date();
        await ChatRepository.touchActed(db, ctx, identityId, now);
        await ChatRepository.touchReceived(db, ctx, ctx.chatAct!.connectionId, now);
    }).catch(() => undefined);
}

// ─── The create form ─────────────────────────────────────────────────

/** Where the modal came from, carried by Slack and returned with the submit (never stored). */
interface ModalOrigin {
    v: 1;
    c: string;
    ch?: string;
    ts?: string;
}

function encodeOrigin(origin: ModalOrigin): string {
    return JSON.stringify(origin);
}

function decodeOrigin(raw: string | undefined): ModalOrigin | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as Partial<ModalOrigin>;
        if (parsed.v !== 1 || typeof parsed.c !== 'string' || !ID.test(parsed.c)) return null;
        const ch = typeof parsed.ch === 'string' && /^[CG][A-Z0-9]{2,30}$/.test(parsed.ch) ? parsed.ch : undefined;
        const ts = typeof parsed.ts === 'string' && /^[0-9]{1,12}\.[0-9]{1,8}$/.test(parsed.ts) ? parsed.ts : undefined;
        return { v: 1, c: parsed.c, ...(ch && ts ? { ch, ts } : {}) };
    } catch {
        return null;
    }
}

/** The member's projects they may create in (visible, unarchived) and the workspace's types, in one read. */
async function formChoices(ctx: RequestContext): Promise<{ projects: ModalChoice[]; types: ModalChoice[] }> {
    return runInTenantReadContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const [projects, types] = await Promise.all([ProjectRepository.list(db, ctx, v), WorkItemTypeRepository.list(db, ctx)]);
        return {
            projects: projects.map((p) => ({ id: p.id, label: `${p.keyPrefix} · ${p.name}` })),
            types: types.map((t) => ({ id: t.id, label: t.name })),
        };
    });
}

async function openCreateModal(
    actor: Extract<ActorResolution, { kind: 'member' }>,
    triggerId: string,
    seed: { title: string; description: string; origin: ModalOrigin },
): Promise<'done' | 'no_projects' | 'failed'> {
    const t = chatWords();
    const { projects, types } = await formChoices(actor.ctx);
    if (projects.length === 0 || types.length === 0) return 'no_projects';
    const view = createWorkItemModal(t, {
        projects,
        projectsBeyondStatic: projects.length > CHAT_MODAL_STATIC_PROJECTS,
        types,
        title: seed.title,
        description: seed.description,
        linksBack: Boolean(seed.origin.ch && seed.origin.ts),
        privateMetadata: encodeOrigin(seed.origin),
    });
    try {
        await openSlackView(actor.token, triggerId, view);
        return 'done';
    } catch (err) {
        if (err instanceof IntegrationAuthError) await stopOnRefusedCredential(actor.connection.tenantId, actor.connection.tenantSlug, actor.connection.connectionId);
        logger.warn('slack modal could not be opened', { component: 'chat', tenantId: actor.ctx.tenantId, code: (err as { code?: unknown })?.code ?? null });
        return 'failed';
    }
}

/**
 * "Create work item" on a message's menu (decisions 706 and 707): within
 * Slack's three seconds, the member's link and keys, their projects and the
 * message's mentions by display name, then `views.open`. Answers what the
 * receiver returns (always an empty 200; any sentence goes through the
 * payload's `response_url`).
 */
export async function openCreateFromShortcut(payload: MessageShortcut): Promise<void> {
    if (payload.callback_id !== CREATE_SHORTCUT_CALLBACK_ID || payload.is_enterprise_install) return;
    const t = chatWords();
    const actor = await resolveSlackActor(payload.team.id, payload.user.id, 'chat-shortcut');
    const responseUrl = isTrustedSlackResponseUrl(payload.response_url) ? payload.response_url : undefined;
    if (actor.kind === 'unknown') {
        recordChatReceived({ kind: 'interaction', outcome: 'unknown_workspace' });
        return;
    }
    if (actor.kind !== 'member') {
        recordChatAct({ act: 'open_create', outcome: 'not_linked' });
        await postToSlackResponseUrl(responseUrl, actor.kind === 'not_linked' ? linkPrompt(actor.connection.tenantSlug) : ephemeralText(t('answers.notActive')));
        return;
    }
    if (!mayCreateFromChat(actor.ctx)) {
        await refuseAct(actor.ctx, 'create_work_item', 'WORK_ITEMS_CREATE_REQUIRED');
        recordChatAct({ act: 'open_create', outcome: 'refused' });
        await postToSlackResponseUrl(responseUrl, ephemeralText(t('answers.notAllowed')));
        return;
    }
    const text = payload.message.text ?? '';
    const names = await slackDisplayNames(actor.token, mentionedSlackUserIds(text), NAMES_DEADLINE_MS);
    const plain = slackTextToPlain(text, names, t('answers.unknownPerson'));
    const outcome = await openCreateModal(actor, payload.trigger_id, {
        title: firstLineOf(plain, 200),
        description: plain,
        origin: { v: 1, c: actor.connection.connectionId, ch: payload.channel.id, ts: payload.message.ts },
    });
    if (outcome === 'no_projects') await postToSlackResponseUrl(responseUrl, ephemeralText(t('answers.noProjects')));
    recordChatAct({ act: 'open_create', outcome: outcome === 'done' ? 'done' : outcome === 'no_projects' ? 'skipped' : 'failed' });
    await touchActed(actor.ctx, actor.identityId);
}

/** Slack's `response_action` answers to a view submission. */
export type ViewSubmissionAnswer =
    | { response_action: 'errors'; errors: Record<string, string> }
    | { response_action: 'update'; view: Record<string, unknown> }
    | Record<string, never>;

function stateValue(payload: ViewSubmission, block: string, action: string): { value: string | null; selected: string | null } {
    const v = payload.view.state.values[block]?.[action];
    return { value: v?.value ?? null, selected: v?.selected_option?.value ?? null };
}

/** Run `fn` in the project's create queue unless it waits past `waitMs`: then `busy`, and `fn` never runs (rule 30). */
export async function inCreateQueueWithin<T>(tenantId: string, projectId: string, waitMs: number, fn: () => Promise<T>): Promise<T | 'busy'> {
    let started = false;
    let abandoned = false;
    const work = inProjectSequenceQueue(tenantId, projectId, async () => {
        if (abandoned) return 'busy' as const;
        started = true;
        return fn();
    });
    const timer = new Promise<'busy'>((resolve) => {
        setTimeout(() => {
            if (!started) {
                abandoned = true;
                resolve('busy');
            }
        }, waitMs).unref();
    });
    return Promise.race([work, timer]);
}

/**
 * The modal's submit: the item created as the member through
 * `createWorkItemInTx`, every check it makes, the permalink as a URL link in
 * the same transaction (when the member may edit items), audited with `via`.
 * A refusal is answered in the modal (`response_action: errors`); success
 * replaces the modal with "ISL-12 created".
 */
export async function submitCreateModal(payload: ViewSubmission): Promise<ViewSubmissionAnswer> {
    if (payload.view.callback_id !== CREATE_MODAL_CALLBACK_ID) return {};
    const t = chatWords();
    const origin = decodeOrigin(payload.view.private_metadata);
    const actor = await resolveSlackActor(payload.team.id, payload.user.id, 'chat-create');
    if (actor.kind === 'unknown' || !origin || (actor.kind !== 'not_linked' && actor.kind !== 'not_active' && origin.c !== actor.connection.connectionId)) {
        return { response_action: 'errors', errors: { [BLOCK.project]: t('answers.failed') } };
    }
    if (actor.kind !== 'member') {
        recordChatAct({ act: 'create', outcome: 'not_linked' });
        return { response_action: 'errors', errors: { [BLOCK.project]: t(actor.kind === 'not_linked' ? 'answers.linkPrompt' : 'answers.notActive') } };
    }
    const ctx = actor.ctx;
    if (!mayCreateFromChat(ctx)) {
        await refuseAct(ctx, 'create_work_item', 'WORK_ITEMS_CREATE_REQUIRED');
        recordChatAct({ act: 'create', outcome: 'refused' });
        return { response_action: 'errors', errors: { [BLOCK.project]: t('answers.notAllowed') } };
    }
    const projectId = stateValue(payload, BLOCK.project, ACTION.project).selected;
    const typeId = stateValue(payload, BLOCK.type, ACTION.type).selected;
    const title = (stateValue(payload, BLOCK.title, ACTION.title).value ?? '').trim();
    const description = stateValue(payload, BLOCK.description, ACTION.description).value ?? '';
    if (!projectId || !ID.test(projectId)) return { response_action: 'errors', errors: { [BLOCK.project]: t('answers.chooseProject') } };
    if (!typeId || !ID.test(typeId)) return { response_action: 'errors', errors: { [BLOCK.type]: t('answers.chooseType') } };
    if (!title) return { response_action: 'errors', errors: { [BLOCK.title]: t('answers.titleNeeded') } };

    // The link back, read before the transaction (a network call never runs inside one).
    const mayLink = hasPermission(ctx.appPermissions, 'work_items.edit');
    const permalink = mayLink && origin.ch && origin.ts ? await slackPermalink(actor.token, origin.ch, origin.ts).catch(() => null) : null;

    let created;
    try {
        created = await inCreateQueueWithin(ctx.tenantId, projectId, CHAT_CREATE_QUEUE_WAIT_MS, () =>
            runInTenantContext(ctx, async (db) => {
                const item = await createWorkItemInTx(
                    db,
                    ctx,
                    { projectId, typeId, title, description: description.trim() ? description : null },
                    { metadata: { via: 'slack', chatConnectionId: actor.connection.connectionId } },
                );
                if (permalink) {
                    const link = await WorkItemLinkRepository.link(db, ctx, item.id, { type: 'URL', location: permalink, title: null });
                    await logEvent(db, ctx, {
                        action: 'WORK_ITEM_LINKED',
                        entityType: 'WorkItem',
                        entityId: item.id,
                        details: `Linked ${item.key} to a URL`,
                        detailsJson: { category: 'relationship', operation: 'linked', sourceEntity: 'WorkItem', sourceId: item.id, targetEntity: 'WorkItemLink', targetId: link.id, relation: 'URL' },
                    });
                }
                return item;
            }),
        );
    } catch (err) {
        recordChatAct({ act: 'create', outcome: 'refused' });
        return { response_action: 'errors', errors: refusalErrors(err, t) };
    }
    if (created === 'busy') {
        recordChatAct({ act: 'create', outcome: 'busy' });
        return { response_action: 'errors', errors: { [BLOCK.project]: t('answers.busy') } };
    }
    await emitCreatedItemBells(ctx, created);
    await enqueueCalendarSync(ctx, { userIds: [created.assigneeId] });
    await touchActed(ctx, actor.identityId);
    recordChatAct({ act: 'create', outcome: 'done' });
    const url = appLink(`/t/${actor.connection.tenantSlug}/work-items/${created.key}`);
    return { response_action: 'update', view: createdModal(t, { key: created.key, title: created.title, url }) };
}

/** A create's refusal, said in the modal beside the field it concerns; nothing else of the error leaves. */
function refusalErrors(err: unknown, t: ReturnType<typeof chatWords>): Record<string, string> {
    if (err instanceof AppError) {
        const reason = (err.details as { reason?: unknown } | undefined)?.reason;
        if (reason === FIELD_SET_UNMET) return { [BLOCK.type]: t('answers.fieldsMissing') };
        if (reason === FIELD_HIDDEN) return { [BLOCK.description]: t('answers.descriptionHidden') };
        if (reason === 'PROJECT_ARCHIVED') return { [BLOCK.project]: t('answers.projectArchived') };
        if (err.status === 404) return { [BLOCK.project]: t('answers.projectGone') };
        if (err.status === 403) return { [BLOCK.project]: t('answers.notAllowed') };
        if (err.status === 400) return { [BLOCK.title]: t('answers.invalid') };
    }
    logger.warn('slack create failed', { component: 'chat', error: err instanceof Error ? err.name : 'unknown' });
    return { [BLOCK.project]: t('answers.failed') };
}

/** The project select's options past the static hundred (`block_suggestion`): the member's projects whose name or key holds the text. */
export async function loadProjectOptions(payload: OptionsLoad): Promise<{ options: unknown[] }> {
    if (payload.action_id !== ACTION.project) return { options: [] };
    const actor = await resolveSlackActor(payload.team.id, payload.user.id, 'chat-options');
    if (actor.kind !== 'member' || !mayCreateFromChat(actor.ctx)) return { options: [] };
    const { projects } = await formChoices(actor.ctx);
    const q = payload.value.trim().toLowerCase();
    return projectOptions(q ? projects.filter((p) => p.label.toLowerCase().includes(q)) : projects);
}

// ─── `/islestone` ────────────────────────────────────────────────────

/**
 * `/islestone`'s inline answer (rule 27): `new <title>` opens the form,
 * `link` the account page, `channel add` and `channel remove` (5.4b) add and
 * remove the channel it is run in, anything else help.
 */
export async function answerSlashCommand(command: SlashCommand): Promise<Record<string, unknown> | null> {
    const t = chatWords();
    if (command.is_enterprise_install === 'true') return ephemeralText(t('answers.notConnected'));
    const intent = slashCommandIntent(command.text);
    if (intent.word === 'help') {
        recordChatAct({ act: 'help', outcome: 'done' });
        return ephemeralText(t('answers.help'));
    }
    const actor = await resolveSlackActor(command.team_id, command.user_id, 'chat-command');
    if (actor.kind === 'unknown') {
        recordChatReceived({ kind: 'command', outcome: 'unknown_workspace' });
        return ephemeralText(t('answers.notConnected'));
    }
    if (intent.word === 'link') {
        recordChatAct({ act: 'link_prompt', outcome: 'done' });
        return linkPrompt(actor.connection.tenantSlug);
    }
    if (actor.kind === 'not_linked') {
        recordChatAct({ act: 'open_create', outcome: 'not_linked' });
        return linkPrompt(actor.connection.tenantSlug);
    }
    if (actor.kind === 'not_active') return ephemeralText(t('answers.notActive'));
    if (intent.word === 'channelAdd' || intent.word === 'channelRemove') {
        // 5.4b (C14): the channel words, as the linked member, under `integrations.manage`.
        const answer =
            intent.word === 'channelAdd'
                ? await addChatChannelFromSlack(actor, command, refuseAct)
                : await removeChatChannelFromSlack(actor, command, refuseAct);
        await touchActed(actor.ctx, actor.identityId);
        return answer;
    }
    if (!mayCreateFromChat(actor.ctx)) {
        await refuseAct(actor.ctx, 'create_work_item', 'WORK_ITEMS_CREATE_REQUIRED');
        recordChatAct({ act: 'open_create', outcome: 'refused' });
        return ephemeralText(t('answers.notAllowed'));
    }
    const outcome = await openCreateModal(actor, command.trigger_id, { title: intent.title, description: '', origin: { v: 1, c: actor.connection.connectionId } });
    recordChatAct({ act: 'open_create', outcome: outcome === 'done' ? 'done' : outcome === 'no_projects' ? 'skipped' : 'failed' });
    await touchActed(actor.ctx, actor.identityId);
    if (outcome === 'no_projects') return ephemeralText(t('answers.noProjects'));
    if (outcome === 'failed') return ephemeralText(t('answers.failed'));
    return null;
}

// ─── Item previews (the `chat-preview` job) ──────────────────────────

export type ChatPreviewOutcome = 'previewed' | 'prompted' | 'none' | 'skipped';

/**
 * One `link_shared`'s previews, for the poster's linked membership (decision
 * 708): the poster linked, ACTIVE, holding `work_items.view`; the channel one
 * Slack confirms is the organisation's own (decision 712); each link's item
 * live and visible to them; C12's fields only (decision 709). A poster with no
 * link gets Slack's own prompt, shown to them alone.
 */
export async function runChatPreview(input: {
    tenantId: string;
    tenantSlug: string;
    connectionId: string;
    providerUserId: string;
    channel: string;
    unfurlId: string | null;
    source: 'composer' | 'conversations_history' | null;
    shareTs: string | null;
    links: string[];
}): Promise<ChatPreviewOutcome> {
    if (!isSlackAvailable()) return 'skipped';
    const t = chatWords();
    const scope = { tenantId: input.tenantId };
    const { identity, token } = await runInTenantJobContext({ tenantId: input.tenantId, source: 'chat-preview' }, async (db) => {
        const [identity, token] = await Promise.all([
            ChatRepository.identityOfProviderUser(db, scope, input.connectionId, input.providerUserId),
            ChatRepository.tokenOf(db, scope, input.connectionId),
        ]);
        return { identity, token };
    });
    if (!token) return 'skipped';
    const target =
        input.unfurlId && input.source
            ? { unfurlId: input.unfurlId, source: input.source }
            : input.shareTs
              ? { channel: input.channel, ts: input.shareTs }
              : null;
    if (!target) return 'skipped';
    try {
        if (!identity) {
            await sendSlackUnfurl(token, target, { userAuthRequired: true, userAuthUrl: accountPageUrl(input.tenantSlug), userAuthMessage: t('preview.linkPrompt') });
            recordChatAct({ act: 'preview', outcome: 'not_linked' });
            return 'prompted';
        }
        if ((await slackChannelSharing(token, input.channel)) !== 'internal') {
            recordChatAct({ act: 'preview', outcome: 'skipped' });
            return 'none';
        }
        const member = await resolveMemberContext({ tenantId: input.tenantId, userId: identity.userId, job: 'chat-preview', discriminator: identity.id });
        if (!member) {
            recordChatAct({ act: 'preview', outcome: 'refused' });
            return 'none';
        }
        const ctx: RequestContext = { ...member, chatAct: { provider: 'slack', connectionId: input.connectionId, identityId: identity.id } };
        if (!hasPermission(ctx.appPermissions, 'work_items.view')) {
            await refuseAct(ctx, 'preview_work_item', 'WORK_ITEMS_VIEW_REQUIRED');
            recordChatAct({ act: 'preview', outcome: 'refused' });
            return 'none';
        }
        const unfurls = await previewsFor(ctx, input.tenantSlug, input.links);
        if (Object.keys(unfurls).length === 0) {
            recordChatAct({ act: 'preview', outcome: 'skipped' });
            return 'none';
        }
        await sendSlackUnfurl(token, target, { unfurls });
        await runInTenantContext(ctx, async (db) => {
            const now = new Date();
            await ChatRepository.touchActed(db, ctx, identity.id, now);
            await ChatRepository.touchReceived(db, ctx, input.connectionId, now);
        });
        recordChatAct({ act: 'preview', outcome: 'done' });
        return 'previewed';
    } catch (err) {
        if (err instanceof IntegrationAuthError) await stopOnRefusedCredential(input.tenantId, input.tenantSlug, input.connectionId);
        recordChatAct({ act: 'preview', outcome: 'failed' });
        logger.warn('slack preview failed', { component: 'chat', tenantId: input.tenantId, error: err instanceof Error ? err.name : 'unknown' });
        return 'none';
    }
}

/** Each link's preview, keyed by its URL: only items live and visible to the member (rule 16). */
async function previewsFor(ctx: RequestContext, tenantSlug: string, links: readonly string[]): Promise<Record<string, Record<string, unknown>>> {
    const t = chatWords();
    const origin = appOrigin();
    const found: Array<{ url: string; id: string }> = [];
    for (const url of links.slice(0, PREVIEW_LINKS_MAX)) {
        const link = previewableItemLink(url, origin);
        if (!link || link.tenantSlug !== tenantSlug) continue;
        try {
            // guardrail-allow: n+1 — one read per link, at most five a message.
            const { item } = await getWorkItemByKey(ctx, link.key);
            found.push({ url, id: item.id });
        } catch {
            // Not found, deleted or invisible to the poster: no preview, said alike.
        }
    }
    if (found.length === 0) return {};
    const { refs } = await getWorkItemRefs(ctx, found.map((f) => f.id));
    const assignees = [...new Set(refs.flatMap((r) => (r.access === 'read' && r.assigneeId ? [r.assigneeId] : [])))];
    const names = new Map(
        (await runInTenantReadContext(ctx, (db) => MembershipRepository.partiesOf(db, ctx, assignees))).map((p) => [p.userId, p.name] as const),
    );
    const byId = new Map(refs.map((r) => [r.id, r]));
    const out: Record<string, Record<string, unknown>> = {};
    for (const f of found) {
        const ref = byId.get(f.id);
        if (!ref || ref.access !== 'read') continue;
        out[f.url] = itemPreviewBlocks(t, {
            key: ref.key,
            title: ref.title,
            statusName: ref.stateName,
            assigneeName: ref.assigneeId ? (names.get(ref.assigneeId) ?? null) : null,
            dueDate: ref.dueDate,
            projectKey: ref.key.split('-')[0] ?? ref.key,
            url: appLink(`/t/${tenantSlug}/work-items/${ref.key}`),
        });
    }
    return out;
}
