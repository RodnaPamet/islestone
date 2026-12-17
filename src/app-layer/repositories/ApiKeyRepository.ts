/**
 * API keys (sub-phase 5.2a; docs/porting/maps/5.2.md, "API keys" and "The
 * model"; ADR 0020). The only module with queries against `TenantApiKey` and
 * `TenantApiKeyProject`.
 *
 * Every read and write filters by `tenantId`, but one: `findForVerification`,
 * which reads a key by its unique hash before any workspace is known (a key
 * names its workspace only once read). Its one caller runs it under
 * `runWithoutRls({ reason: 'api-key-verify' })` (`src/lib/auth/api-key-auth.ts`),
 * and it is ONE statement: the key, its workspace, its person's membership and
 * custom role, and its projects (the map's "Performance").
 *
 * A key is revoked, never deleted (`app_user` holds no DELETE). `lastUsedAt`
 * is written at most once a minute by a raw conditional update (the map's rule
 * 12), so a request neither bumps `updatedAt` nor writes an audit row.
 *
 * Written fresh for Islestone.
 */
import type { ApiKeyRevokedReason, Prisma, Role } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';

/** A manager's list reads at most this many keys (the workspace holds at most 500 live ones). */
export const API_KEY_LIST_CAP = 1000;

export const apiKeySelect = {
    id: true,
    userId: true,
    name: true,
    keyPrefix: true,
    scopes: true,
    limitedToProjects: true,
    expiresAt: true,
    revokedAt: true,
    revokedReason: true,
    lastUsedAt: true,
    replacesKeyId: true,
    createdAt: true,
    projects: { select: { projectId: true }, orderBy: { projectId: 'asc' } },
} satisfies Prisma.TenantApiKeySelect;

export type ApiKeyRow = Prisma.TenantApiKeyGetPayload<{ select: typeof apiKeySelect }>;

/** What a key's verification reads, in one statement. */
export interface ApiKeyVerificationRow {
    id: string;
    tenantId: string;
    tenantSlug: string;
    tenantDeletedAt: Date | null;
    userId: string;
    scopes: string[];
    limitedToProjects: boolean;
    expiresAt: Date | null;
    revokedAt: Date | null;
    lastUsedAt: Date | null;
    membershipRole: Role | null;
    membershipStatus: 'ACTIVE' | 'DEACTIVATED' | 'REMOVED' | 'INVITED' | null;
    customRoleBase: Role | null;
    customRoleGrants: unknown;
    projectIds: string[];
}

export interface ApiKeyInsert {
    userId: string;
    name: string;
    keyPrefix: string;
    keyHash: string;
    scopes: readonly string[];
    projectIds: readonly string[] | null;
    expiresAt: Date | null;
    replacesKeyId?: string | null;
}

/** Keys whose reminder is due: their expiry in the window, live, in a live workspace. */
export interface ExpiringApiKeyRow {
    id: string;
    tenantId: string;
    tenantSlug: string;
    userId: string;
    name: string;
    keyPrefix: string;
    expiresAt: Date;
}

export class ApiKeyRepository {
    /**
     * The key by its unique hash, joined with its workspace, its person's
     * membership (and custom role) and its projects: ONE statement. No
     * `tenantId` predicate, by design: the caller does not know the workspace
     * yet. Read only under `runWithoutRls({ reason: 'api-key-verify' })`.
     */
    static async findForVerification(db: PrismaTx, keyHash: string): Promise<ApiKeyVerificationRow | null> {
        const rows = await db.$queryRaw<ApiKeyVerificationRow[]>`
            SELECT k."id", k."tenantId", t."slug" AS "tenantSlug", t."deletedAt" AS "tenantDeletedAt",
                   k."userId", k."scopes", k."limitedToProjects", k."expiresAt", k."revokedAt", k."lastUsedAt",
                   m."role" AS "membershipRole", m."status"::text AS "membershipStatus",
                   cr."baseRole" AS "customRoleBase", cr."grantsJson" AS "customRoleGrants",
                   COALESCE(ARRAY(SELECT p."projectId" FROM "TenantApiKeyProject" p
                                   WHERE p."apiKeyId" = k."id" AND p."tenantId" = k."tenantId"
                                   ORDER BY p."projectId"), ARRAY[]::text[]) AS "projectIds"
              FROM "TenantApiKey" k
              JOIN "Tenant" t ON t."id" = k."tenantId"
              LEFT JOIN "TenantMembership" m ON m."tenantId" = k."tenantId" AND m."userId" = k."userId"
              LEFT JOIN "TenantCustomRole" cr ON cr."id" = m."customRoleId"
             WHERE k."keyHash" = ${keyHash}
             LIMIT 1`;
        return rows[0] ?? null;
    }

    /**
     * Stamp the key's last use, at most once a minute (rule 12): a raw
     * conditional update, so a request neither bumps `updatedAt` nor writes an
     * audit row. Returns whether it wrote.
     */
    static async stampUsed(db: PrismaTx, tenantId: string, id: string, now: Date): Promise<boolean> {
        const n = await db.$executeRaw`
            UPDATE "TenantApiKey" SET "lastUsedAt" = ${now}
             WHERE "tenantId" = ${tenantId} AND "id" = ${id}
               AND ("lastUsedAt" IS NULL OR "lastUsedAt" < ${new Date(now.getTime() - 60_000)})`;
        return n > 0;
    }

    /** One person's keys, newest first (at most 25 live ones, and their revoked history). */
    static async listForPerson(db: PrismaTx, ctx: RequestContext, userId: string): Promise<ApiKeyRow[]> {
        return db.tenantApiKey.findMany({
            where: { tenantId: ctx.tenantId, userId },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: API_KEY_LIST_CAP,
            select: apiKeySelect,
        });
    }

    /** Every key of the workspace, newest first (a holder of `api_keys.manage`). */
    static async listAll(db: PrismaTx, ctx: RequestContext): Promise<ApiKeyRow[]> {
        return db.tenantApiKey.findMany({
            where: { tenantId: ctx.tenantId },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: API_KEY_LIST_CAP,
            select: apiKeySelect,
        });
    }

    static async getById(db: PrismaTx, ctx: RequestContext, id: string): Promise<ApiKeyRow | null> {
        return db.tenantApiKey.findFirst({ where: { tenantId: ctx.tenantId, id }, select: apiKeySelect });
    }

    /** Lock one key row `FOR UPDATE` before a revoke or a replace; null when it is not the workspace's. */
    static async lockForWrite(db: PrismaTx, ctx: RequestContext, id: string): Promise<boolean> {
        const rows = await db.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "TenantApiKey" WHERE "tenantId" = ${ctx.tenantId} AND "id" = ${id} FOR UPDATE`;
        return rows.length === 1;
    }

    /** A per-person advisory lock, taken first by every create and replace, so the 25 a person's bound holds. */
    static async lockCreatesOf(db: PrismaTx, ctx: RequestContext, userId: string): Promise<void> {
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`api-key-create:${ctx.tenantId}:${userId}`}))`;
    }

    /** A per-workspace advisory lock, after the person's, so the 500 a workspace's bound holds. */
    static async lockWorkspaceCreates(db: PrismaTx, ctx: RequestContext): Promise<void> {
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`api-key-create:${ctx.tenantId}`}))`;
    }

    /** Live keys (not revoked, not expired at `now`) of one person, or of the workspace with no person. */
    static async countLive(db: PrismaTx, ctx: RequestContext, now: Date, userId?: string): Promise<number> {
        return db.tenantApiKey.count({
            where: {
                tenantId: ctx.tenantId,
                ...(userId ? { userId } : {}),
                revokedAt: null,
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
        });
    }

    static async create(db: PrismaTx, ctx: RequestContext, data: ApiKeyInsert): Promise<ApiKeyRow> {
        const row = await db.tenantApiKey.create({
            data: {
                tenantId: ctx.tenantId,
                userId: data.userId,
                createdByUserId: ctx.userId,
                name: data.name,
                keyPrefix: data.keyPrefix,
                keyHash: data.keyHash,
                scopes: [...data.scopes],
                limitedToProjects: data.projectIds !== null,
                expiresAt: data.expiresAt,
                replacesKeyId: data.replacesKeyId ?? null,
            },
            select: { id: true },
        });
        if (data.projectIds && data.projectIds.length > 0) {
            await db.tenantApiKeyProject.createMany({
                data: data.projectIds.map((projectId) => ({ tenantId: ctx.tenantId, apiKeyId: row.id, projectId })),
            });
        }
        return (await ApiKeyRepository.getById(db, ctx, row.id))!;
    }

    /** Revoke one live key; false when it was already revoked. */
    static async revoke(db: PrismaTx, ctx: RequestContext, id: string, reason: ApiKeyRevokedReason, now: Date): Promise<boolean> {
        const r = await db.tenantApiKey.updateMany({
            where: { tenantId: ctx.tenantId, id, revokedAt: null },
            data: { revokedAt: now, revokedByUserId: ctx.userId, revokedReason: reason },
        });
        return r.count === 1;
    }

    /** "Replace key": the replaced key expires at `until` (24 hours on), sooner when it already did. */
    static async endOverlapAt(db: PrismaTx, ctx: RequestContext, id: string, until: Date): Promise<void> {
        await db.tenantApiKey.updateMany({
            where: { tenantId: ctx.tenantId, id, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: until } }] },
            data: { expiresAt: until },
        });
    }

    /**
     * Revoke every live key of a member being removed (decision 645), in the
     * removal's transaction, after the membership's lock. Returns their ids.
     */
    static async revokeAllOfMember(db: PrismaTx, ctx: RequestContext, userId: string, now: Date): Promise<string[]> {
        const live = await db.tenantApiKey.findMany({
            where: { tenantId: ctx.tenantId, userId, revokedAt: null },
            select: { id: true },
            orderBy: { id: 'asc' },
            take: API_KEY_LIST_CAP,
        });
        if (live.length === 0) return [];
        await db.tenantApiKey.updateMany({
            where: { tenantId: ctx.tenantId, id: { in: live.map((k) => k.id) }, revokedAt: null },
            data: { revokedAt: now, revokedByUserId: ctx.userId, revokedReason: 'MEMBER_REMOVED' },
        });
        return live.map((k) => k.id);
    }

    /**
     * Keys whose expiry falls in `(from, to]`, live, in a live workspace: the
     * reminder's read, on the partial index `TenantApiKey_expiring`. Across
     * workspaces by design; its one caller runs it under
     * `runWithoutRls({ reason: 'cross-tenant-sweep' })`.
     */
    static async expiringBetween(db: PrismaTx, from: Date, to: Date, take: number): Promise<ExpiringApiKeyRow[]> {
        return db.$queryRaw<ExpiringApiKeyRow[]>`
            SELECT k."id", k."tenantId", t."slug" AS "tenantSlug", k."userId", k."name", k."keyPrefix", k."expiresAt"
              FROM "TenantApiKey" k
              JOIN "Tenant" t ON t."id" = k."tenantId"
             WHERE k."expiresAt" IS NOT NULL AND k."revokedAt" IS NULL
               AND k."expiresAt" > ${from} AND k."expiresAt" <= ${to}
               AND t."deletedAt" IS NULL
             ORDER BY k."tenantId", k."id"
             LIMIT ${take}`;
    }
}
