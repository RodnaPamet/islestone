/**
 * Audit Trail — Structured Event Schema (Zod Validation)
 *
 * Zod schemas for validating the canonical `detailsJson` payloads.
 * These schemas enforce the structured event contract and strip
 * unknown keys to ensure deterministic hashing.
 *
 * IMPORTANT: These schemas define the CANONICAL shape of audit payloads.
 * Any change to field names or required fields is a BREAKING CHANGE
 * that invalidates existing hash chains. Bump the `version` field
 * in AuditEntryInput when making breaking changes.
 *
 * @module audit/event-schema
 */
import { z } from 'zod';

/**
 * The automation stamp every entry an automation execution writes carries
 * (sub-phase 5.1a, owner decision 617): `via: 'automation'`, the rule and the
 * execution, ids only. `logEvent` adds it from `ctx.automation`.
 */
const AUTOMATION_STAMP = {
    ruleId: z.string().min(1).optional(),
    executionId: z.string().min(1).optional(),
    /**
     * The API key stamp (sub-phase 5.2a; docs/porting/maps/5.2.md, "Privacy,
     * audit and encryption"): every entry a key's request writes carries
     * `via: 'api_key'` and the key's id, never the key or its hash.
     */
    apiKeyId: z.string().min(1).optional(),
    /**
     * The email reply stamp (sub-phase 5.4d, owner decision 715): a reply by
     * email posted as its member's comment carries `via: 'email'`, the
     * comment address's id and the received reply's id, never an address.
     */
    emailCommentAddressId: z.string().min(1).optional(),
    inboundCommentEmailId: z.string().min(1).optional(),
    /**
     * The chat act stamp (sub-phase 5.4a, decisions 704 and 707): a Slack act
     * run as its linked member carries `via: 'slack'`, the chat connection's
     * id and the linked account's id, never a Slack id or text.
     */
    chatConnectionId: z.string().min(1).optional(),
    chatIdentityId: z.string().min(1).optional(),
};

// ─── Entity Lifecycle ───────────────────────────────────────────────

export const EntityLifecycleSchema = z.object({
    category: z.literal('entity_lifecycle'),
    entityName: z.string().min(1),
    operation: z.enum(['created', 'updated', 'deleted', 'restored', 'purged']),
    changedFields: z.array(z.string()).optional(),
    before: z.record(z.string(), z.unknown()).optional(),
    after: z.record(z.string(), z.unknown()).optional(),
    summary: z.string().optional(),
    /**
     * Where the change came from when not Islestone's own forms: `calendar`, a
     * day moved in a member's calendar and applied as their edit (roadmap
     * 3.3c, owner decision 225), with the calendar's provider; `automation`, an
     * automation rule's execution (5.1a, decision 617), with the rule and the
     * execution; `import`, an import's create, comment or update (5.5a,
     * decision 735), with the import in the entry's metadata.
     */
    via: z.enum(['calendar', 'automation', 'api_key', 'email', 'import', 'slack']).optional(),
    provider: z.enum(['GOOGLE', 'MICROSOFT']).optional(),
    ...AUTOMATION_STAMP,
}).strict();

// ─── Status Change ──────────────────────────────────────────────────

export const StatusChangeSchema = z.object({
    category: z.literal('status_change'),
    entityName: z.string().min(1),
    fromStatus: z.string().nullable(),
    toStatus: z.string().min(1),
    reason: z.string().optional(),
    via: z.enum(['automation', 'api_key', 'email', 'slack']).optional(),
    ...AUTOMATION_STAMP,
}).strict();

// ─── Relationship ───────────────────────────────────────────────────

export const RelationshipSchema = z.object({
    category: z.literal('relationship'),
    operation: z.enum(['linked', 'unlinked']),
    sourceEntity: z.string().min(1),
    sourceId: z.string().min(1),
    targetEntity: z.string().min(1),
    targetId: z.string().min(1),
    relation: z.string().optional(),
    /** `import`: a relation an import wrote from a Jira link (5.5b), the import in the entry's metadata. */
    via: z.enum(['automation', 'api_key', 'email', 'slack', 'import']).optional(),
    ...AUTOMATION_STAMP,
}).strict();

// ─── Access ─────────────────────────────────────────────────────────

export const AccessSchema = z.object({
    category: z.literal('access'),
    operation: z.enum(['login', 'logout', 'session_revoked', 'permission_changed']),
    targetUserId: z.string().optional(),
    ipAddress: z.string().optional(),
    detail: z.string().optional(),
    via: z.enum(['automation', 'api_key', 'email', 'slack']).optional(),
    ...AUTOMATION_STAMP,
}).strict();

// ─── Data Lifecycle ─────────────────────────────────────────────────

export const DataLifecycleSchema = z.object({
    category: z.literal('data_lifecycle'),
    operation: z.enum(['purged', 'archived', 'retention_expired', 'exported']),
    recordCount: z.number().int().nonnegative().optional(),
    model: z.string().optional(),
    reason: z.string().optional(),
    graceDays: z.number().int().positive().optional(),
    via: z.enum(['automation', 'api_key', 'email', 'slack']).optional(),
    ...AUTOMATION_STAMP,
}).strict();

// ─── Custom ─────────────────────────────────────────────────────────
// For domain events that don't fit other categories.
// Allows arbitrary keys but MUST have `category: 'custom'`.

export const CustomSchema = z.object({
    category: z.literal('custom'),
}).passthrough();

// ─── Discriminated Union ────────────────────────────────────────────

/**
 * Canonical audit details schema — a discriminated union on `category`.
 *
 * Usage:
 *   const result = AuditDetailsSchema.safeParse(payload);
 *   if (result.success) { ... }
 */
export const AuditDetailsSchema = z.discriminatedUnion('category', [
    EntityLifecycleSchema,
    StatusChangeSchema,
    RelationshipSchema,
    AccessSchema,
    DataLifecycleSchema,
    CustomSchema,
]);

export type AuditDetailsPayload = z.infer<typeof AuditDetailsSchema>;
