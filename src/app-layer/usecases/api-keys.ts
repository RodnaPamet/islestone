/**
 * API keys (sub-phase 5.2a; docs/porting/maps/5.2.md, "API keys"; ADR 0020;
 * owner decisions 645 to 651).
 *
 *   - **A person's key** (decision 645). A member makes a key for themselves;
 *     every request it makes runs as that member, narrowed by its scopes and
 *     projects (`src/lib/auth/api-key-auth.ts`). Making, replacing and
 *     revoking is `api_keys.create` for one's own keys; seeing and revoking
 *     another's is `api_keys.manage`, asked here past the route's key and
 *     audited `AUTHZ_DENIED` when refused. Every act is a person's: an API key
 *     never makes, replaces or revokes a key (`actsAsPerson`).
 *   - **Scopes** (decision 647) are a closed list; a save naming one the
 *     person lacks a permission key of is a 400 naming it.
 *   - **Projects** (decision 648): at most 50, each visible to the person
 *     when named; the key then carries `limitedToProjects`, so one whose
 *     projects are all gone sees nothing.
 *   - **Expiry** (decision 649): none, or a date at most 365 days ahead.
 *     "Replace key" issues a new secret with the same name, scopes and
 *     projects and an expiry chosen again; the old key expires 24 hours later
 *     (sooner when it already did). A key whose own predecessor is still in
 *     its 24 hours revokes that predecessor at once (`REPLACED`), so a key never
 *     has more than two live secrets.
 *   - **Caps**: 25 live keys a person, 500 a workspace (409 `API_KEY_LIMIT`),
 *     held under a per-person then a per-workspace advisory lock.
 *   - **The secret** is answered once, by the create or the replace, and is
 *     never stored (its SHA-256 is), logged or audited. Audit entries carry
 *     ids, the display prefix, scopes, project counts, the expiry and the
 *     reason.
 *   - **A member's removal** revokes their keys in its own transaction
 *     (`revokeApiKeysOfRemovedMember`, called by `removeTenantMember`).
 *
 * Rewritten from inflect-compliance's `src/app-layer/usecases/api-keys.ts`
 * (`listApiKeys`, `createApiKey`, `revokeApiKey`; PROVENANCE.md).
 */
import { logEvent } from '../events/audit';
import { createApiKeyRevokedNotification } from '../notifications/api-key';
import { apiKeyAffordances, mayCreateApiKeys, mayManageApiKeys, scopesHeldBy } from '../policies/api-key.policies';
import { visibleProjects } from '../policies/project-visibility';
import { ApiKeyRepository, type ApiKeyRow } from '../repositories/ApiKeyRepository';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { ProjectRepository } from '../repositories/ProjectRepository';
import type { RequestContext } from '../types';
import { appendAuditEntryOrQueue } from '@/lib/audit';
import { generateApiKey } from '@/lib/auth/api-key-auth';
import { API_KEY_LIMIT, API_KEY_LIMITS, type ApiKeyAffordances, type ApiKeyData, type ApiKeyListResponse, type CreatedApiKey } from '@/lib/api-keys/types';
import { knownScopes, scopeListProblem, type ApiKeyScope } from '@/lib/api-keys/scopes';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { AppError, badRequest, forbidden, notFound } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';

export const API_KEYS_MANAGE_REQUIRED = 'API_KEYS_MANAGE_REQUIRED' as const;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ApiKeyCreateInput {
    name: string;
    scopes: string[];
    /** `null` or absent: every project the person sees. */
    projectIds?: string[] | null;
    /** The last day the key works, `YYYY-MM-DD` (UTC); `null` or absent: no expiry (decision 649). */
    expiresOn?: string | null;
}

export interface ApiKeyReplaceInput {
    expiresOn?: string | null;
}

// ─── Shapes ─────────────────────────────────────────────────────────

async function toData(
    db: PrismaTx,
    ctx: RequestContext,
    rows: readonly ApiKeyRow[],
    now: Date,
): Promise<ApiKeyData[]> {
    const people = await MembershipRepository.contactsOf(db, [...new Set(rows.map((r) => r.userId))]);
    const nameOf = new Map(people.map((p) => [p.id, p.name]));
    const named = [...new Set(rows.flatMap((r) => r.projects.map((p) => p.projectId)))];
    const visible = named.length > 0 ? await ProjectRepository.visibleByIds(db, ctx, await visibleProjects(ctx, db), named) : [];
    const projectOf = new Map(visible.map((p) => [p.id, { id: p.id, name: p.name, keyPrefix: p.keyPrefix }]));
    const manage = mayManageApiKeys(ctx);
    const create = mayCreateApiKeys(ctx);
    return rows.map((row) => {
        const live = row.revokedAt === null && (row.expiresAt === null || row.expiresAt > now);
        const own = row.userId === ctx.userId;
        const projects = row.limitedToProjects
            ? row.projects.map((p) => projectOf.get(p.projectId)).filter((p): p is { id: string; name: string; keyPrefix: string } => !!p)
            : null;
        return {
            id: row.id,
            name: row.name,
            keyPrefix: row.keyPrefix,
            scopes: knownScopes(row.scopes),
            person: { id: row.userId, name: nameOf.get(row.userId) ?? null },
            projects,
            hiddenProjectCount: row.limitedToProjects ? row.projects.length - (projects?.length ?? 0) : 0,
            expiresAt: row.expiresAt?.toISOString() ?? null,
            expired: row.expiresAt !== null && row.expiresAt <= now,
            revokedAt: row.revokedAt?.toISOString() ?? null,
            revokedReason: row.revokedReason,
            lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
            createdAt: row.createdAt.toISOString(),
            replacesKeyId: row.replacesKeyId,
            viewer: {
                revoke: row.revokedAt === null && ((own && create) || manage),
                replace: live && own && create,
            },
        };
    });
}

// ─── Refusals ───────────────────────────────────────────────────────

/** A refusal decided past the route's key: the `AUTHZ_DENIED` entry a `requirePermission` denial writes, then a 403. */
async function refuse(ctx: RequestContext, keyId: string, verb: 'list' | 'revoke' | 'replace', reason: string, message: string): Promise<never> {
    await appendAuditEntryOrQueue({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        actorType: ctx.apiKeyId ? 'API_KEY' : 'USER',
        entity: 'TenantApiKey',
        entityId: keyId,
        action: 'AUTHZ_DENIED',
        details: `API key ${verb} refused`,
        detailsJson: { category: 'access', event: 'authz_denied', reason, role: ctx.role },
        requestId: ctx.requestId,
        metadataJson: { role: ctx.role, verb },
    });
    throw forbidden(message, { reason });
}

function assertCreates(ctx: RequestContext): void {
    if (!mayCreateApiKeys(ctx)) {
        throw forbidden('API keys are made by the signed-in person, not by an API key, an agent or an automation.', { reason: 'NOT_A_PERSON' });
    }
}

// ─── Validation ─────────────────────────────────────────────────────

function cleanName(raw: string): string {
    const name = sanitizePlainText(raw).trim();
    if (name.length < 1 || name.length > API_KEY_LIMITS.nameMax) {
        throw badRequest(`A key's name is 1 to ${API_KEY_LIMITS.nameMax} characters.`, { field: 'name' });
    }
    return name;
}

function cleanScopes(ctx: RequestContext, requested: readonly string[]): ApiKeyScope[] {
    const problem = scopeListProblem(requested);
    if (problem) throw badRequest(problem, { field: 'scopes' });
    const held = new Set(scopesHeldBy(ctx));
    const lacking = requested.filter((s) => !held.has(s as ApiKeyScope));
    if (lacking.length > 0) {
        throw badRequest(`You do not hold what ${lacking.length === 1 ? 'this scope' : 'these scopes'} needs: ${lacking.join(', ')}.`, {
            field: 'scopes',
            reason: 'SCOPE_NOT_HELD',
            scopes: lacking,
        });
    }
    return knownScopes(requested);
}

/**
 * The expiry moment of a key whose last day is `expiresOn` (decision 649): the
 * start of the next day in UTC. A date from today (UTC) to 365 days ahead,
 * so the moment is at most 366 days after now, the CHECK's bound.
 */
export function expiryMomentOf(expiresOn: string | null | undefined, now: Date): Date | null {
    if (expiresOn === null || expiresOn === undefined) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiresOn);
    const day = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
    if (!m || Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== expiresOn) {
        throw badRequest('The expiry is not a date.', { field: 'expiresOn' });
    }
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    if (day < today) throw badRequest('The expiry must be today or later.', { field: 'expiresOn' });
    if (day > today + API_KEY_LIMITS.expiryMaxDays * DAY_MS) {
        throw badRequest(`A key expires at most ${API_KEY_LIMITS.expiryMaxDays} days ahead.`, { field: 'expiresOn' });
    }
    return new Date(day + DAY_MS);
}

async function cleanProjects(db: PrismaTx, ctx: RequestContext, projectIds: readonly string[] | null | undefined): Promise<string[] | null> {
    if (projectIds === null || projectIds === undefined) return null;
    const ids = [...new Set(projectIds)];
    if (ids.length === 0) throw badRequest('Name at least one project, or none for every project.', { field: 'projectIds' });
    if (ids.length > API_KEY_LIMITS.projectsMax) {
        throw badRequest(`A key is limited to at most ${API_KEY_LIMITS.projectsMax} projects.`, { field: 'projectIds' });
    }
    const visible = await ProjectRepository.visibleByIds(db, ctx, await visibleProjects(ctx, db), ids);
    if (visible.length !== ids.length) throw badRequest('A named project was not found.', { field: 'projectIds', reason: 'PROJECT_NOT_FOUND' });
    return visible.map((p) => p.id).sort();
}

async function assertUnderCaps(db: PrismaTx, ctx: RequestContext, now: Date): Promise<void> {
    await ApiKeyRepository.lockCreatesOf(db, ctx, ctx.userId);
    await ApiKeyRepository.lockWorkspaceCreates(db, ctx);
    if ((await ApiKeyRepository.countLive(db, ctx, now, ctx.userId)) >= API_KEY_LIMITS.livePerPerson) {
        throw new AppError(`You have ${API_KEY_LIMITS.livePerPerson} live API keys. Revoke one first.`, API_KEY_LIMIT, 409, true, { limit: API_KEY_LIMITS.livePerPerson });
    }
    if ((await ApiKeyRepository.countLive(db, ctx, now)) >= API_KEY_LIMITS.livePerWorkspace) {
        throw new AppError(`This workspace has ${API_KEY_LIMITS.livePerWorkspace} live API keys. Revoke one first.`, API_KEY_LIMIT, 409, true, { limit: API_KEY_LIMITS.livePerWorkspace });
    }
}

/** The person's membership, locked `FOR KEY SHARE` so the key never outlives a removal (decision 280's rule). */
async function lockSelf(db: PrismaTx, ctx: RequestContext): Promise<void> {
    const active = await MembershipRepository.lockActiveUserIds(db, ctx, [ctx.userId]);
    if (!active.has(ctx.userId)) throw forbidden('Your membership of this workspace is not active.', { reason: 'NOT_A_MEMBER' });
}

// ─── Reads ──────────────────────────────────────────────────────────

export function getApiKeyAffordances(ctx: RequestContext): ApiKeyAffordances {
    return apiKeyAffordances(ctx);
}

/** One's own keys; `all` every key of the workspace (asks `api_keys.manage`). */
export async function listApiKeys(ctx: RequestContext, opts: { all?: boolean } = {}): Promise<ApiKeyListResponse> {
    assertCreates(ctx);
    if (opts.all && !mayManageApiKeys(ctx)) {
        await refuse(ctx, 'all', 'list', API_KEYS_MANAGE_REQUIRED, 'You do not have permission to see every API key.');
    }
    const now = new Date();
    return runInTenantContext(ctx, async (db) => {
        const rows = opts.all ? await ApiKeyRepository.listAll(db, ctx) : await ApiKeyRepository.listForPerson(db, ctx, ctx.userId);
        return { keys: await toData(db, ctx, rows, now), all: opts.all === true };
    });
}

// ─── Writes ─────────────────────────────────────────────────────────

export async function createApiKey(ctx: RequestContext, input: ApiKeyCreateInput): Promise<CreatedApiKey> {
    assertCreates(ctx);
    const now = new Date();
    const name = cleanName(input.name);
    const scopes = cleanScopes(ctx, input.scopes);
    const expiresAt = expiryMomentOf(input.expiresOn, now);
    const secret = generateApiKey();
    return runInTenantContext(ctx, async (db) => {
        await assertUnderCaps(db, ctx, now);
        await lockSelf(db, ctx);
        const projectIds = await cleanProjects(db, ctx, input.projectIds);
        const row = await ApiKeyRepository.create(db, ctx, {
            userId: ctx.userId,
            name,
            keyPrefix: secret.keyPrefix,
            keyHash: secret.keyHash,
            scopes,
            projectIds,
            expiresAt,
        });
        await logEvent(db, ctx, {
            action: 'API_KEY_CREATED',
            entityType: 'TenantApiKey',
            entityId: row.id,
            details: `Made API key ${secret.keyPrefix}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'TenantApiKey', operation: 'created' },
            metadata: { keyPrefix: secret.keyPrefix, scopes, projectCount: projectIds?.length ?? null, expiresAt: expiresAt?.toISOString() ?? null },
        });
        const [data] = await toData(db, ctx, [row], now);
        return { key: data!, secret: secret.plaintext };
    });
}

/**
 * "Replace key" (decision 649): one's own live key only. The new key takes
 * the old one's name, scopes and projects (those still visible) and the
 * expiry chosen now; the old one expires 24 hours later.
 */
export async function replaceApiKey(ctx: RequestContext, keyId: string, input: ApiKeyReplaceInput): Promise<CreatedApiKey> {
    assertCreates(ctx);
    const now = new Date();
    const expiresAt = expiryMomentOf(input.expiresOn, now);
    const secret = generateApiKey();
    return runInTenantContext(ctx, async (db) => {
        await assertUnderCapsForReplace(db, ctx);
        if (!(await ApiKeyRepository.lockForWrite(db, ctx, keyId))) throw notFound('API key not found');
        const old = await ApiKeyRepository.getById(db, ctx, keyId);
        if (!old || old.userId !== ctx.userId) throw notFound('API key not found');
        if (old.revokedAt !== null || (old.expiresAt !== null && old.expiresAt <= now)) {
            throw new AppError('This key is no longer live; make a new one.', 'API_KEY_NOT_LIVE', 409);
        }
        await lockSelf(db, ctx);
        // The scopes the person still holds; one they lost is not carried (decision 645: nothing widens).
        const held = new Set(scopesHeldBy(ctx));
        const scopes = knownScopes(old.scopes).filter((s) => held.has(s));
        if (scopes.length === 0) throw badRequest('You no longer hold what any of this key\'s scopes needs.', { reason: 'SCOPE_NOT_HELD' });
        let projectIds: string[] | null = null;
        if (old.limitedToProjects) {
            const named = old.projects.map((p) => p.projectId);
            const visible = named.length > 0 ? await ProjectRepository.visibleByIds(db, ctx, await visibleProjects(ctx, db), named) : [];
            projectIds = visible.map((p) => p.id).sort();
        }
        // Two live secrets at most: a predecessor still in its 24 hours goes now.
        let endedPredecessor: string | null = null;
        if (old.replacesKeyId && (await ApiKeyRepository.lockForWrite(db, ctx, old.replacesKeyId))) {
            if (await ApiKeyRepository.revoke(db, ctx, old.replacesKeyId, 'REPLACED', now)) endedPredecessor = old.replacesKeyId;
        }
        const until = new Date(now.getTime() + API_KEY_LIMITS.replaceOverlapHours * 60 * 60 * 1000);
        await ApiKeyRepository.endOverlapAt(db, ctx, old.id, until);
        const row = await ApiKeyRepository.create(db, ctx, {
            userId: ctx.userId,
            name: old.name,
            keyPrefix: secret.keyPrefix,
            keyHash: secret.keyHash,
            scopes,
            projectIds,
            expiresAt,
            replacesKeyId: old.id,
        });
        await logEvent(db, ctx, {
            action: 'API_KEY_REPLACED',
            entityType: 'TenantApiKey',
            entityId: row.id,
            details: `Replaced API key ${old.keyPrefix} with ${secret.keyPrefix}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'TenantApiKey', operation: 'created' },
            metadata: {
                keyPrefix: secret.keyPrefix,
                replacedKeyId: old.id,
                replacedKeyEndsAt: until.toISOString(),
                revokedPredecessorId: endedPredecessor,
                scopes,
                projectCount: projectIds?.length ?? null,
                expiresAt: expiresAt?.toISOString() ?? null,
            },
        });
        const [data] = await toData(db, ctx, [row], now);
        return { key: data!, secret: secret.plaintext };
    });
}

/** A replace never raises the live count by more than the one it ends a day later; it is held by the person's cap all the same. */
async function assertUnderCapsForReplace(db: PrismaTx, ctx: RequestContext): Promise<void> {
    await ApiKeyRepository.lockCreatesOf(db, ctx, ctx.userId);
    await ApiKeyRepository.lockWorkspaceCreates(db, ctx);
}

/** Revoke a key: one's own under `api_keys.create`, another's under `api_keys.manage`. */
export async function revokeApiKey(ctx: RequestContext, keyId: string): Promise<{ revoked: boolean }> {
    assertCreates(ctx);
    const now = new Date();
    const result = await runInTenantContext(ctx, async (db) => {
        if (!(await ApiKeyRepository.lockForWrite(db, ctx, keyId))) return { kind: 'missing' as const };
        const row = await ApiKeyRepository.getById(db, ctx, keyId);
        if (!row) return { kind: 'missing' as const };
        const own = row.userId === ctx.userId;
        if (!own && !mayManageApiKeys(ctx)) return { kind: 'refused' as const };
        const revoked = await ApiKeyRepository.revoke(db, ctx, keyId, own ? 'BY_PERSON' : 'BY_ADMIN', now);
        if (revoked) {
            await logEvent(db, ctx, {
                action: 'API_KEY_REVOKED',
                entityType: 'TenantApiKey',
                entityId: keyId,
                details: `Revoked API key ${row.keyPrefix}`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'TenantApiKey', operation: 'deleted' },
                metadata: { keyPrefix: row.keyPrefix, reason: own ? 'BY_PERSON' : 'BY_ADMIN', personId: row.userId },
            });
        }
        return { kind: 'done' as const, revoked, notify: revoked && !own ? { userId: row.userId, name: row.name, keyPrefix: row.keyPrefix } : null };
    });
    if (result.kind === 'missing') throw notFound('API key not found');
    // Another person's key: a 404 to a holder of `create` alone would hide a refusal they should see audited.
    if (result.kind === 'refused') await refuse(ctx, keyId, 'revoke', API_KEYS_MANAGE_REQUIRED, 'You do not have permission to revoke another person\'s API key.');
    if (result.kind === 'done' && result.notify) {
        await createApiKeyRevokedNotification(ctx, { keyId, ...result.notify });
    }
    return { revoked: result.kind === 'done' && result.revoked };
}

/**
 * A member's removal (decision 645): every live key of theirs revoked
 * `MEMBER_REMOVED` in the removal's own transaction, audited by count.
 */
export async function revokeApiKeysOfRemovedMember(db: PrismaTx, ctx: RequestContext, userId: string, now: Date = new Date()): Promise<number> {
    const ids = await ApiKeyRepository.revokeAllOfMember(db, ctx, userId, now);
    if (ids.length > 0) {
        await logEvent(db, ctx, {
            action: 'API_KEYS_REVOKED_MEMBER_REMOVED',
            entityType: 'TenantApiKey',
            entityId: userId,
            details: `Revoked ${ids.length} API key(s) of a removed member`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'TenantApiKey', operation: 'deleted', summary: `${ids.length} revoked` },
            metadata: { personId: userId, keyIds: ids, reason: 'MEMBER_REMOVED' },
        });
    }
    return ids.length;
}
