/**
 * The public API serializer (sub-phase 5.2a; ADR 0006's "public API
 * serializer"; the map's rule 5). The only place a model's name becomes a
 * public name: a workflow state is a **status** (`stateId` → `statusId`,
 * `stateCategory` → `statusCategory`), a creator or author is `createdById` /
 * `authorId`, a person waited on is `waitingOnId`; `tenantId` is never sent.
 * Each function takes the DTO the internal usecase already answers and picks
 * the public fields named in `schemas.ts`, so a column added to a model never
 * reaches v1 by accident.
 *
 * Date-only fields are already `YYYY-MM-DD` in the DTOs (never through a
 * zone); times are sent as ISO-8601 UTC.
 */
import type { ItemTextDocument } from '@/lib/pages/item-text';
import { itemTextPlainText } from '@/lib/pages/item-text';
import type { z } from 'zod';

import type { CreateWorkItemRequest, UpdateWorkItemRequest, WorkItemListQueryInput } from './schemas';

type DateLike = Date | string | null | undefined;

/** A time as ISO-8601 UTC, or null. */
export function isoTime(value: DateLike): string | null {
    if (value === null || value === undefined) return null;
    return (value instanceof Date ? value : new Date(value)).toISOString();
}

function requiredTime(value: Date | string): string {
    return isoTime(value)!;
}

// ─── Workspace configuration ────────────────────────────────────────

export function serializeProject(p: {
    id: string;
    name: string;
    keyPrefix: string;
    teamId: string;
    dueDate: string | null;
    archivedAt: DateLike;
    version: number;
    createdAt: Date | string;
    updatedAt: Date | string;
}) {
    return {
        id: p.id,
        name: p.name,
        keyPrefix: p.keyPrefix,
        teamId: p.teamId,
        dueDate: p.dueDate,
        archivedAt: isoTime(p.archivedAt),
        version: p.version,
        createdAt: requiredTime(p.createdAt),
        updatedAt: requiredTime(p.updatedAt),
    };
}

export function serializeMilestone(m: {
    id: string;
    projectId: string;
    name: string;
    dueDate: string | null;
    progress: { scope: number; done: number };
    late: boolean;
}) {
    return { id: m.id, projectId: m.projectId, name: m.name, dueDate: m.dueDate, progress: { scope: m.progress.scope, done: m.progress.done }, late: m.late };
}

export function serializeCustomField(f: {
    id: string;
    projectId: string;
    name: string;
    type: string;
    archived: boolean;
    options: ReadonlyArray<{ id: string; name: string; color: string | null; archived: boolean }>;
}) {
    return {
        id: f.id,
        projectId: f.projectId,
        name: f.name,
        type: f.type,
        archived: f.archived,
        options: f.options.map((o) => ({ id: o.id, name: o.name, color: o.color, archived: o.archived })),
    };
}

export function serializeTeam(t: { id: string; name: string; createdAt: Date | string; updatedAt: Date | string }) {
    return { id: t.id, name: t.name, createdAt: requiredTime(t.createdAt), updatedAt: requiredTime(t.updatedAt) };
}

/** A workflow state is a status (ADR 0006 rule 2). */
export function serializeStatus(s: { id: string; teamId: string; name: string; category: string; isDefault: boolean; archivedAt: DateLike }, position: number) {
    return { id: s.id, teamId: s.teamId, name: s.name, category: s.category, isDefault: s.isDefault, position, archivedAt: isoTime(s.archivedAt) };
}

export function serializeWorkItemType(t: { id: string; name: string; icon: string | null; color: string | null; archivedAt: DateLike }) {
    return { id: t.id, name: t.name, icon: t.icon, color: t.color, archivedAt: isoTime(t.archivedAt) };
}

export function serializeLabel(l: { id: string; teamId: string | null; name: string; color: string | null }) {
    return { id: l.id, teamId: l.teamId, name: l.name, color: l.color };
}

export function serializeCycle(c: {
    id: string;
    teamId: string;
    number: number;
    name: string | null;
    startsOn: string;
    endsOn: string;
    status: string;
    completedAt: string | null;
    counts: { scope: number; started: number; completed: number };
}) {
    return {
        id: c.id,
        teamId: c.teamId,
        number: c.number,
        name: c.name,
        startsOn: c.startsOn,
        endsOn: c.endsOn,
        status: c.status,
        completedAt: isoTime(c.completedAt),
        counts: { scope: c.counts.scope, started: c.counts.started, completed: c.counts.completed },
    };
}

export function serializeMember(m: { id: string; name: string | null; email: string; role: string }) {
    return { id: m.id, name: m.name, email: m.email, role: m.role };
}

// ─── Work items ─────────────────────────────────────────────────────

export interface WorkItemDtoLike {
    id: string;
    key: string;
    number: number;
    title: string;
    projectId: string;
    teamId: string;
    typeId: string;
    stateId: string;
    stateCategory: string;
    priority: string;
    assigneeId: string | null;
    waitingOnUserId: string | null;
    parentId: string | null;
    cycleId: string | null;
    milestoneId: string | null;
    labelIds: string[];
    customFields: Record<string, string | number | boolean | string[]>;
    startDate: string | null;
    dueDate: string | null;
    startedAt: DateLike;
    completedAt: DateLike;
    cancelledAt: DateLike;
    createdByUserId: string;
    version: number;
    createdAt: Date | string;
    updatedAt: Date | string;
}

export function serializeWorkItemSummary(w: WorkItemDtoLike) {
    return {
        id: w.id,
        key: w.key,
        number: w.number,
        title: w.title,
        projectId: w.projectId,
        teamId: w.teamId,
        typeId: w.typeId,
        statusId: w.stateId,
        statusCategory: w.stateCategory,
        priority: w.priority,
        assigneeId: w.assigneeId,
        waitingOnId: w.waitingOnUserId,
        parentId: w.parentId,
        cycleId: w.cycleId,
        milestoneId: w.milestoneId,
        labelIds: [...w.labelIds],
        customFields: { ...w.customFields },
        startDate: w.startDate,
        dueDate: w.dueDate,
        startedAt: isoTime(w.startedAt),
        completedAt: isoTime(w.completedAt),
        cancelledAt: isoTime(w.cancelledAt),
        createdById: w.createdByUserId,
        version: w.version,
        createdAt: requiredTime(w.createdAt),
        updatedAt: requiredTime(w.updatedAt),
    };
}

/** The detail: the description as the document and as its plain-text projection (ADR 0015 §8). */
export function serializeWorkItem(w: WorkItemDtoLike & { description: ItemTextDocument | null }) {
    return {
        ...serializeWorkItemSummary(w),
        description: w.description,
        descriptionText: w.description ? itemTextPlainText(w.description) : null,
    };
}

type RelationEnd = { id: string; hidden: boolean; key?: string; title?: string; stateCategory?: string };

export function serializeRelations(r: {
    outgoing: ReadonlyArray<{ id: string; type: string; createdAt: Date | string; item: RelationEnd }>;
    incoming: ReadonlyArray<{ id: string; type: string; createdAt: Date | string; item: RelationEnd }>;
}) {
    const one = (direction: 'outgoing' | 'incoming') => (rel: { id: string; type: string; createdAt: Date | string; item: RelationEnd }) => ({
        id: rel.id,
        type: rel.type,
        direction,
        createdAt: requiredTime(rel.createdAt),
        workItem: rel.item.hidden
            ? { id: rel.item.id, hidden: true }
            : { id: rel.item.id, hidden: false, key: rel.item.key, title: rel.item.title, statusCategory: rel.item.stateCategory },
    });
    return [...r.outgoing.map(one('outgoing')), ...r.incoming.map(one('incoming'))];
}

export function serializeLink(l: { id: string; type: string; location: string; title: string | null; createdByUserId: string; createdAt: Date | string }) {
    return { id: l.id, type: l.type, location: l.location, title: l.title, createdById: l.createdByUserId, createdAt: requiredTime(l.createdAt) };
}

export function serializeComment(c: {
    id: string;
    workItemId: string | null;
    authorUserId: string;
    body: ItemTextDocument | null;
    editedAt: DateLike;
    createdAt: Date | string;
}, workItemId: string) {
    return {
        id: c.id,
        workItemId: c.workItemId ?? workItemId,
        authorId: c.authorUserId,
        body: c.body,
        bodyText: c.body ? itemTextPlainText(c.body) : '',
        editedAt: isoTime(c.editedAt),
        createdAt: requiredTime(c.createdAt),
    };
}

/** A keyset page's info, unchanged (docs/pagination.md). */
export function serializePageInfo(p: { hasNextPage: boolean; nextCursor?: string | null }) {
    return p.hasNextPage && p.nextCursor ? { hasNextPage: true, nextCursor: p.nextCursor } : { hasNextPage: false };
}

// ─── Requests ───────────────────────────────────────────────────────

/** The public list query in the list's own names (`statusId` → `stateId`, `statusCategory` → `stateCategory`). */
export function toListQuery(q: WorkItemListQueryInput) {
    const { statusId, statusCategory, includeArchived, ...rest } = q;
    return {
        ...rest,
        ...(statusId !== undefined ? { stateId: statusId } : {}),
        ...(statusCategory !== undefined ? { stateCategory: statusCategory } : {}),
        includeArchived: includeArchived === 'true',
    };
}

// ─── Write requests (5.2b) ──────────────────────────────────────────

type CreateRequest = z.infer<typeof CreateWorkItemRequest>;
type UpdateRequest = z.infer<typeof UpdateWorkItemRequest>;

/** A create in the usecase's names (`statusId` → `stateId`, `waitingOnId` → `waitingOnUserId`). */
export function toCreateInput(r: CreateRequest) {
    const { statusId, waitingOnId, ...rest } = r;
    return {
        ...rest,
        ...(statusId !== undefined ? { stateId: statusId } : {}),
        ...(waitingOnId !== undefined ? { waitingOnUserId: waitingOnId } : {}),
    };
}

/** A change split into its fields and its status (`statusId` → `stateId`), which is a write of its own. */
export function toUpdateInput(r: UpdateRequest): { fields: Omit<UpdateRequest, 'statusId'>; stateId: string | undefined } {
    const { statusId, ...fields } = r;
    return { fields, stateId: statusId };
}

// ─── Webhook payloads (sub-phase 5.2c; decision 654; the map's rule 5) ───

/**
 * An event's own data in public names: a workflow state is a status, a
 * person's `…UserId` is the public `…Id` (a person waited on is `waitingOn`),
 * and the automation engine's cascade mark is never sent. Ids, enums, field
 * names and counts only (5.1a's payloads hold nothing else).
 */
const EVENT_DATA_NAMES: Readonly<Record<string, string>> = {
    stateId: 'statusId',
    fromStateId: 'fromStatusId',
    toStateId: 'toStatusId',
    stateCategory: 'statusCategory',
    fromCategory: 'fromStatusCategory',
    toCategory: 'toStatusCategory',
    fromUserId: 'fromWaitingOnId',
    toUserId: 'toWaitingOnId',
    authorUserId: 'authorId',
    editorUserId: 'editorId',
    signerUserId: 'signerId',
};

export function serializeEventData(data: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
        if (key === '__automationChain' || key === 'tenantId') continue;
        out[EVENT_DATA_NAMES[key] ?? key] = value;
    }
    return out;
}

/** Who caused the event, in public words: a member (by a key or the app), an automation, or the system. */
export type WebhookActor = { kind: 'member'; memberId: string } | { kind: 'api_key'; memberId: string } | { kind: 'automation' } | { kind: 'system' };

export function webhookActorOf(actorType: string | null, actorUserId: string | null, isSystemUser: (id: string) => boolean): WebhookActor {
    if (actorType === 'AUTOMATION') return { kind: 'automation' };
    if (!actorUserId || isSystemUser(actorUserId) || actorType === 'SYSTEM' || actorType === 'JOB') return { kind: 'system' };
    if (actorType === 'API_KEY') return { kind: 'api_key', memberId: actorUserId };
    return { kind: 'member', memberId: actorUserId };
}

/**
 * A work item's names in a delivery (decision 654): read when the delivery is
 * built, under the webhook's scope; all `null` for an item no longer there (a
 * purged one).
 */
export interface WebhookWorkItemNames {
    id: string;
    key: string | null;
    version: number | null;
    title: string | null;
    statusName: string | null;
    projectKey: string | null;
}

/**
 * One delivery's body: `{ type, id, occurredAt, workspace, actor, data }`,
 * with `data.workItem` for an event about a work item or one of its comments.
 * `id` is the `webhook-id` header, the same on every attempt and "Send again".
 */
export function serializeWebhookPayload(input: {
    deliveryKey: string;
    type: string;
    occurredAt: Date | string;
    workspaceSlug: string | null;
    actor: WebhookActor;
    data: Readonly<Record<string, unknown>>;
    workItem?: WebhookWorkItemNames | null;
}): Record<string, unknown> {
    return {
        type: input.type,
        id: input.deliveryKey,
        occurredAt: requiredTime(input.occurredAt),
        workspace: { slug: input.workspaceSlug },
        actor: input.actor,
        data: {
            ...serializeEventData(input.data),
            ...(input.workItem !== undefined ? { workItem: input.workItem } : {}),
        },
    };
}
