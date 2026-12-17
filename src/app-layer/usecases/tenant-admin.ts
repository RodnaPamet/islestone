/**
 * Tenant Admin Usecases — Member Management & Settings
 *
 * Core admin functions for Epic 12: Admin UI & RBAC Management.
 * All mutations require ADMIN role, enforced server-side via policies.
 *
 * Safety invariants:
 *   - Cannot demote yourself (last-admin protection)
 *   - Cannot deactivate yourself
 *   - Cannot assign a role higher than ADMIN (only ADMIN exists above EDITOR)
 *   - Never leave the tenant without an ACTIVE OWNER. Every member change
 *     here takes the tenant's owner lock (`lockTenantOwners`, the key the
 *     `tenant_membership_last_owner_guard` trigger takes) FIRST in its
 *     transaction, so its last-OWNER and last-admin counts read the committed
 *     result of any concurrent change: without it two OWNERs demoting each
 *     other at once each counted the other and both committed (#5388).
 *
 * @module usecases/tenant-admin
 */
import { notifyAutomationCreatorLeft } from './automation-rule';
import type { RequestContext } from '../types';
import { assertCanReadWorkItems } from '../policies/work-item.policies';
import {
    assertCanManageMembers,
    assertCanChangeRoles,
    assertCanViewAdminSettings,
    assertNotSelfDemotion,
    assertNotSelfDeactivation,
} from '../policies/admin.policies';
import { logEvent } from '../events/audit';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import { ReviewRepository } from '../repositories/ReviewRepository';
import { accessNotices } from '@/lib/collab/notices';
import { recordNotice } from '@/lib/live/collector';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { notFound, badRequest, forbidden, ConflictError } from '@/lib/errors/types';
import type { Role } from '@prisma/client';
import {
    BUILT_IN_SCOPE_REFUSAL,
    builtInScopeRoleMessage,
    isMemberRoleChangeRole,
    isOwnerManagedRole,
    mayCarryCustomRole,
    OWNER_MANAGED_MEMBERSHIP_END_REFUSAL,
    ownerManagedMembershipEndMessage,
    ownerManagedRoleMessage,
    unassignableRoleMessage,
} from '@/lib/roles';
import {
    assertCustomRoleAssignableInTx,
    assertCustomRoleCarriageInTx,
    logCustomRoleChange,
    writeCustomRoleInTx,
} from './custom-roles';
import { lockTenantOwners } from './tenant-owner-lock';
import { clearPersonValuesInTx } from './custom-field';
import { GoalRepository } from '../repositories/GoalRepository';
import { InitiativeRepository } from '../repositories/InitiativeRepository';
import { deletePersonalDashboardsOfRemovedMember } from './dashboard';
import { ImportSourceRepository } from '../repositories/ImportRepository';
import { revokeApiKeysOfRemovedMember } from './api-keys';
import { stopTimerOfRemovedMemberInTx } from './time-entry';
import { WorkItemTemplateRepository } from '../repositories/TemplateRepository';
import { clearSignOffsOfRemovedMemberInTx, emitSignOffRings, type SignOffRing } from './checklist-record';
import { withdrawReviewerRowsOfUser, type ReviewNoticeOut } from './review-engine';
import { MembershipRepository } from '../repositories/MembershipRepository';
import { emitReviewNotices } from './work-item-shared';
import { CalendarSyncRepository } from '../repositories/CalendarSyncRepository';
import { enqueueTeardowns } from './calendar-sync-enqueue';

// Safety cap on the two whole-tenant membership scans below. Both feed
// surfaces that legitimately want every member (the admin roster, and the
// people-picker options), so neither can paginate — the cap is a latency and
// memory guard against a pathological tenant, not a page size. Set an order
// of magnitude above the largest plausible tenant so it does not bind in
// practice; when it does bind, it truncates the OLDEST-first ordering
// deterministically rather than returning an arbitrary subset.
//
// Neither read was bounded before, and the Layer-D2 unbounded-findMany budget
// could not see them: D2 scans `src/app-layer/repositories`, and these live in
// usecases.
const MEMBERSHIP_SCAN_CAP = 5000;

// ─── List Members ───

export async function listTenantMembers(ctx: RequestContext) {
    assertCanViewAdminSettings(ctx);
    const memberships = await runInTenantContext(ctx, (db) =>
        db.tenantMembership.findMany({
            where: {
                tenantId: ctx.tenantId,
                status: { in: ['ACTIVE', 'INVITED', 'DEACTIVATED'] },
            },
            include: {
                user: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        image: true,
                        createdAt: true,
                    },
                },
                invitedBy: {
                    select: { id: true, name: true },
                },
                customRole: {
                    select: { id: true, name: true },
                },
            },
            orderBy: { createdAt: 'asc' },
            take: MEMBERSHIP_SCAN_CAP,
        })
    );

    // Epic C.3 — attach live-session counts so the admin members UI
    // can surface "3 active sessions" without an N+1 cascade of
    // requests. Best-effort: a DB failure falls back to 0 counts and
    // the UI degrades gracefully rather than failing the whole page.
    let counts: Record<string, number> = {};
    try {
        const { countActiveSessionsForTenantUsers } = await import(
            '@/lib/security/session-tracker'
        );
        counts = await countActiveSessionsForTenantUsers(ctx.tenantId);
    } catch {
        counts = {};
    }
    return memberships.map((m) => ({
        ...m,
        activeSessionCount: counts[m.userId] ?? 0,
    }));
}

// ─── List Assignable Users ───
//
// Copied from inflect-compliance `src/app-layer/usecases/tenant-admin.ts`
// lines 117–184 at 5528464fc54a8681956f3b9ce23ca9c075f0420e (sub-phase 2.3),
// without the reviewer audience (the source's `taskReviewersOnly` option, its
// eligibility select and filter): ADR 0002 §3 has no reviewer gate.
//
// `listTenantMembers` above is admin-gated — correctly, because the admin
// view exposes session counts, invite state, deactivated rows and
// custom-role linkage. The work-item pickers (assignee, watchers) need a
// roster too, and a MEMBER or VIEWER has a real reason to read it. This
// usecase returns the minimal safe shape — id, name, email and image, ACTIVE
// rows only, no session counts, no role badges, no invite or deactivated rows
// — to every reader of work items (`assertCanReadWorkItems`, the key its route
// takes, `work_items.view`; never a GUEST before 8.4, owner decision 204, so a
// guest never reads members' names and emails). The shape is a contract with
// `src/components/work-items/data/use-work-config.ts`; do not narrow it.

export interface AssignableUser {
    id: string;
    name: string | null;
    email: string;
    image: string | null;
}

export async function listAssignableUsers(ctx: RequestContext): Promise<AssignableUser[]> {
    assertCanReadWorkItems(ctx);
    const memberships = await runInTenantContext(ctx, (db) =>
        db.tenantMembership.findMany({
            where: { tenantId: ctx.tenantId, status: 'ACTIVE' },
            select: { user: { select: { id: true, name: true, email: true, image: true } } },
            orderBy: { createdAt: 'asc' },
            take: MEMBERSHIP_SCAN_CAP,
        }),
    );
    return memberships.map((m) => ({ id: m.user.id, name: m.user.name, email: m.user.email, image: m.user.image }));
}

// ─── Invite Member (DEPRECATED — use createInviteToken from tenant-invites.ts) ───
//
// This thin wrapper exists purely for backward-compatibility while callers
// are updated. The old "existing user → direct ACTIVE membership" path has
// been REMOVED — every membership must now go through redeemInvite.

export async function inviteTenantMember(
    ctx: RequestContext,
    input: { email: string; role: Role }
) {
    const { createInviteToken } = await import('./tenant-invites');
    const result = await createInviteToken(ctx, input);
    return { type: 'invited' as const, invite: result.invite, url: result.url };
}

// ─── Update Member Role ───

/** The membership row the role change and the custom-role change act on. */
type ActiveMembership = {
    id: string;
    userId: string;
    role: Role;
    customRoleId: string | null;
    user: { id: string; name: string | null; email: string };
};

/**
 * Change an EXISTING, ACTIVE member's built-in role — the members page.
 *
 * It reads `MEMBER_ROLE_CHANGE_ROLES` and holds two rules: moving a member
 * INTO or OUT OF an owner-managed role needs `admin.owner_management`
 * (`OWNER_MANAGED_ROLES` — an ADMIN can neither assign nor remove OWNER), and
 * a member carrying a custom role is not moved into a built-in-scope role
 * (`mayCarryCustomRole` — refused, never cleared on the caller's behalf).
 *
 * So a member carrying a
 * custom role is not promoted to OWNER until it is removed (409,
 * `BUILT_IN_SCOPE_ROLE_CARRIES_NO_CUSTOM_ROLE`). An ADMIN never reaches that
 * check — promoting to OWNER is refused to them first.
 */
export async function updateTenantMemberRole(
    ctx: RequestContext,
    input: { membershipId: string; role: Role }
) {
    assertRoleChangeRequested(ctx, input.role);

    const out = await runInTenantContext(ctx, async (db) => {
        // First, before the membership is read and the owners counted (#5388).
        await lockTenantOwners(db, ctx.tenantId);
        const membership = await findActiveMembership(db, ctx, input.membershipId);
        await assertRoleChangeAllowedInTx(db, ctx, membership, input.role);
        // The custom role the member keeps must be one the NEW role may carry
        // (owner decision, 2026-10-30): moving an ADMIN who carries one built
        // on ADMIN, or granting an admin-membership-only key, to another role
        // is refused until the custom role is changed. Here and not in
        // `assertRoleChangeAllowedInTx`, because the combined change below
        // judges the role and the custom role it is saved with together.
        await assertCustomRoleCarriageInTx(
            db,
            ctx.tenantId,
            { role: input.role, customRoleId: membership.customRoleId },
            membership,
            'change-role',
        );
        const updated = await db.tenantMembership.update({
            where: { id: input.membershipId },
            data: { role: input.role },
            include: { user: { select: { id: true, name: true, email: true } } },
        });
        await logRoleChange(db, ctx, membership, input.role, updated.id);
        // After the commit: open page connections and change-notice streams re-check this person at once (4.1b, decision 360; 4.3a).
        recordNotice(db, ctx.tenantId, ...accessNotices([updated.userId]));
        return updated;
    });
    return out;
}

/**
 * The members page's Save when it changes BOTH the role and the custom role —
 * all or nothing (#4118).
 *
 * These were two requests' worth of work run one after the other, role first,
 * so a refused custom role (one the caller may not grant, or one deleted since
 * the page loaded) answered an error while the role change had already
 * committed. Now every check of both halves runs first, against the
 * membership as read — the custom-role half against the role it is about to
 * hold — then both writes, then both audit rows. A refusal of either half
 * writes nothing.
 *
 * Each half is the same code its single-field usecase runs
 * (`updateTenantMemberRole`, `assignCustomRole`), so the combination can
 * refuse nothing the two would allow one after the other, and allow nothing
 * either would refuse.
 */
export async function updateTenantMemberRoleAndCustomRole(
    ctx: RequestContext,
    input: { membershipId: string; role: Role; customRoleId: string | null }
) {
    assertRoleChangeRequested(ctx, input.role);
    assertCanManageMembers(ctx);

    const out = await runInTenantContext(ctx, async (db) => {
        // First, before the membership is read and the owners counted (#5388).
        await lockTenantOwners(db, ctx.tenantId);
        const membership = await findActiveMembership(db, ctx, input.membershipId);
        await assertRoleChangeAllowedInTx(db, ctx, membership, input.role);
        await assertCustomRoleAssignableInTx(db, ctx, input.role, input.customRoleId);
        // The pair as saved, against the pair as read: demoting an ADMIN while
        // replacing their ADMIN-built custom role passes, as it would with the
        // custom role changed first and the role second.
        await assertCustomRoleCarriageInTx(
            db,
            ctx.tenantId,
            { role: input.role, customRoleId: input.customRoleId },
            membership,
            input.customRoleId !== membership.customRoleId ? 'assign-custom-role' : 'change-role',
        );

        const roleChanged = await db.tenantMembership.update({
            where: { id: input.membershipId },
            data: { role: input.role },
            include: { user: { select: { id: true, name: true, email: true } } },
        });
        const updated = await writeCustomRoleInTx(db, input.membershipId, input.customRoleId);

        await logRoleChange(db, ctx, membership, input.role, roleChanged.id);
        await logCustomRoleChange(db, ctx, {
            membership: { ...membership, role: input.role },
            updated,
            customRoleId: input.customRoleId,
        });
        // After the commit: open page connections and change-notice streams re-check this person at once (4.1b, decision 360; 4.3a).
        recordNotice(db, ctx.tenantId, ...accessNotices([updated.userId]));
        return updated;
    });
    return out;
}

/** The role change's checks that need no database: the caller and the role asked for. */
function assertRoleChangeRequested(ctx: RequestContext, role: Role): void {
    assertCanChangeRoles(ctx);

    // `MEMBER_ROLE_CHANGE_ROLES`, not `Role`: a new enum value is unassignable
    // here until it is added there on purpose.
    if (!isMemberRoleChangeRole(role)) {
        throw badRequest(unassignableRoleMessage(role));
    }
    // Into an OWNER-managed role — refused before the membership is even read.
    // OWNER, today the list's only role, keeps its own wording below; a role
    // the list gains later (the parent's AI_ADMIN) is refused here.
    const intoOwnerManaged = role !== 'OWNER' && isOwnerManagedRole(role);
    if (intoOwnerManaged && !ctx.appPermissions.admin.owner_management) {
        throw forbidden(ownerManagedRoleMessage(role));
    }
}

async function findActiveMembership(
    db: PrismaTx,
    ctx: RequestContext,
    membershipId: string,
): Promise<ActiveMembership> {
    const membership = await db.tenantMembership.findFirst({
        where: {
            id: membershipId,
            tenantId: ctx.tenantId,
            status: 'ACTIVE',
        },
        include: { user: { select: { id: true, name: true, email: true } } },
    });

    if (!membership) {
        throw notFound('Membership not found or not active.');
    }
    return membership;
}

/** Every refusal of a role change that reads the membership or the tenant. Writes nothing. */
async function assertRoleChangeAllowedInTx(
    db: PrismaTx,
    ctx: RequestContext,
    membership: ActiveMembership,
    role: Role,
): Promise<void> {
    // Safety: prevent self-demotion
    assertNotSelfDemotion(ctx, membership.userId, role);

    // Safety: OWNER-boundary checks — only OWNERs can touch OWNER memberships
    // or promote to OWNER. The DB trigger is the backstop; these checks are
    // the user-friendly front door with clearer error messages.
    if (role === 'OWNER' && !ctx.appPermissions.admin.owner_management) {
        throw forbidden('Only OWNERs can promote to OWNER.');
    }
    if (membership.role === 'OWNER' && !ctx.appPermissions.admin.owner_management) {
        throw forbidden('Only OWNERs can modify an OWNER membership.');
    }
    // Out of an OWNER-managed role other than OWNER (none today).
    if (isOwnerManagedRole(membership.role) && !ctx.appPermissions.admin.owner_management) {
        throw forbidden(ownerManagedRoleMessage(membership.role));
    }

    // A role whose scope is always the built-in one (OWNER) never
    // sits under a custom role, which would replace it at resolution. This
    // also refuses a no-op OWNER → OWNER on a legacy row that carries one:
    // the database CHECK would refuse that write anyway, without a reason.
    if (membership.customRoleId && !mayCarryCustomRole(role)) {
        throw new ConflictError(builtInScopeRoleMessage(role, 'promote'), {
            reason: BUILT_IN_SCOPE_REFUSAL,
        });
    }

    // Safety: last-OWNER protection — do not demote the only OWNER.
    if (membership.role === 'OWNER' && role !== 'OWNER') {
        const ownerCount = await db.tenantMembership.count({
            where: {
                tenantId: ctx.tenantId,
                role: 'OWNER',
                status: 'ACTIVE',
            },
        });
        if (ownerCount <= 1) {
            throw forbidden('Cannot demote the last OWNER. Promote another OWNER first.');
        }
    }

    // Safety: last-admin protection (legacy — keep for non-OWNER admins)
    if (membership.role === 'ADMIN' && role !== 'ADMIN' && role !== 'OWNER') {
        await assertNotLastActiveAdmin(db, ctx, 'Cannot remove the last admin. Promote another member first.');
    }
}

async function logRoleChange(
    db: PrismaTx,
    ctx: RequestContext,
    membership: ActiveMembership,
    role: Role,
    entityId: string,
): Promise<void> {
    await logEvent(db, ctx, {
        action: 'MEMBER_ROLE_CHANGED',
        entityType: 'TenantMembership',
        entityId,
        details: `Role changed: ${membership.role} → ${role} for ${membership.user.email}`,
        detailsJson: {
            category: 'status_change',
            entityName: 'TenantMembership',
            fromStatus: membership.role,
            toStatus: role,
        },
    });
}

/**
 * Last-admin protection (legacy — kept for non-OWNER admins): refuse a change
 * that would leave the tenant with no ACTIVE ADMIN. The role change, the
 * deactivation and the removal each ask it, with their own sentence, for a
 * target that is an ACTIVE ADMIN.
 */
async function assertNotLastActiveAdmin(
    db: PrismaTx,
    ctx: RequestContext,
    refusal: string,
): Promise<void> {
    const adminCount = await db.tenantMembership.count({
        where: {
            tenantId: ctx.tenantId,
            role: 'ADMIN',
            status: 'ACTIVE',
        },
    });
    if (adminCount <= 1) {
        throw forbidden(refusal);
    }
}

/**
 * Only an OWNER (a holder of `admin.owner_management`) ends an OWNER-managed
 * membership — OWNER (`OWNER_MANAGED_ROLES`), ACTIVE or DEACTIVATED — the
 * boundary the role change holds. Without it an ADMIN, who cannot so much as
 * change such a member's role, could switch the membership off or delete it.
 */
function assertMayEndMembership(
    ctx: RequestContext,
    membership: { role: Role },
    verb: 'deactivate' | 'remove',
): void {
    if (isOwnerManagedRole(membership.role) && !ctx.appPermissions.admin.owner_management) {
        throw forbidden(ownerManagedMembershipEndMessage(membership.role, verb), {
            reason: OWNER_MANAGED_MEMBERSHIP_END_REFUSAL,
        });
    }
}

// ─── Deactivate Member ───

export async function deactivateTenantMember(
    ctx: RequestContext,
    input: { membershipId: string }
) {
    assertCanManageMembers(ctx);

    const out = await runInTenantContext(ctx, async (db) => {
        // First, before the membership is read and the owners counted (#5388).
        await lockTenantOwners(db, ctx.tenantId);
        const membership = await findActiveMembership(db, ctx, input.membershipId);

        // Safety: prevent self-deactivation
        assertNotSelfDeactivation(ctx, membership.userId);

        // Safety: only an OWNER deactivates an OWNER.
        assertMayEndMembership(ctx, membership, 'deactivate');

        // Safety: last-OWNER protection — cannot deactivate the only OWNER.
        if (membership.role === 'OWNER') {
            const ownerCount = await db.tenantMembership.count({
                where: {
                    tenantId: ctx.tenantId,
                    role: 'OWNER',
                    status: 'ACTIVE',
                },
            });
            if (ownerCount <= 1) {
                throw forbidden('Cannot deactivate the last OWNER.');
            }
        }

        // Safety: last-admin protection (legacy — keep for non-OWNER admins)
        if (membership.role === 'ADMIN') {
            await assertNotLastActiveAdmin(db, ctx, 'Cannot deactivate the last admin.');
        }

        const deactivated = await db.tenantMembership.update({
            where: { id: input.membershipId },
            data: {
                status: 'DEACTIVATED',
                deactivatedAt: new Date(),
            },
            include: { user: { select: { id: true, name: true, email: true } } },
        });

        await logEvent(db, ctx, {
            action: 'MEMBER_DEACTIVATED',
            entityType: 'TenantMembership',
            entityId: deactivated.id,
            details: `Deactivated member: ${membership.user.email}`,
            detailsJson: {
                category: 'status_change',
                entityName: 'TenantMembership',
                fromStatus: 'ACTIVE',
                toStatus: 'DEACTIVATED',
            },
        });

        // After the commit: open page connections and change-notice streams re-check this person at once (4.1b, decision 360; 4.3a).
        recordNotice(db, ctx.tenantId, ...accessNotices([deactivated.userId]));
        return deactivated;
    });
    return out;
}

/**
 * Clear every row that names a member through a key that refuses the
 * membership's delete, or no key at all (ADR 0003 §1, 2.4, 2.4b, 2.5c, 3.2a,
 * 2.8a): the items assigned to them or waiting on them, their person values,
 * the item templates that would assign them, the goals and initiatives they
 * lead, and their reviewer rows still asked. The items it writes are locked
 * in id order in ONE statement before any step writes (decision 173). Run
 * twice by `removeTenantMember` (issue #113, owner decision 280): before the
 * membership is locked, and again after, for what a writer that had already
 * read the person `FOR KEY SHARE` committed in between.
 */
async function clearRowsNamingMember(
    db: PrismaTx,
    ctx: RequestContext,
    membershipId: string,
    userId: string,
    pass: 1 | 2,
): Promise<{ notices: ReviewNoticeOut[]; signOffRings: SignOffRing[] }> {
    // The second pass is named in its entries; the first writes them as before.
    const passMeta = pass === 2 ? { afterMembershipLock: true } : {};
    // ADR 0003 §1, step 2: unassign every work item assigned to them, so
    // the RESTRICT foreign key from `WorkItem.assigneeId` does not refuse
    // the delete. Every item the removal writes (assigned, waiting on, a
    // person value, a pending reviewer row), locked in id order in ONE
    // statement before any of the steps below writes (decision 173). The
    // second pass locks again: a row a writer named them on between the
    // passes was not among the first pass's, and once the membership is
    // locked no writer can name them on another, so the set is settled.
    const reviewerItemIds = (await ReviewRepository.pendingRowsOf(db, ctx, userId)).map((r) => r.workItemId);
    const locked = await WorkItemRepository.lockItemsOfPerson(db, ctx, userId, reviewerItemIds);
    const unassigned = await WorkItemRepository.unassignAll(db, ctx, userId, locked);
    if (unassigned > 0) {
        await logEvent(db, ctx, {
            action: 'WORK_ITEMS_UNASSIGNED_ON_MEMBER_REMOVAL',
            entityType: 'TenantMembership',
            entityId: membershipId,
            details: `Unassigned ${unassigned} work item(s) before removing a member`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: ['assigneeId'] },
            metadata: { unassignedCount: unassigned, ...passMeta },
        });
    }

    // Sub-phase 2.4b: waiting on naming them is cleared (its member FK is
    // RESTRICT, as the assignee's), each item's version increased.
    const clearedWaitingOn = await WorkItemRepository.clearWaitingOnAll(db, ctx, userId, locked);
    if (clearedWaitingOn > 0) {
        await logEvent(db, ctx, {
            action: 'WORK_ITEMS_WAITING_ON_CLEARED_ON_MEMBER_REMOVAL',
            entityType: 'TenantMembership',
            entityId: membershipId,
            details: `Cleared waiting on for ${clearedWaitingOn} work item(s) before removing a member`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItem', operation: 'updated', changedFields: ['waitingOnUserId'] },
            metadata: { clearedCount: clearedWaitingOn, ...passMeta },
        });
    }

    // Sub-phase 2.4: person custom-field values naming them go too (the
    // value's member FK is NO ACTION, as the assignee's is RESTRICT), and
    // those items' versions increase.
    const clearedPersonValues = await clearPersonValuesInTx(db, ctx, userId);
    if (clearedPersonValues > 0) {
        await logEvent(db, ctx, {
            action: 'CUSTOM_FIELD_VALUES_CLEARED_ON_MEMBER_REMOVAL',
            entityType: 'TenantMembership',
            entityId: membershipId,
            details: `Cleared ${clearedPersonValues} person field value(s) before removing a member`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'CustomFieldValue', operation: 'deleted' },
            metadata: { clearedCount: clearedPersonValues, ...passMeta },
        });
    }

    // Sub-phase 2.5c: item templates that would assign them stop doing so.
    const clearedTemplates = await WorkItemTemplateRepository.clearAssignee(db, ctx, userId);
    if (clearedTemplates > 0) {
        await logEvent(db, ctx, {
            action: 'ITEM_TEMPLATES_CLEARED_ON_MEMBER_REMOVAL',
            entityType: 'TenantMembership',
            entityId: membershipId,
            details: `Cleared the assignee of ${clearedTemplates} item template(s) before removing a member`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItemTemplate', operation: 'updated', changedFields: ['assigneeId'] },
            metadata: { clearedCount: clearedTemplates, ...passMeta },
        });
    }

    // Sub-phase 3.2a (decision 209): goals and initiatives they lead lose
    // their Lead (the member FK is RESTRICT), deleted ones included, each
    // audited and its version increased.
    const ledGoals = await GoalRepository.clearLead(db, ctx, userId);
    for (const g of ledGoals) {
        // guardrail-allow: n+1 — one audit entry per goal they led (bounded by GOALS_LIST_TAKE).
        await logEvent(db, ctx, {
            action: 'GOAL_UPDATED',
            entityType: 'Goal',
            entityId: g.id,
            details: `Cleared the lead of goal ${g.title} before removing a member`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Goal', operation: 'updated', changedFields: ['leadUserId'] },
            metadata: { reason: 'member_removed', fromLeadUserId: userId, toLeadUserId: null, ...passMeta },
        });
    }
    const ledInitiatives = await InitiativeRepository.clearLead(db, ctx, userId);
    for (const i of ledInitiatives) {
        // guardrail-allow: n+1 — one audit entry per initiative they led (bounded by INITIATIVES_LIST_TAKE).
        await logEvent(db, ctx, {
            action: 'INITIATIVE_UPDATED',
            entityType: 'Initiative',
            entityId: i.id,
            details: `Cleared the lead of initiative ${i.name} before removing a member`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Initiative', operation: 'updated', changedFields: ['leadUserId'] },
            metadata: { reason: 'member_removed', fromLeadUserId: userId, toLeadUserId: null, ...passMeta },
        });
    }

    // Sub-phase 2.8a (ADR 0009): their reviewer rows still asked are
    // withdrawn, never deleted, and each open step they were on is decided
    // again; a step left with nobody stays open, flagged, never completed.
    const reviews = await withdrawReviewerRowsOfUser(db, ctx, userId);
    if (reviews.withdrawn > 0) {
        await logEvent(db, ctx, {
            action: 'WORK_ITEM_REVIEWERS_WITHDRAWN_ON_MEMBER_REMOVAL',
            entityType: 'TenantMembership',
            entityId: membershipId,
            details: `Withdrew ${reviews.withdrawn} pending review(s) before removing a member`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkItemReviewer', operation: 'updated', changedFields: ['withdrawnAt'] },
            metadata: { withdrawnCount: reviews.withdrawn, ...passMeta },
        });
    }

    // Sub-phase 4.5b (rule 11): their name leaves every sign-off still to be
    // signed on a Started record; whoever may name another is told
    // after the commit. The sign-off rows alone are taken, never a
    // record's lock.
    const signOffRings = await clearSignOffsOfRemovedMemberInTx(db, ctx, membershipId, userId, passMeta);
    return { notices: reviews.notices, signOffRings };
}

/**
 * Hard-remove a member from the tenant (deletes the TenantMembership row).
 * Distinct from deactivate (soft, revocable): this fully detaches the user.
 * Works on ACTIVE or already-DEACTIVATED members. Same guardrails as
 * deactivate — no self-removal, an OWNER only by an OWNER, no
 * removing the last ACTIVE OWNER (the `tenant_membership_last_owner_guard` DB
 * trigger is the fail-closed backstop) and no removing the last ACTIVE ADMIN
 * (#4118 — deactivation refused it while removal allowed it).
 */
export async function removeTenantMember(
    ctx: RequestContext,
    input: { membershipId: string }
) {
    assertCanManageMembers(ctx);

    const removed = await runInTenantContext(ctx, async (db) => {
        // First, before the membership is read and the owners counted (#5388).
        await lockTenantOwners(db, ctx.tenantId);
        const membership = await db.tenantMembership.findFirst({
            where: {
                id: input.membershipId,
                tenantId: ctx.tenantId,
            },
            include: { user: { select: { id: true, name: true, email: true } } },
        });

        if (!membership) {
            throw notFound('Membership not found.');
        }

        // Safety: prevent self-removal.
        if (ctx.userId === membership.userId) {
            throw forbidden('Cannot remove your own membership. Ask another admin.');
        }

        // Safety: only an OWNER removes an OWNER, ACTIVE or
        // DEACTIVATED — the same boundary as deactivation and the role change.
        assertMayEndMembership(ctx, membership, 'remove');

        // Safety: last-OWNER protection — cannot remove the only ACTIVE OWNER.
        if (membership.role === 'OWNER' && membership.status === 'ACTIVE') {
            const ownerCount = await db.tenantMembership.count({
                where: {
                    tenantId: ctx.tenantId,
                    role: 'OWNER',
                    status: 'ACTIVE',
                },
            });
            if (ownerCount <= 1) {
                throw forbidden('Cannot remove the last OWNER. Promote another OWNER first.');
            }
        }

        // Safety: last-admin protection — the check the role change and the
        // deactivation ask. A DEACTIVATED admin is not counted, so removing one
        // leaves the count as it was.
        if (membership.role === 'ADMIN' && membership.status === 'ACTIVE') {
            await assertNotLastActiveAdmin(db, ctx, 'Cannot remove the last admin. Promote another member first.');
        }

        // Every row naming them, cleared (ADR 0003 §1, step 2; the first pass).
        // (Step 1, ending delegated agent sessions, and step 3, suspending
        // the agents they own, arrive with agents in 6.3.)
        const first = await clearRowsNamingMember(db, ctx, membership.id, membership.userId, 1);

        // Roadmap 3.3b (decision 239): their calendar connections move to
        // DISCONNECTING here; the teardown after the commit deletes Islestone's
        // events from their calendars, then the token, then the rows.
        const calendarConnections = (await CalendarSyncRepository.connectionsOfUser(db, ctx, membership.userId)).map((c) => c.id);
        if ((await CalendarSyncRepository.markDisconnecting(db, ctx, calendarConnections)) > 0) {
            await logEvent(db, ctx, {
                action: 'CALENDAR_CONNECTIONS_TORN_DOWN_ON_MEMBER_REMOVAL',
                entityType: 'TenantMembership',
                entityId: membership.id,
                details: `Removing ${calendarConnections.length} calendar connection(s) of a member being removed`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'CalendarConnection', operation: 'updated', changedFields: ['state'] },
                metadata: { connectionCount: calendarConnections.length },
            });
        }

        // Decision 280 (issue #113): lock the membership, then clear once
        // more, in this transaction. A writer that read the person
        // `FOR KEY SHARE` before this lock (`lockActiveUserIds`) has committed
        // by now, and what it named is cleared here; one that comes later
        // waits for this transaction and finds the person gone, a 400.
        await MembershipRepository.lockForDelete(db, ctx, membership.id);
        const second = await clearRowsNamingMember(db, ctx, membership.id, membership.userId, 2);

        // Sub-phase 3.6d: their personal dashboards go; shared ones keep their stamp
        // ("Created by a former member"). After the membership's lock, so a dashboard a
        // create was writing as the lock was taken is deleted too.
        await deletePersonalDashboardsOfRemovedMember(db, ctx, membership.id, membership.userId);

        // Sub-phase 5.2a (decision 645): every live API key of theirs is revoked
        // `MEMBER_REMOVED`. After the membership's lock, so a key a create was
        // writing as the lock was taken (it reads its person `FOR KEY SHARE`) is
        // revoked too; the rows stay for the audit trail.
        await revokeApiKeysOfRemovedMember(db, ctx, membership.userId);

        // Sub-phase 3.4b: their running timer stops and is recorded (the map's rule); their
        // entries stay, kept for the workspace's life (decision 277), audited in time-entry.ts.
        // After the membership's lock, so a timer started between the passes is stopped too.
        await stopTimerOfRemovedMemberInTx(db, ctx, membership.userId);

        // Sub-phase 5.5a (rule 10, decision 722): the credentials of the import
        // sources they connected are destroyed and the sources removed; their
        // imports keep naming them. An import of theirs in progress stops at its
        // next chunk, IMPORTER_GONE (the chain re-resolves its person).
        await ImportSourceRepository.removeConnectedBy(db, ctx, membership.userId, new Date());

        await db.tenantMembership.delete({
            where: { id: input.membershipId },
        });

        await logEvent(db, ctx, {
            action: 'MEMBER_REMOVED',
            entityType: 'TenantMembership',
            entityId: membership.id,
            details: `Removed member: ${membership.user.email}`,
            // `logEvent` validates detailsJson.category against the 6-value
            // AuditDetailsJsonSchema enum — a hard delete is `entity_lifecycle`
            // + operation:'delete' (NOT the 'membership' category, which is
            // only accepted by the lower-level appendAuditEntry path).
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'TenantMembership',
                operation: 'delete',
                event: 'member_removed',
            },
        });

        // Their open page connections and change-notice streams close at once after the commit (4.1b, decision 360; 4.3a; H4).
        recordNotice(db, ctx.tenantId, ...accessNotices([membership.userId]));
        return { id: membership.id, userId: membership.userId, reviewNotices: [...first.notices, ...second.notices], signOffRings: [...first.signOffRings, ...second.signOffRings], calendarConnections };
    });
    // After the commit: the review steps the removal decided, or left with nobody.
    await emitReviewNotices(ctx, removed.reviewNotices);
    await emitSignOffRings(ctx, removed.signOffRings);
    await enqueueTeardowns(ctx.tenantId, removed.calendarConnections);
    // The rules they created keep running as Automation; their managers hear of it (decision 631).
    await notifyAutomationCreatorLeft(ctx, removed.userId);
    return { id: removed.id, userId: removed.userId };
}

// ─── Tenant Admin Settings ───

export async function getTenantAdminSettings(ctx: RequestContext) {
    assertCanViewAdminSettings(ctx);

    return runInTenantContext(ctx, async (db) => {
        const [tenant, memberCounts, pendingInvites, securitySettings] =
            await Promise.all([
                db.tenant.findUnique({
                    where: { id: ctx.tenantId },
                    select: {
                        id: true,
                        name: true,
                        slug: true,
                        createdAt: true,
                    },
                }),
                db.tenantMembership.groupBy({
                    by: ['status'],
                    where: { tenantId: ctx.tenantId },
                    _count: { id: true },
                }),
                db.tenantInvite.count({
                    where: {
                        tenantId: ctx.tenantId,
                        acceptedAt: null,
                        revokedAt: null,
                        expiresAt: { gt: new Date() },
                    },
                }),
                db.tenantSecuritySettings.findUnique({
                    where: { tenantId: ctx.tenantId },
                    select: {
                        mfaPolicy: true,
                        sessionMaxAgeMinutes: true,
                    },
                }),
            ]);

        const statusCounts: Record<string, number> = {};
        for (const g of memberCounts) {
            statusCounts[g.status] = g._count.id;
        }

        return {
            tenant,
            members: {
                active: statusCounts['ACTIVE'] ?? 0,
                invited: statusCounts['INVITED'] ?? 0,
                deactivated: statusCounts['DEACTIVATED'] ?? 0,
                total: Object.values(statusCounts).reduce((a, b) => a + b, 0),
            },
            pendingInvites,
            security: securitySettings ?? { mfaPolicy: 'DISABLED', sessionMaxAgeMinutes: null },
        };
    });
}

// ─── List Pending Invites (DEPRECATED — use listPendingInvites from tenant-invites.ts) ───

export async function listPendingInvites(ctx: RequestContext) {
    const { listPendingInvites: listInvites } = await import('./tenant-invites');
    return listInvites(ctx);
}

// ─── Revoke Invite (DEPRECATED — use revokeInvite from tenant-invites.ts) ───

export async function revokeInvite(ctx: RequestContext, inviteId: string) {
    const { revokeInvite: revoke } = await import('./tenant-invites');
    return revoke(ctx, { inviteId });
}
