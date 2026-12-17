/**
 * The action executor (sub-phase 5.1a; docs/porting/maps/5.1.md, "Actions"
 * and "Who an automation acts as"; owner decisions 617, 624 and 626; the
 * map's rules 3, 4 and 7).
 *
 * `executeAction` runs one rule's action for one event, under the execution's
 * automation context (`automation-context.ts`: the workspace's system user,
 * `actorType: 'AUTOMATION'`, the action's keys alone). Every action goes
 * through the usecase a person would call (the map's rule 4), so field sets,
 * the Done check, versions, audit, change notices, bells and the post-commit
 * automation events apply; a refusal is the usecase's own code, recorded on
 * the execution. It never throws: a failure is a result.
 *
 *   - Set field: the single-field setters and `updateWorkItem`, each on the
 *     version the execution read; a 409 is retried once after a re-read, then
 *     fails `VERSION_CONFLICT`.
 *   - Assign: `assignWorkItem`.
 *   - Add comment: `addComment`, whose item-text door records no mention for
 *     an automation (`writesAsPerson` is false: the map's rule 3).
 *   - Notify: the people resolved at send time (`resolveListRecipients`,
 *     decision 79), the `AUTOMATION_NOTICE` bell and the immediate email by
 *     preference (decision 624); and (5.4b, C13) one `chat-channel-post` job
 *     per chat channel the rule names, queued after the bells commit
 *     (`queueChatChannelPosts`): the execution succeeds once the posts are
 *     queued, as "Call webhook" does, and fails `CHAT_CHANNEL_GONE` (or
 *     `CHAT_CHANNEL_SHARED`) when no named channel takes a post.
 *   - Create work item: `createWorkItem` with the check for this rule's open
 *     item for the same source inside the create's own transaction (decision
 *     626).
 *   - Add review step (5.1d, decision 627): `appendWorkItemReviewStep`, after
 *     the item's steps not yet opened, at most once per rule and round; a
 *     closed item is skipped (`ITEM_CLOSED`). Nobody responds.
 *   - Call webhook (5.1d, decision 659): `queueDeliveryToWebhook`, one
 *     delivery on 5.2c's engine with the execution's id as its key; the
 *     execution succeeds once the delivery is queued, and the delivery's own
 *     log says how it went.
 *
 * A target the action names that is gone (a state, a label, a member, a
 * project) answers `hold: 'SETTING_GONE'`, and the engine holds the rule.
 *
 * Copied from inflect-compliance `src/app-layer/automation/action-executor.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1): the never-throw
 * switch, the result shape and `refusedSummary`'s idea kept; `resolveActorCtx`,
 * the compliance actions, the agent and sub-flow arms and the `db` parameter
 * removed; the five work-item arms written for Islestone's usecases.
 */
import type { NotificationType } from '@prisma/client';

import { runInTenantContext } from '@/lib/db-context';
import { AppError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { addDays } from '@/lib/time/week';
import { tenantWorkItemPath } from '@/lib/work-item-paths';
import { tenantPagePath } from '@/lib/pages/paths';

import { webhookActorOf } from '@/lib/api/v1/serialize';

import { enqueueEmail } from '../notifications/enqueue';
import { createAutomationNotifications } from '../notifications/automation';
import { resolveListRecipients } from '../notifications/recipient-list';
import { memberDeliveries } from '../notifications/settings';
import { dayKeyInTz } from '../notifications/work-item-due';
import { visibleProjects } from '../policies/project-visibility';
import { AutomationCreatedWorkItemRepository, AutomationReviewStepAdditionRepository } from '../repositories/AutomationExecutionRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { WorkItemRepository, WorkItemWatcherRepository } from '../repositories/WorkItemRepository';
import {
    NOTICE_WORDS_MAX,
    type AddCommentActionConfig,
    type AddReviewStepActionConfig,
    type AssignActionConfig,
    type AutomationActionConfig,
    type CreateWorkItemActionConfig,
    type NotifyActionConfig,
    type SetFieldActionConfig,
    type WebhookActionConfig,
} from '../schemas/automation.schemas';
import type { RequestContext } from '../types';
import { setWorkItemCustomFieldValue } from '../usecases/custom-field';
import { setWorkItemCycle } from '../usecases/cycle';
import { setWorkItemMilestone } from '../usecases/milestone';
import { appendWorkItemReviewStep } from '../usecases/review';
import { queueChatChannelPosts, type ChannelPostsOutcome } from '../usecases/chat-channel';
import { queueDeliveryToWebhook } from '../usecases/webhook-delivery';
import { assignWorkItem, createWorkItem, setWorkItemState, setWorkItemWaitingOn, updateWorkItem } from '../usecases/work-item';
import { addComment, addWorkItemLabels, removeWorkItemLabel } from '../usecases/work-item-collab';
import { setWorkItemGoal } from '../usecases/work-item-goal';
import { notificationsTz } from '../usecases/work-item-shared';
import type { AutomationEventName } from './events';

/** What an action did, or why not; never thrown. */
export type ActionResult =
    | { status: 'SUCCEEDED'; outcome: Record<string, unknown> }
    | { status: 'SKIPPED'; code: string; outcome?: Record<string, unknown> }
    | { status: 'FAILED'; code: string; detail?: string; hold?: 'SETTING_GONE' };

/** The event an action runs for, as the dispatcher read it. */
export interface ActionEvent {
    tenantId: string;
    tenantSlug: string | null;
    event: AutomationEventName;
    entityType: string;
    entityId: string;
    /** The work item the event is about, if any (`events.ts`, decision 618). */
    itemId: string | null;
    emittedAt: Date;
    data: Record<string, unknown>;
    executionId: string;
}

export interface ExecutableRule {
    id: string;
    name: string;
    projectId: string | null;
    action: AutomationActionConfig;
}

/** The item as an action reads it. */
export interface ItemSnapshot {
    id: string;
    key: string;
    title: string;
    version: number;
    projectId: string;
    teamId: string;
    stateId: string;
    stateName: string;
    assigneeId: string | null;
    waitingOnUserId: string | null;
    createdByUserId: string;
    watcherIds: string[];
    archived: boolean;
}

const REASON = /^[A-Z][A-Z_]{1,63}$/;

/** A refusal's code: the usecase's named reason, else one by status. */
export function refusalCode(err: unknown): string {
    if (err instanceof AppError) {
        const reason = (err.details as { reason?: unknown } | undefined)?.reason;
        if (typeof reason === 'string' && REASON.test(reason)) return reason;
        if (err.status === 403) return 'NOT_ALLOWED_FOR_AUTOMATION';
        if (err.status === 404) return 'SETTING_GONE';
        if (err.status === 409) return 'CONFLICT';
        if (err.status === 400) return 'REFUSED';
        return 'ACTION_FAILED';
    }
    return 'ACTION_FAILED';
}

/** A refusal's detail: the usecase's own sentence, sanitised and cut; never content, never a stack. */
export function refusalDetail(err: unknown): string | undefined {
    if (!(err instanceof AppError)) return undefined;
    const text = sanitizePlainText(err.message).slice(0, 500);
    return text || undefined;
}

function failure(err: unknown): ActionResult {
    const code = refusalCode(err);
    return { status: 'FAILED', code, detail: refusalDetail(err), ...(code === 'SETTING_GONE' ? { hold: 'SETTING_GONE' as const } : {}) };
}

function isVersionConflict(err: unknown): boolean {
    return err instanceof AppError && (err.details as { reason?: unknown } | undefined)?.reason === 'VERSION_CONFLICT';
}

/** Read the item an action acts on; `null` when it is gone or out of reach. */
export async function readItemSnapshot(ctx: RequestContext, itemId: string): Promise<ItemSnapshot | null> {
    return runInTenantContext(ctx, async (db) => {
        const v = await visibleProjects(ctx, db);
        const row = await WorkItemRepository.automationSnapshot(db, ctx, v, itemId);
        if (!row) return null;
        const watchers = await WorkItemWatcherRepository.list(db, ctx, row.id);
        return {
            id: row.id,
            key: `${row.project.keyPrefix}-${row.number}`,
            title: row.title,
            version: row.version,
            projectId: row.projectId,
            teamId: row.teamId,
            stateId: row.stateId,
            stateName: row.state?.name ?? '',
            assigneeId: row.assigneeId,
            waitingOnUserId: row.waitingOnUserId,
            createdByUserId: row.createdByUserId,
            watcherIds: watchers.map((w) => w.userId),
            archived: row.project.archivedAt !== null,
        };
    });
}

/** Place the item's key, title and state into a rule's text; without an item they read as nothing. */
export function renderPlaceholders(text: string, item: Pick<ItemSnapshot, 'key' | 'title' | 'stateName'> | null): string {
    return text
        .replaceAll('{key}', item?.key ?? '')
        .replaceAll('{title}', item?.title ?? '')
        .replaceAll('{state}', item?.stateName ?? '');
}

/** The event's day (date-only, in `NOTIFICATIONS_TZ`), for a date relative to it. */
export function eventDay(event: Pick<ActionEvent, 'emittedAt'>): string {
    return dayKeyInTz(event.emittedAt, notificationsTz());
}

/**
 * Run one rule's action. `item` is the snapshot the engine read (`null` when
 * the event has no item, or it is gone). Never throws.
 */
export async function executeAction(ctx: RequestContext, rule: ExecutableRule, event: ActionEvent, item: ItemSnapshot | null): Promise<ActionResult> {
    try {
        switch (rule.action.actionType) {
            case 'NOTIFY':
                return await notify(ctx, rule, rule.action.config, event, item);
            case 'CREATE_WORK_ITEM':
                return await createItem(ctx, rule, rule.action.config, event, item);
            case 'SET_FIELD':
                return item ? await withVersionRetry(ctx, item, (v) => setField(ctx, rule.action.config as SetFieldActionConfig, event, v)) : noItem();
            case 'ASSIGN':
                return item ? await withVersionRetry(ctx, item, (v) => assign(ctx, rule.action.config as AssignActionConfig, v)) : noItem();
            case 'ADD_COMMENT':
                return item ? await comment(ctx, rule.action.config as AddCommentActionConfig, item) : noItem();
            case 'ADD_REVIEW_STEP':
                return item ? await addReviewStep(ctx, rule, rule.action.config, item) : noItem();
            case 'WEBHOOK':
                return await callWebhook(rule.action.config, event);
            default: {
                const unknown: never = rule.action;
                return { status: 'FAILED', code: 'UNKNOWN_ACTION', detail: String((unknown as { actionType: string }).actionType) };
            }
        }
    } catch (err) {
        logger.warn('automation action refused', { component: 'automation', ruleId: rule.id, actionType: rule.action.actionType, code: refusalCode(err) });
        const result = failure(err);
        // A 404 holds the rule only when what it names is gone, never when the
        // item itself went meanwhile (that is this event's end, not the rule's).
        if (result.status === 'FAILED' && result.hold && item) {
            const still = await readItemSnapshot(ctx, item.id).catch(() => null);
            if (!still) return { status: 'SKIPPED', code: 'ITEM_GONE' };
        }
        return result;
    }
}

function noItem(): ActionResult {
    return { status: 'SKIPPED', code: 'NO_ITEM' };
}

/** Run a versioned write on the version read; a conflict is retried once after a re-read (the map's "Actions"). */
async function withVersionRetry(ctx: RequestContext, item: ItemSnapshot, write: (item: ItemSnapshot) => Promise<ActionResult>): Promise<ActionResult> {
    try {
        return await write(item);
    } catch (err) {
        if (!isVersionConflict(err)) throw err;
        const fresh = await readItemSnapshot(ctx, item.id);
        if (!fresh) return { status: 'FAILED', code: 'ITEM_GONE' };
        try {
            return await write(fresh);
        } catch (again) {
            if (isVersionConflict(again)) return { status: 'FAILED', code: 'VERSION_CONFLICT' };
            throw again;
        }
    }
}

function resolveDate(target: { date?: string | null; offsetDays?: number }, event: ActionEvent): string | null {
    if (target.offsetDays !== undefined) return addDays(eventDay(event), target.offsetDays);
    return target.date ?? null;
}

async function setField(ctx: RequestContext, config: SetFieldActionConfig, event: ActionEvent, item: ItemSnapshot): Promise<ActionResult> {
    switch (config.field) {
        case 'state':
            await setWorkItemState(ctx, item.id, { stateId: config.stateId }, item.version);
            return { status: 'SUCCEEDED', outcome: { workItemId: item.id, field: 'state', stateId: config.stateId } };
        case 'priority':
            await updateWorkItem(ctx, item.id, { priority: config.priority }, item.version);
            return { status: 'SUCCEEDED', outcome: { workItemId: item.id, field: 'priority' } };
        case 'startDate':
            await updateWorkItem(ctx, item.id, { startDate: resolveDate(config.value, event) }, item.version);
            return { status: 'SUCCEEDED', outcome: { workItemId: item.id, field: 'startDate' } };
        case 'dueDate':
            await updateWorkItem(ctx, item.id, { dueDate: resolveDate(config.value, event) }, item.version);
            return { status: 'SUCCEEDED', outcome: { workItemId: item.id, field: 'dueDate' } };
        case 'labels': {
            if (config.add.length > 0) await addWorkItemLabels(ctx, item.id, config.add);
            for (const labelId of config.remove) {
                try {
                    await removeWorkItemLabel(ctx, item.id, labelId);
                } catch (err) {
                    // A label the item does not carry is already as the rule wants it.
                    if (!(err instanceof AppError && err.status === 404)) throw err;
                }
            }
            return { status: 'SUCCEEDED', outcome: { workItemId: item.id, field: 'labels', added: config.add, removed: config.remove } };
        }
        case 'cycle':
            await setWorkItemCycle(ctx, item.id, { cycleId: config.cycleId }, item.version);
            return { status: 'SUCCEEDED', outcome: { workItemId: item.id, field: 'cycle', cycleId: config.cycleId } };
        case 'milestone':
            await setWorkItemMilestone(ctx, item.id, { milestoneId: config.milestoneId }, item.version);
            return { status: 'SUCCEEDED', outcome: { workItemId: item.id, field: 'milestone', milestoneId: config.milestoneId } };
        case 'goal':
            await setWorkItemGoal(ctx, item.id, { goalId: config.goalId }, item.version);
            return { status: 'SUCCEEDED', outcome: { workItemId: item.id, field: 'goal', goalId: config.goalId } };
        case 'waitingOn':
            await setWorkItemWaitingOn(ctx, item.id, { userId: config.userId }, item.version);
            return { status: 'SUCCEEDED', outcome: { workItemId: item.id, field: 'waitingOn' } };
        case 'customField':
            await setWorkItemCustomFieldValue(ctx, item.id, config.fieldId, config.value, item.version);
            return { status: 'SUCCEEDED', outcome: { workItemId: item.id, field: 'customField', fieldId: config.fieldId } };
    }
}

async function assign(ctx: RequestContext, config: AssignActionConfig, item: ItemSnapshot): Promise<ActionResult> {
    const assigneeId = config.assignee.kind === 'member' ? config.assignee.userId : config.assignee.kind === 'creator' ? item.createdByUserId : null;
    if (assigneeId === item.assigneeId) return { status: 'SUCCEEDED', outcome: { workItemId: item.id, unchanged: true } };
    await assignWorkItem(ctx, item.id, { assigneeId }, item.version);
    return { status: 'SUCCEEDED', outcome: { workItemId: item.id, assigneeId } };
}

async function comment(ctx: RequestContext, config: AddCommentActionConfig, item: ItemSnapshot): Promise<ActionResult> {
    const body = sanitizePlainText(renderPlaceholders(config.body, item)).trim();
    if (!body) return { status: 'SKIPPED', code: 'NOTHING_TO_SAY' };
    const created = await addComment(ctx, item.id, { body });
    return { status: 'SUCCEEDED', outcome: { workItemId: item.id, commentId: created.id } };
}

/** What a recipient's permissions must hold to hear about an event's entity (decision 79). */
function readKeyFor(event: AutomationEventName) {
    if (event.startsWith('PAGE_')) return (p: { pages?: { view?: boolean } }) => p.pages?.view === true;
    if (event.startsWith('CHECKLIST_') || event === 'CHECK_RESULT_RECORDED') return (p: { checklists?: { view?: boolean } }) => p.checklists?.view === true;
    if (event.startsWith('INTAKE_')) return (p: { intake?: { view?: boolean } }) => p.intake?.view === true;
    if (event === 'CYCLE_COMPLETED' || event === 'CYCLE_STARTED') return (p: { cycles?: { view?: boolean } }) => p.cycles?.view === true;
    if (event === 'MILESTONE_DUE' || event === 'RULE_SCHEDULE_FIRED') return (p: { projects?: { view?: boolean } }) => p.projects?.view === true;
    return (p: { work_items?: { view?: boolean } }) => p.work_items?.view === true;
}

function linkOf(event: ActionEvent, item: ItemSnapshot | null): string | null {
    if (!event.tenantSlug) return null;
    if (item) return tenantWorkItemPath(event.tenantSlug, item.id);
    if (event.entityType === 'Page') return tenantPagePath(event.tenantSlug, event.entityId);
    return null;
}

async function notify(ctx: RequestContext, rule: ExecutableRule, config: NotifyActionConfig, event: ActionEvent, item: ItemSnapshot | null): Promise<ActionResult> {
    const words = sanitizePlainText(renderPlaceholders(config.words, item)).trim().slice(0, NOTICE_WORDS_MAX);
    if (!words) return { status: 'SKIPPED', code: 'NOTHING_TO_SAY' };
    const roles = new Set(config.roles);
    const fromItem: string[] = [];
    if (item) {
        if (roles.has('ASSIGNEE') && item.assigneeId) fromItem.push(item.assigneeId);
        if (roles.has('WAITING_ON') && item.waitingOnUserId) fromItem.push(item.waitingOnUserId);
        if (roles.has('CREATOR')) fromItem.push(item.createdByUserId);
        if (roles.has('WATCHERS')) fromItem.push(...item.watcherIds);
    }
    const projectId = typeof event.data.projectId === 'string' ? event.data.projectId : null;
    const linkUrl = linkOf(event, item);
    const type: NotificationType = 'AUTOMATION_NOTICE';
    const { notified, mailed } = await runInTenantContext(ctx, async (db) => {
        const may = readKeyFor(event.event);
        const resolved = await resolveListRecipients(db, ctx.tenantId, {
            listIds: config.recipientListIds,
            projectId,
            alsoUserIds: [...config.userIds, ...fromItem],
            may: (p) => may(p as never),
        });
        const people = resolved.userIds;
        const title = `Automation: ${rule.name}`.slice(0, 200);
        const bells = await createAutomationNotifications(
            db,
            ctx.tenantId,
            'AUTOMATION_NOTICE',
            people.map((userId) => ({
                userId,
                title,
                body: words,
                linkUrl,
                workItemId: item?.id ?? null,
                pageId: event.entityType === 'Page' ? event.entityId : null,
                dedupeKey: `${ctx.tenantId}:${type}:${event.executionId}:${userId}`,
            })),
        );
        // Email by each person's preference, immediate included (decision 624).
        const deliveries = await memberDeliveries(db, ctx.tenantId, type, people);
        const immediate = people.filter((id) => deliveries.get(id)?.email === 'IMMEDIATE');
        let mailed = 0;
        if (immediate.length > 0) {
            const contacts = await MembershipRepository.contactsOf(db, immediate);
            for (const c of contacts) {
                if (!c.email) continue;
                const queued = await enqueueEmail(db, {
                    tenantId: ctx.tenantId,
                    type: 'AUTOMATION_NOTICE',
                    toEmail: c.email,
                    entityId: event.executionId,
                    payload: { recipientName: c.name ?? 'there', ruleName: rule.name, words, ...(linkUrl ? { linkPath: linkUrl } : {}) },
                });
                if (queued) mailed++;
            }
        }
        return { notified: bells.created, mailed };
    });
    if (config.chatChannelIds.length === 0) return { status: 'SUCCEEDED', outcome: { notified, mailed } };
    // 5.4b (C13; rule 22): the channels, queued after the bells' commit, never inside it.
    const posts = await queueChatChannelPosts(ctx, {
        ruleId: rule.id,
        executionId: event.executionId,
        tenantSlug: event.tenantSlug,
        channelIds: config.chatChannelIds,
        workItemId: item?.id ?? null,
        entityType: event.entityType,
        entityId: event.entityId,
    });
    if (posts.queued > 0) return { status: 'SUCCEEDED', outcome: { notified, mailed, channels: posts.channels } };
    return { status: 'FAILED', ...channelFailure(posts.channels) };
}

/** No named channel took a post: why, by code, and a sentence naming how many (never a channel's name). */
function channelFailure(channels: ChannelPostsOutcome['channels']): { code: string; detail: string } {
    const n = channels.length;
    if (channels.every((c) => c.result === 'shared')) {
        return { code: 'CHAT_CHANNEL_SHARED', detail: `The ${n === 1 ? 'chat channel this rule posts to is' : `${n} chat channels this rule posts to are`} shared with another organisation.` };
    }
    if (channels.some((c) => c.result === 'not_queued')) return { code: 'CHAT_POST_NOT_QUEUED', detail: 'The posts to chat channels could not be queued.' };
    if (channels.every((c) => c.result === 'unavailable')) return { code: 'CHAT_UNAVAILABLE', detail: 'Slack is not available on this deployment.' };
    return { code: 'CHAT_CHANNEL_GONE', detail: `No chat channel this rule posts to takes posts: ${channels.map((c) => `${c.id} ${c.result}`).join(', ')}.` };
}

/** Thrown inside the create's transaction when this rule's open item for the source already exists (decision 626). */
class OpenItemExists extends Error {
    constructor(readonly workItemId: string) {
        super('open item exists');
    }
}

async function createItem(ctx: RequestContext, rule: ExecutableRule, config: CreateWorkItemActionConfig, event: ActionEvent, item: ItemSnapshot | null): Promise<ActionResult> {
    const sourceEntityId = item?.id ?? event.entityId;
    const title = config.title ? sanitizePlainText(renderPlaceholders(config.title, item)).trim().slice(0, 200) : undefined;
    if (config.title !== undefined && !title) return { status: 'SKIPPED', code: 'NOTHING_TO_SAY' };
    const parentId = config.asSubItem && item && item.projectId === config.projectId ? item.id : undefined;
    try {
        const created = await createWorkItem(
            ctx,
            {
                projectId: config.projectId,
                ...(config.templateId ? { templateId: config.templateId } : {}),
                ...(config.typeId ? { typeId: config.typeId } : {}),
                ...(title ? { title } : {}),
                ...(config.stateId ? { stateId: config.stateId } : {}),
                ...(config.priority ? { priority: config.priority } : {}),
                ...(config.assigneeId !== undefined ? { assigneeId: config.assigneeId } : {}),
                ...(config.labelIds ? { labelIds: config.labelIds } : {}),
                ...(config.dueInDays !== undefined ? { dueDate: addDays(eventDay(event), config.dueInDays) } : {}),
                ...(parentId ? { parentId } : {}),
            },
            {
                before: async (db) => {
                    await AutomationCreatedWorkItemRepository.lockPair(db, ctx.tenantId, rule.id, sourceEntityId);
                    const open = await AutomationCreatedWorkItemRepository.openItemFor(db, ctx.tenantId, rule.id, sourceEntityId);
                    if (open) throw new OpenItemExists(open);
                },
                after: async (db, made) => {
                    await AutomationCreatedWorkItemRepository.record(db, ctx.tenantId, rule.id, sourceEntityId, made.id);
                },
            },
        );
        return { status: 'SUCCEEDED', outcome: { workItemId: created.id, sourceEntityId } };
    } catch (err) {
        if (err instanceof OpenItemExists) return { status: 'SKIPPED', code: 'OPEN_ITEM_EXISTS', outcome: { workItemId: err.workItemId, sourceEntityId } };
        throw err;
    }
}

/** Decision 627: one step appended to the steps not yet opened, once per rule and round; a closed item is not this rule's failure. */
async function addReviewStep(ctx: RequestContext, rule: ExecutableRule, config: AddReviewStepActionConfig, item: ItemSnapshot): Promise<ActionResult> {
    try {
        const out = await appendWorkItemReviewStep(
            ctx,
            item.id,
            { name: config.name, mode: config.mode, dueInWorkingDays: config.dueInWorkingDays, memberIds: config.memberIds, recipientListIds: config.recipientListIds },
            {
                alreadyAdded: (db, roundId) => AutomationReviewStepAdditionRepository.exists(db, ctx.tenantId, rule.id, roundId),
                record: (db, roundId) => AutomationReviewStepAdditionRepository.record(db, ctx.tenantId, rule.id, roundId, item.id),
            },
        );
        if (!out.added) return { status: 'SKIPPED', code: 'STEP_ALREADY_ADDED', outcome: { workItemId: item.id, roundId: out.roundId } };
        return { status: 'SUCCEEDED', outcome: { workItemId: item.id, roundId: out.roundId, position: out.position } };
    } catch (err) {
        if (refusalCode(err) === 'ITEM_CLOSED') return { status: 'SKIPPED', code: 'ITEM_CLOSED' };
        throw err;
    }
}

/**
 * Decision 659: a delivery queued to the configured webhook on 5.2c's engine,
 * keyed by the execution (a repeated job queues nothing twice), carrying the
 * event's ids and enums and, for an event about an item, the item's names
 * read now (decision 654). A webhook deleted holds the rule (`SETTING_GONE`);
 * one Off, held or moved to another project fails the execution by name.
 */
async function callWebhook(config: WebhookActionConfig, event: ActionEvent): Promise<ActionResult> {
    const projectId = typeof event.data.projectId === 'string' ? event.data.projectId : null;
    const out = await queueDeliveryToWebhook(
        event.tenantId,
        config.webhookId,
        {
            cause: 'AUTOMATION',
            eventName: event.event,
            eventKey: event.executionId,
            entityType: event.entityType,
            entityId: event.entityId,
            executionId: event.executionId,
            actor: webhookActorOf('AUTOMATION', null, () => false),
            data: event.data,
            workItemId: event.itemId,
        },
        new Date(),
        { projectId },
    );
    if (out.queued) return { status: 'SUCCEEDED', outcome: { webhookId: config.webhookId, deliveryId: out.deliveryId } };
    if (out.reason === 'WEBHOOK_NOT_FOUND') return { status: 'FAILED', code: 'SETTING_GONE', detail: 'The webhook this rule calls was deleted.', hold: 'SETTING_GONE' };
    const detail =
        out.reason === 'WEBHOOK_OFF'
            ? 'The webhook this rule calls is off.'
            : out.reason === 'WEBHOOK_HELD'
              ? 'The webhook this rule calls is on hold.'
              : 'The webhook this rule calls belongs to another project.';
    return { status: 'FAILED', code: out.reason, detail };
}
