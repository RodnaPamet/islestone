/**
 * Audit Trail — Types & Enums
 *
 * Canonical type definitions for the immutable audit trail.
 * These are the source of truth for actorType, event categories,
 * and the typed input shape for audit entry construction.
 *
 * @module audit/types
 */

// ─── Actor Types ────────────────────────────────────────────────────

/**
 * Who initiated the action.
 * - USER:   authenticated human via UI/API
 * - SYSTEM: automated middleware (e.g., Prisma audit middleware, soft-delete)
 * - JOB:    background job or scheduled task (purge, retention sweep)
 * - AUTOMATION: an automation rule's execution, acting as the workspace's
 *   system user with its action's keys alone (sub-phase 5.1a, decision 617)
 * - API_KEY: a request to the public API (`/api/v1/`) with an API key, acting
 *   for the member who made it and narrowed by its scopes and projects
 *   (sub-phase 5.2a, decision 645)
 */
export type ActorType = 'USER' | 'SYSTEM' | 'JOB' | 'AUTOMATION' | 'API_KEY';

// ─── Audit Event Categories ────────────────────────────────────────

/**
 * Discriminant for structured detailsJson payloads.
 * Each category has a different set of required/optional fields.
 */
export type AuditDetailCategory =
    | 'entity_lifecycle'
    | 'status_change'
    | 'relationship'
    | 'access'
    | 'data_lifecycle'
    | 'custom';

// ─── Structured Detail Payloads ────────────────────────────────────

export interface EntityLifecycleDetails {
    category: 'entity_lifecycle';
    entityName: string;
    operation: 'created' | 'updated' | 'deleted' | 'restored' | 'purged';
    changedFields?: string[];
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    summary?: string;
}

export interface StatusChangeDetails {
    category: 'status_change';
    entityName: string;
    fromStatus: string | null;
    toStatus: string;
    reason?: string;
}

export interface RelationshipDetails {
    category: 'relationship';
    operation: 'linked' | 'unlinked';
    sourceEntity: string;
    sourceId: string;
    targetEntity: string;
    targetId: string;
    relation?: string;
}

export interface AccessDetails {
    category: 'access';
    operation: 'login' | 'logout' | 'session_revoked' | 'permission_changed';
    targetUserId?: string;
    ipAddress?: string;
    detail?: string;
}

export interface DataLifecycleDetails {
    category: 'data_lifecycle';
    operation: 'purged' | 'archived' | 'retention_expired' | 'exported';
    recordCount?: number;
    model?: string;
    reason?: string;
    graceDays?: number;
}

export interface CustomDetails {
    category: 'custom';
    [key: string]: unknown;
}

/**
 * Union of all structured detail payloads.
 */
export type AuditDetails =
    | EntityLifecycleDetails
    | StatusChangeDetails
    | RelationshipDetails
    | AccessDetails
    | DataLifecycleDetails
    | CustomDetails;

// ─── Audit Entry Input ─────────────────────────────────────────────

/**
 * Input shape for constructing an audit entry via the event builder.
 * All fields needed for hash computation must be present.
 */
export interface AuditEntryInput {
    /** Tenant scope */
    tenantId: string;

    /** Actor performing the action */
    actorUserId: string | null;
    actorType: ActorType;

    /** What happened */
    eventType: string;     // e.g., 'MEMBER_ROLE_CHANGED', 'INVITE_CREATED'
    entityType: string;    // e.g., 'TenantMembership', 'TenantInvite'
    entityId: string | null;

    /** When it happened (ISO-8601 UTC) */
    occurredAt: string;    // Canonical: YYYY-MM-DDTHH:mm:ss.SSSZ

    /** Structured detail payload */
    detailsJson: AuditDetails;

    /** Hash of the previous entry in this tenant's chain (null for first entry) */
    previousHash: string | null;

    /** Optional correlation */
    requestId?: string | null;

    /** Schema version (default 1) */
    version?: number;
}

// ─── Computed Output ────────────────────────────────────────────────

/**
 * The result of building an audit entry: Prisma-ready data + computed hash.
 */
export interface AuditEntryOutput {
    /** Data ready for db.auditLog.create({ data: ... }) */
    data: {
        tenantId: string;
        userId: string | null;
        actorType: string;
        entity: string;
        entityId: string;
        action: string;
        details: null;           // legacy field — null for v1+ entries
        detailsJson: unknown;    // validated structured payload
        requestId: string | null;
        previousHash: string | null;
        entryHash: string;
        version: number;
    };
    /** The computed SHA-256 hash for this entry */
    entryHash: string;
}
