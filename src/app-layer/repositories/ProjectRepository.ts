/**
 * Projects and their key prefixes (sub-phase 2.1, ADR 0002 §4).
 *
 * Reads of projects carry the caller's project visibility
 * (`projectRowVisibilityWhere`), so a guest sees only granted projects and a
 * deleted project reads as absent. Written fresh for Islestone.
 */
import { Prisma } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import { SEARCH_ROW_CAP, containsPattern, prefixPattern } from '@/lib/search/query';
import { projectRowVisibilityWhere, projectVisibilityArgs, type ProjectVisibility } from '../policies/project-visibility';
import type { RequestContext } from '../types';
import { recordNotice } from '@/lib/live/collector';

export const PROJECT_LIST_TAKE = 200;

export const projectSelect = {
    id: true,
    teamId: true,
    name: true,
    keyPrefix: true,
    dueDate: true,
    initiativeId: true,
    /** New time entries billable unless unticked (3.4d, decision 271): a flag, not money, so every reader sees it. */
    timeBillableByDefault: true,
    version: true,
    archivedAt: true,
    deletedAt: true,
    createdAt: true,
    updatedAt: true,
} satisfies Prisma.ProjectSelect;

/** One search row (`ProjectRepository.findSearchRows`, after `searchNameIds`). */
export interface ProjectSearchRow {
    id: string;
    name: string;
    keyPrefix: string;
}

/** The roadmap's project scope (3.2c, `roadmapProjects`). */
export interface RoadmapProjectScope {
    initiativeIds: readonly string[];
    /** Also the projects naming no live initiative (the "No initiative" row). */
    unlinked: boolean;
    /** Every live initiative of the workspace: a project naming another (a deleted one) is unlinked. */
    liveInitiativeIds: readonly string[];
    teamId?: string;
}

function roadmapProjectWhere(ctx: RequestContext, v: ProjectVisibility, scope: RoadmapProjectScope): Prisma.ProjectWhereInput | null {
    const or: Prisma.ProjectWhereInput[] = [];
    if (scope.initiativeIds.length > 0) or.push({ initiativeId: { in: [...scope.initiativeIds] } });
    if (scope.unlinked) {
        or.push({ initiativeId: null });
        or.push({ initiativeId: scope.liveInitiativeIds.length > 0 ? { notIn: [...scope.liveInitiativeIds] } : { not: null } });
    }
    if (or.length === 0) return null;
    return {
        tenantId: ctx.tenantId,
        ...(scope.teamId ? { teamId: scope.teamId } : {}),
        AND: [projectRowVisibilityWhere(v, { includeArchived: true }), { OR: or }],
    };
}

/**
 * A project that is not a tombstone always has a team (CHECK
 * `Project_team_unless_tombstone`, issue #120, owner decision 305): only a
 * tombstone's team is cleared. Every read here that leaves tombstones out
 * returns its rows through this, so callers keep a `string` team.
 */
export function withTeam<T extends { teamId: string | null }>(row: T): T & { teamId: string } {
    if (row.teamId === null) throw new Error('A project that is not a tombstone has no team (Project_team_unless_tombstone)');
    return row as T & { teamId: string };
}

export class ProjectRepository {
    /**
     * Live, visible, unarchived projects whose name holds the query
     * (substring, `Project_search_name_trgm`) or all of its words (full text
     * through `islestone_bg_en`, `Project_search_name_fts`), or whose key
     * prefix is the query, as ids in candidate order (prefix, exact name,
     * name prefix, rank, similarity, id); bounded by `limit` (at most
     * `SEARCH_ROW_CAP`, which the function also caps). The read is the
     * SECURITY DEFINER function `search_project_names` (owner decision 245,
     * docs/search.md): it reads the workspace from `app.tenant_id` and
     * filters it, `deletedAt`, `archivedAt` and visibility itself. The query
     * and the patterns are bind parameters.
     */
    static async searchNameIds(
        db: PrismaTx,
        _ctx: RequestContext,
        v: ProjectVisibility,
        query: string,
        opts: { limit: number },
    ): Promise<Array<{ id: string; ordinal: number }>> {
        const limit = Math.min(Math.max(1, Math.floor(opts.limit)), SEARCH_ROW_CAP);
        const rows = await db.$queryRaw<Array<{ id: string; ordinal: number }>>(Prisma.sql`
            SELECT t."id", t."ordinal"
              FROM search_project_names(${query}::text, ${containsPattern(query)}::text, ${prefixPattern(query)}::text,
                                        ${projectVisibilityArgs(v)}, ${limit}::integer) t
             ORDER BY t."ordinal"`);
        return rows.map((r) => ({ id: r.id, ordinal: Number(r.ordinal) }));
    }

    /**
     * The search rows of projects found by `searchNameIds`: live, visible,
     * unarchived, by id, under row-level security; at most `SEARCH_ROW_CAP`.
     */
    static async findSearchRows(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, ids: readonly string[]): Promise<ProjectSearchRow[]> {
        if (ids.length === 0) return [];
        return db.project.findMany({
            where: { tenantId: ctx.tenantId, id: { in: [...ids] }, AND: [projectRowVisibilityWhere(v)] },
            take: SEARCH_ROW_CAP,
            select: { id: true, name: true, keyPrefix: true },
        });
    }

    static async list(
        db: PrismaTx,
        ctx: RequestContext,
        v: ProjectVisibility,
        opts: { teamId?: string; includeArchived?: boolean } = {},
    ) {
        const rows = await db.project.findMany({
            where: {
                tenantId: ctx.tenantId,
                ...(opts.teamId ? { teamId: opts.teamId } : {}),
                AND: [projectRowVisibilityWhere(v, { includeArchived: opts.includeArchived })],
            },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            take: PROJECT_LIST_TAKE,
            select: projectSelect,
        });
        return rows.map(withTeam);
    }

    /** A visible project (archived ones included: they stay readable). */
    static async getVisible(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, id: string) {
        const row = await db.project.findFirst({
            where: { id, tenantId: ctx.tenantId, AND: [projectRowVisibilityWhere(v, { includeArchived: true })] },
            select: projectSelect,
        });
        return row ? withTeam(row) : null;
    }

    /** The visible projects among `ids` (archived ones included: the calendar's markers, 3.3a). */
    static async visibleByIds(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, ids: readonly string[]) {
        if (ids.length === 0) return [];
        const rows = await db.project.findMany({
            where: { id: { in: [...ids] }, tenantId: ctx.tenantId, AND: [projectRowVisibilityWhere(v, { includeArchived: true })] },
            orderBy: { id: 'asc' },
            take: ids.length,
            select: projectSelect,
        });
        return rows.map(withTeam);
    }

    /** Any project row of the workspace, deleted included (restore, purge). */
    static async getAny(db: PrismaTx, ctx: RequestContext, id: string) {
        // Never a tombstone (issue #117): only time totals read one.
        const row = await db.project.findFirst({ where: { id, tenantId: ctx.tenantId, purgedAt: null }, select: projectSelect });
        return row ? withTeam(row) : null;
    }

    /**
     * The projects time totals and the export name (3.4d): any row of the
     * workspace among `ids`, deleted ones and tombstones included (time is kept
     * with the project it was recorded in, decisions 261 and 281). A
     * tombstone's team is NULL (issue #120).
     */
    static async labelsForTime(db: PrismaTx, ctx: RequestContext, ids: readonly string[]) {
        if (ids.length === 0) return [];
        return db.project.findMany({
            where: { tenantId: ctx.tenantId, id: { in: [...ids] } },
            take: ids.length,
            select: { id: true, name: true, keyPrefix: true, teamId: true, deletedAt: true, purgedAt: true },
        });
    }

    /** Lock the project row for the rest of the transaction. */
    static async lock(db: PrismaTx, ctx: RequestContext, id: string): Promise<boolean> {
        const rows = await db.$queryRaw<{ id: string }[]>`
            SELECT "id" FROM "Project" WHERE "id" = ${id} AND "tenantId" = ${ctx.tenantId} FOR UPDATE`;
        return rows.length === 1;
    }

    /** Whether a prefix has ever been used in the workspace (prefixes are never reused). */
    static async prefixTaken(db: PrismaTx, ctx: RequestContext, prefix: string): Promise<boolean> {
        const row = await db.projectKeyPrefix.findUnique({
            where: { tenantId_prefix: { tenantId: ctx.tenantId, prefix } },
            select: { prefix: true },
        });
        return row !== null;
    }

    /** The project a prefix (current or retired) belongs to. */
    static async projectIdForPrefix(db: PrismaTx, ctx: RequestContext, prefix: string) {
        return db.projectKeyPrefix.findUnique({
            where: { tenantId_prefix: { tenantId: ctx.tenantId, prefix } },
            select: { projectId: true, retiredAt: true },
        });
    }

    static async create(db: PrismaTx, ctx: RequestContext, data: { teamId: string; name: string; keyPrefix: string; dueDate?: Date | null; initiativeId?: string | null }) {
        const project = await db.project.create({
            data: { tenantId: ctx.tenantId, teamId: data.teamId, name: data.name, keyPrefix: data.keyPrefix, dueDate: data.dueDate ?? null, initiativeId: data.initiativeId ?? null },
            select: projectSelect,
        });
        await db.projectKeyPrefix.create({
            data: { tenantId: ctx.tenantId, prefix: data.keyPrefix, projectId: project.id },
        });
        await db.projectKeySequence.create({ data: { tenantId: ctx.tenantId, projectId: project.id, lastValue: 0 } });
        recordNotice(db, ctx.tenantId, { kind: 'project', op: 'upsert', id: project.id, version: project.version });
        return project;
    }

    /** Rename and/or re-prefix. A prefix change retires the old prefix row. */
    static async update(
        db: PrismaTx,
        ctx: RequestContext,
        id: string,
        data: { name?: string; keyPrefix?: string; previousPrefix?: string; dueDate?: Date | null },
    ) {
        const result = await db.project.updateMany({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            data: {
                ...(data.name !== undefined ? { name: data.name } : {}),
                ...(data.keyPrefix !== undefined ? { keyPrefix: data.keyPrefix } : {}),
                ...(data.dueDate !== undefined ? { dueDate: data.dueDate } : {}),
                version: { increment: 1 },
            },
        });
        if (result.count === 1 && data.keyPrefix !== undefined && data.previousPrefix !== undefined) {
            await db.projectKeyPrefix.updateMany({
                where: { tenantId: ctx.tenantId, prefix: data.previousPrefix, projectId: id },
                data: { retiredAt: new Date() },
            });
            await db.projectKeyPrefix.create({ data: { tenantId: ctx.tenantId, prefix: data.keyPrefix, projectId: id } });
        }
        if (result.count > 0) recordNotice(db, ctx.tenantId, { kind: 'project', op: 'upsert', id });
        return result;
    }

    /**
     * Whether new time entries on the project are billable by default (3.4d,
     * decision 271): a versioned write; 0 rows when the version moved or the
     * project is deleted.
     */
    static async setTimeBillableByDefault(db: PrismaTx, ctx: RequestContext, id: string, expectedVersion: number | undefined, value: boolean): Promise<number> {
        const result = await db.project.updateMany({
            where: { id, tenantId: ctx.tenantId, deletedAt: null, ...(expectedVersion !== undefined ? { version: expectedVersion } : {}) },
            data: { timeBillableByDefault: value, version: { increment: 1 } },
        });
        if (result.count > 0) recordNotice(db, ctx.tenantId, { kind: 'project', op: 'upsert', id });
        return result.count;
    }

    /**
     * The due date a project template gives the project it makes (3.1,
     * decision 188), in `createProject`'s own transaction: part of the
     * create, so the version does not move.
     */
    static async setDueDateAtCreate(db: PrismaTx, ctx: RequestContext, id: string, dueDate: Date) {
        const result = await db.project.updateMany({ where: { id, tenantId: ctx.tenantId, deletedAt: null }, data: { dueDate } });
        if (result.count > 0) recordNotice(db, ctx.tenantId, { kind: 'project', op: 'upsert', id });
        return result;
    }

    /**
     * Name the project's initiative, or clear it (3.2a): a versioned write of
     * a live project; `expectedVersion` (from `If-Match`) must match when
     * given. Returns the rows changed.
     */
    static async setInitiative(db: PrismaTx, ctx: RequestContext, id: string, expectedVersion: number | undefined, initiativeId: string | null): Promise<number> {
        const r = await db.project.updateMany({
            where: { id, tenantId: ctx.tenantId, deletedAt: null, ...(expectedVersion !== undefined ? { version: expectedVersion } : {}) },
            data: { initiativeId, version: { increment: 1 } },
        });
        if (r.count > 0) recordNotice(db, ctx.tenantId, { kind: 'project', op: 'upsert', id });
        return r.count;
    }

    /** The live, visible projects of the given initiatives (the list's `initiativeId` and `goalId` filters, 3.2a). */
    static async idsOfInitiatives(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, initiativeIds: readonly string[], take: number): Promise<string[]> {
        if (initiativeIds.length === 0) return [];
        const rows = await db.project.findMany({
            where: { tenantId: ctx.tenantId, initiativeId: { in: [...initiativeIds] }, AND: [projectRowVisibilityWhere(v, { includeArchived: true })] },
            orderBy: { id: 'asc' },
            take,
            select: { id: true },
        });
        return rows.map((r) => r.id);
    }

    /** The live, visible projects (archived ones included) of the given initiatives, each with its initiative (3.2b progress), at most `take`. */
    static async linksOfInitiatives(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, initiativeIds: readonly string[], take: number): Promise<Array<{ id: string; initiativeId: string }>> {
        if (initiativeIds.length === 0) return [];
        const rows = await db.project.findMany({
            where: { tenantId: ctx.tenantId, initiativeId: { in: [...initiativeIds] }, AND: [projectRowVisibilityWhere(v, { includeArchived: true })] },
            orderBy: { id: 'asc' },
            take,
            select: { id: true, initiativeId: true },
        });
        return rows.flatMap((r) => (r.initiativeId ? [{ id: r.id, initiativeId: r.initiativeId }] : []));
    }

    /**
     * The roadmap's projects (3.2c): the live, visible projects (archived ones
     * included) of the given initiatives, and, with `unlinked`, those naming
     * no live initiative (none, or one of `liveInitiativeIds` is not theirs:
     * a deleted initiative shows as none). Narrowed to one team when asked.
     * By name, then id; at most `take`.
     */
    static async roadmapProjects(
        db: PrismaTx,
        ctx: RequestContext,
        v: ProjectVisibility,
        scope: RoadmapProjectScope,
        take: number,
    ) {
        const where = roadmapProjectWhere(ctx, v, scope);
        if (!where) return [];
        const rows = await db.project.findMany({
            where,
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            take,
            select: { id: true, name: true, keyPrefix: true, teamId: true, initiativeId: true, dueDate: true, archivedAt: true },
        });
        return rows.map(withTeam);
    }

    /** How many projects `roadmapProjects` would read with no limit: the count a refusal names. */
    static async countRoadmapProjects(
        db: PrismaTx,
        ctx: RequestContext,
        v: ProjectVisibility,
        scope: RoadmapProjectScope,
    ): Promise<number> {
        const where = roadmapProjectWhere(ctx, v, scope);
        return where ? db.project.count({ where }) : 0;
    }

    /** An initiative's live, visible projects (archived ones included), by name. */
    static async listOfInitiative(db: PrismaTx, ctx: RequestContext, v: ProjectVisibility, initiativeId: string) {
        const rows = await db.project.findMany({
            where: { tenantId: ctx.tenantId, initiativeId, AND: [projectRowVisibilityWhere(v, { includeArchived: true })] },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            take: PROJECT_LIST_TAKE,
            select: projectSelect,
        });
        return rows.map(withTeam);
    }

    /** How many projects (deleted ones included) name the given initiatives: what a purge unlinks. */
    static async countNamingInitiatives(db: PrismaTx, ctx: RequestContext, initiativeIds: readonly string[]): Promise<number> {
        if (initiativeIds.length === 0) return 0;
        return db.project.count({ where: { tenantId: ctx.tenantId, initiativeId: { in: [...initiativeIds] } } });
    }

    static async setArchived(db: PrismaTx, ctx: RequestContext, id: string, archivedAt: Date | null) {
        const result = await db.project.updateMany({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            data: { archivedAt, version: { increment: 1 } },
        });
        if (result.count > 0) recordNotice(db, ctx.tenantId, { kind: 'project', op: 'upsert', id });
        return result;
    }

    static async softDelete(db: PrismaTx, ctx: RequestContext, id: string) {
        const result = await db.project.updateMany({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            data: { deletedAt: new Date(), deletedByUserId: ctx.userId, version: { increment: 1 } },
        });
        if (result.count > 0) recordNotice(db, ctx.tenantId, { kind: 'project', op: 'delete', id });
        return result;
    }

    static async restore(db: PrismaTx, ctx: RequestContext, id: string) {
        const result = await db.project.updateMany({
            where: { id, tenantId: ctx.tenantId, deletedAt: { not: null }, purgedAt: null },
            data: { deletedAt: null, deletedByUserId: null, version: { increment: 1 } },
        });
        if (result.count > 0) recordNotice(db, ctx.tenantId, { kind: 'project', op: 'upsert', id });
        return result;
    }

    /**
     * Claim the next number of a project's key sequence, atomically: the
     * upsert compiles to `INSERT … ON CONFLICT DO UPDATE`, and the row lock it
     * takes is held until the item's transaction ends, so a failed create
     * uses no number. inflect-compliance's per-tenant `TaskKeySequence`
     * pattern (`TaskRepository.ts` lines 626–638), scoped to a project.
     */
    static async claimNumber(db: PrismaTx, ctx: RequestContext, projectId: string): Promise<number> {
        const seq = await db.projectKeySequence.upsert({
            where: { projectId },
            create: { tenantId: ctx.tenantId, projectId, lastValue: 1 },
            update: { lastValue: { increment: 1 } },
            select: { lastValue: true },
        });
        return seq.lastValue;
    }

    /**
     * An import's kept number (5.5a, owner decision 725): `n` itself when the
     * sequence is below it, which raises the sequence to it; else the next
     * number, as `claimNumber`. A number is never written twice: the sequence
     * only rises, and the row lock is held to the transaction's end.
     */
    static async claimKeptNumber(db: PrismaTx, ctx: RequestContext, projectId: string, n: number): Promise<number> {
        const rows = await db.$queryRaw<Array<{ lastValue: number }>>`
            INSERT INTO "ProjectKeySequence" ("projectId", "tenantId", "lastValue", "updatedAt")
            VALUES (${projectId}, ${ctx.tenantId}, ${n}, now())
            ON CONFLICT ("projectId") DO UPDATE
               SET "lastValue" = CASE WHEN "ProjectKeySequence"."lastValue" < ${n} THEN ${n} ELSE "ProjectKeySequence"."lastValue" + 1 END,
                   "updatedAt" = now()
            RETURNING "lastValue"`;
        return rows[0]!.lastValue;
    }

    /** The project's sequence (the last number claimed); 0 when none was. */
    static async lastNumber(db: PrismaTx, ctx: RequestContext, projectId: string): Promise<number> {
        const row = await db.projectKeySequence.findFirst({ where: { projectId, tenantId: ctx.tenantId }, select: { lastValue: true } });
        return row?.lastValue ?? 0;
    }

    /**
     * Claim `n` consecutive numbers (Kaneo's batch claim, `claim-task-numbers.ts`
     * at fb890b4974e6dd6c232f1de6a6b70a591dfca0a3; pattern only): returns the
     * first of the `n`.
     */
    static async claimNumbers(db: PrismaTx, ctx: RequestContext, projectId: string, n: number): Promise<number> {
        const seq = await db.projectKeySequence.upsert({
            where: { projectId },
            create: { tenantId: ctx.tenantId, projectId, lastValue: n },
            update: { lastValue: { increment: n } },
            select: { lastValue: true },
        });
        return seq.lastValue - n + 1;
    }

    /** Lock two projects' sequences in id order (moves): Kaneo `move-task.ts`'s lesson. */
    static async lockSequences(db: PrismaTx, ctx: RequestContext, projectIds: readonly string[]): Promise<void> {
        for (const id of [...new Set(projectIds)].sort()) {
            // guardrail-allow: n+1 — at most two rows, locked one by one in a fixed order.
            await db.$queryRaw`
                SELECT "projectId" FROM "ProjectKeySequence"
                 WHERE "projectId" = ${id} AND "tenantId" = ${ctx.tenantId} FOR UPDATE`;
        }
    }
}
