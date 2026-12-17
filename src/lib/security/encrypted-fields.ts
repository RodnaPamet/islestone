/**
 * # The encrypted field manifest (field encryption, sub-phase 1.5)
 *
 * Copied in part from inflect-compliance `src/lib/security/encrypted-fields.ts`
 * at 5528464fc54a8681956f3b9ce23ca9c075f0420e: the helpers verbatim, the
 * manifest cut to Islestone's one entry, the header kept where it is about
 * the mechanism. See docs/encryption.md.
 *
 * Lists the business-content fields that the Prisma encryption extension
 * (`src/lib/db/encryption-middleware.ts`) encrypts at rest. The manifest
 * drives encrypt-on-write and decrypt-on-read; no other code path should
 * consult these columns without going through the extension.
 *
 * **Enforcement — this manifest is opt-OUT, not opt-in-by-memory.**
 * `tests/guards/encryption-manifest-coverage.test.ts` scans the live Prisma
 * schema and fails CI if any tenant-scoped `String` column whose NAME looks
 * sensitive (note / comment / description / summary / … — see the guard's
 * `SENSITIVITY_HEURISTIC`) is neither listed here NOR justified in that
 * guard's `NOT_SENSITIVE` allowlist with a written reason. A new sensitive
 * column cannot silently ship plaintext: its author encrypts it here or
 * records why it stays plaintext.
 *
 * Pattern: **in-place encryption**. Unlike the PII extension
 * (`src/lib/security/pii-middleware.ts`), which keeps a lookup hash beside
 * the ciphertext, a business-content field is encrypted into the column that
 * would otherwise hold its plaintext.
 *
 *   - No schema change is needed to encrypt a field.
 *   - Detection is idempotent: every ciphertext begins with a version prefix
 *     (`v1:` under the global KEK, `v2:` under the workspace's DEK; see
 *     `encryption.ts`). The extension checks `isEncryptedValue()` before both
 *     encrypt and decrypt, so double encryption and plaintext rows are safe.
 *
 * **Fields DELIBERATELY NOT in this manifest:**
 *   - PII fields (`User.email`, `User.name`) — handled by `pii-middleware.ts`,
 *     which also keeps the lookup hash.
 *   - Operational keys (status, category, priority, FKs, dates) —
 *     load-bearing for filters, joins and indexes.
 *   - Fields a repository searches with `contains`/`startsWith`/`orderBy`:
 *     an encrypted column cannot be searched (ADR 0002, section 11: search
 *     covers titles, keys and unencrypted fields until a search ADR decides).
 *   - `AuditLog.*` — the append-only hash-chained trail. Encrypting it would
 *     break `entryHash` integrity, and an investigation needs plaintext.
 *
 * **Sub-phases 2.2, 5.1 and 6.x add their own entries** (work-item and
 * comment bodies, automation rules, agent runs).
 */

/**
 * Map from Prisma model name → list of string fields to encrypt.
 * Field names match the Prisma schema exactly.
 *
 * Adding a new field requires:
 *   1. Append to the list here.
 *   2. Verify it's not used in a `contains` / `startsWith` /
 *      `orderBy` in any repository. If it is, either move the
 *      repository off the search (preferred) or skip this field
 *      (record the skip in the guard's `NOT_SENSITIVE` allowlist).
 *   3. Extend the encryption-extension tests with a write-then-read
 *      round trip for the new field.
 *   4. Backfill existing rows in a follow-up migration before the next
 *      tenant writes to the column.
 *
 * A future integration connection's credentials (5.x) do NOT belong in a
 * manifest-managed column holding public configuration: they go in an
 * explicit encrypted secret field, written with `encryptField` and decrypted
 * at the read, so the public half stays renderable.
 */
export const ENCRYPTED_FIELDS: Readonly<Record<string, readonly string[]>> = {
    // The audit stream's HMAC secret (src/app-layer/events/audit-stream.ts).
    // Never rendered and never searched; encrypted because a leaked secret
    // lets anyone forge the workspace's SIEM deliveries.
    TenantSecuritySettings: ['auditStreamSecretEncrypted'],
    // Work items and comments (sub-phase 2.2, ADR 0002 §11). Copied from
    // inflect-compliance `src/lib/security/encrypted-fields.ts` lines 292–296
    // at 5528464fc54a8681956f3b9ce23ca9c075f0420e (`Task: ['description',
    // 'resolution']` → `WorkItem: ['description']`, `TaskComment: ['body']` →
    // `Comment: ['body']`). The repository searches `title` and the key
    // number, never the description, so `description` is safe to encrypt;
    // `title` stays plaintext (searched, shown in notifications, quoted in
    // commit messages). Both are sanitised before they are stored.
    // Sub-phase 4.1g (decisions 340 and 369): the description's item-text
    // document beside its plain-text projection, both encrypted.
    WorkItem: ['description', 'descriptionJson'],
    // Sub-phase 4.1d (decision 356): a page comment's rich-text document, and
    // from 4.1g an item comment's; `body` holds its plain-text projection,
    // encrypted the same.
    Comment: ['body', 'bodyJson'],
    // Templates (sub-phase 2.5c, owner decision 73). An item template's
    // description is the same kind of text as an item's, so it is encrypted
    // the same way; a project template's whole content (fields, milestones,
    // item templates with their descriptions, starter items) is one JSON
    // document, encrypted as one value. Names and titles stay plaintext.
    // Both are sanitised before they are stored.
    // From 4.1g (decision 371) the item template's description is an
    // item-text document too (`descriptionJson`), beside its projection.
    WorkItemTemplate: ['description', 'descriptionJson'],
    ProjectTemplate: ['contentJson'],
    // Intake requests (sub-phase 2.6a, owner decision 96): the request's text,
    // the form's answers (JSON text, each answer sanitised) and both notes.
    // Never searched; sanitised before they are stored. The title stays
    // plaintext, like a work item's.
    IntakeRequest: ['body', 'answersJson', 'declineExplanation', 'internalRemark'],
    // A follow-up email's text (sub-phase 2.6c, decision 96), sanitised before
    // it is stored.
    IntakeFollowUp: ['body'],
    // A reviewer's response text (sub-phase 2.8a, owner decision 157):
    // required to Return, sanitised before it is stored, never searched and
    // never mentions. Its write-once trigger admits the rotations' re-wrap.
    WorkItemReviewer: ['responseText'],
    // Goals and initiatives (sub-phase 3.2, docs/porting/maps/3.2.md): the
    // description is business content like an item's, sanitised before it is
    // stored, never audited and never search-indexed (ADR 0008). Titles and
    // names stay plaintext (breadcrumbs, the roadmap, notifications).
    Goal: ['description'],
    Initiative: ['description'],
    // Page content (sub-phase 4.1; ADR 0015 §3; owner decisions 345 and 346):
    // the encoded Yjs state as base64 text, and its ProseMirror JSON and text
    // projections, under the workspace's DEK so both key rotations re-wrap
    // them. Written only by the collaboration server's store path (4.1b); a
    // page's create writes the row empty. Titles stay plaintext.
    PageContent: ['state', 'contentJson', 'plainText'],
    // Page versions (sub-phase 4.1e; owner decision 348): the page's
    // ProseMirror JSON at one moment, written by the store path alone, under
    // the workspace's DEK so both key rotations re-wrap it (the write-once
    // trigger admits only that re-wrap). A saved version's name stays
    // plaintext: a label, sanitised, never audited. Since 4.2d a canvas
    // version also keeps the canvas's Yjs state (decision 395), re-wrapped
    // the same way.
    PageVersion: ['contentJson', 'state'],
    // Calendar sync (roadmap 3.3b, owner decision 238; ADR 0011 §7): a member's
    // OAuth token pair and its expiry, as one JSON blob, under the workspace's
    // DEK so both key rotations re-encrypt it. A secret, never rendered,
    // searched, logged or audited; NULL once revoked or torn down.
    CalendarConnection: ['tokenEncrypted'],
    // Time entries (sub-phase 3.4b; ADR 0012; docs/porting/maps/3.4.md,
    // "Privacy, audit and encryption"): what a person says they did, sanitised
    // before it is stored, never audited, logged or search-indexed (ADR 0008).
    // Minutes, dates and the billable flag stay plaintext (totals sum them).
    TimeEntry: ['description'],
    // Timesheets (sub-phase 3.4c; owner decision 270): why a week was returned
    // or reopened, written by an approver for the person; sanitised, never
    // audited, logged or notified. The admitted re-wrap is the key sweeps'.
    Timesheet: ['returnExplanation'],
    // Time off (sub-phase 3.5a; ADR 0013 §3; docs/porting/maps/3.5.md, "The
    // type, held apart"; owner decisions 287 and 303): VACATION, SICK or OTHER,
    // padded to one width by TimeOffRepository before it reaches this layer so
    // every ciphertext has the same length. "Sick" is health data: never
    // audited, logged, indexed, searched or notified, and CHECKed to a
    // ciphertext shape. Dates and minutes stay plaintext (capacity sums them).
    TimeOff: ['type'],
    // Files (sub-phase 4.4a; ADR 0017; docs/porting/maps/4.4.md, "Encryption"
    // and "PII"): a file's name can name a person ("passport-ivan-petrov.pdf"),
    // so it is encrypted, sanitised, CHECKed to a ciphertext shape, and never
    // in a log line, an audit entry, a notice, an email or a storage key. An
    // Owner's reason for allowing a held file (decisions 462 and 463, 4.4b)
    // likewise. The bytes are not encrypted by the app (decision 451).
    StoredFile: ['fileName', 'allowReason'],
    FileUpload: ['fileName'],
    // Checklists (sub-phase 4.5a; ADR 0018; docs/porting/maps/4.5.md,
    // "Encryption"): a version's description and a check's guidance are
    // free text an author writes about how to verify something, and can name
    // people or places; sanitised, never audited, logged or search-indexed
    // (decision 477). Names and titles stay plaintext, like work-item titles.
    // The version tables are write-once (`checklist_version_frozen`), which
    // admits exactly the key rotations' re-wrap of these two columns.
    ChecklistVersion: ['description'],
    ChecklistCheck: ['guidance'],
    // Sub-phase 4.5b: a record's cancel reason and a check result's
    // remark. Their triggers (`checklist_record_frozen`,
    // `check_result_frozen`) admit exactly the key rotations' re-wrap.
    ChecklistRecord: ['cancelReason'],
    CheckResult: ['remark'],
    // Electrical design (sub-phase 4.6b; owner decision 567): an equipment
    // library entry's remark, free text about a product that can name a
    // supplier contact or a site; sanitised, never copied onto a drawing,
    // audited, logged or search-indexed, and CHECKed to a ciphertext shape.
    // The manufacturer and model stay plaintext (decision 413), like titles.
    ElectricalEquipment: ['remark'],
    // Automation rules (sub-phase 5.1a; docs/porting/maps/5.1.md, "Privacy,
    // audit and encryption"): the action's configuration as one JSON
    // document, as a project template's content, because a notice's words
    // and a comment's body live in it; sanitised before it is serialised,
    // never audited, logged or returned to a reader without `automations.view`,
    // and CHECKed to a ciphertext shape. The rule's name and description stay
    // plaintext (they are listed and searched by nobody).
    AutomationRule: ['actionConfigJson'],
    // Idempotent requests (sub-phase 5.2b; docs/porting/maps/5.2.md, "Privacy,
    // audit and encryption"; owner decision 643): the first answer to a POST
    // made with an `Idempotency-Key`, kept 24 hours to be replayed. It holds
    // what the answer held (a work item's title and description, a comment's
    // body), so it is encrypted, CHECKed to a ciphertext shape, never logged
    // or audited, and purged after its expiry.
    ApiIdempotentRequest: ['responseBodyEncrypted'],
    // Webhooks (sub-phase 5.2c; docs/porting/maps/5.2.md, "Privacy, audit and
    // encryption"; owner decisions 653 to 655): the URL (its query may hold a
    // receiver's secret), the signing secret and the secret before the last
    // "Replace secret". Each CHECKed to a ciphertext shape; the host is
    // plaintext, for display. A secret is answered only at creation and
    // replacement.
    Webhook: ['urlEncrypted', 'signingSecretEncrypted', 'previousSigningSecretEncrypted'],
    // A delivery's payload (decision 654): it holds a work item's title, the
    // name of its status and its project's key, read under the webhook's
    // scope when the delivery is built, kept for the log's 30 days so "Send
    // again" sends the same bytes, never logged or audited.
    WebhookDelivery: ['payloadJson'],
    // Sub-phase 5.5a: imports (docs/imports.md, "Privacy"; owner decisions
    // 722, 728, 730 and 731). A source's credential, an import's scope and
    // mapping, the staged copy (the source's data as read), an item's
    // imported changes and a source person's name.
    ImportSource: ['credentialEncrypted'],
    WorkImport: ['scopeEncrypted', 'mappingEncrypted'],
    ImportStagedEntity: ['payloadEncrypted'],
    ImportedChange: ['changeEncrypted'],
    ImportPersonMatch: ['displayNameEncrypted'],
    // Chat connections (sub-phase 5.4a; docs/porting/maps/5.4.md, "Privacy,
    // audit and encryption"; owner decisions 700 and 701): the Slack bot token,
    // a long-lived secret never rendered, logged or audited, NULL once Slack
    // says the app was removed; and the Slack workspace's name as Slack gave it
    // at install, shown in Settings → Chat. Both CHECKed to a ciphertext shape
    // (migration 20270127120100_chat), both re-wrapped by the key rotations.
    ChatConnection: ['nameEncrypted', 'tokenEncrypted'],
    // Chat channels (sub-phase 5.4b; the map's "Privacy, audit and
    // encryption"): the Slack channel's name as Slack gave it when a member
    // added the channel, shown in Settings → Chat and the rule builder, never
    // logged or audited. CHECKed to a ciphertext shape (migration
    // 20270129120100_chat_channels), re-wrapped by the key rotations.
    ChatChannel: ['nameEncrypted'],
} as const;

/** Set of model names with at least one encrypted field. Fast-path check. */
export const ENCRYPTED_MODELS: ReadonlySet<string> = new Set(
    Object.keys(ENCRYPTED_FIELDS),
);

/**
 * Union of every encrypted field name across every model in the
 * manifest. Used by the middleware's fan-out path to short-circuit
 * node traversal: if a node has no keys that intersect this set, it
 * contains no encrypted fields and we can skip the per-model
 * iteration entirely.
 *
 * Correctness note: as the manifest grows, models will share field
 * names (`body` on a work item and a comment, say). The fan-out path does
 * NOT distinguish which model a nested node belongs to — it relies on the
 * flat set to gate whether decryption is even possible on this node. The
 * per-value `isEncryptedValue()` gate then decides whether to actually
 * decrypt. A plaintext field that shares a name with an encrypted field on
 * another model is safe: it has no `v1:`/`v2:` prefix, so the decrypt is
 * skipped.
 */
export const ALL_ENCRYPTED_FIELD_NAMES: ReadonlySet<string> = new Set(
    Object.values(ENCRYPTED_FIELDS).flat(),
);

/**
 * Fast check: does this node contain any key that could possibly be
 * an encrypted field? Used by the middleware to skip the traversal
 * entirely when a node (or nested included relation) has no
 * manifest-visible fields.
 */
export function nodeHasAnyEncryptedFieldKey(
    node: Record<string, unknown>,
): boolean {
    for (const key of Object.keys(node)) {
        if (ALL_ENCRYPTED_FIELD_NAMES.has(key)) return true;
    }
    return false;
}

/**
 * Returns the encrypted-field list for a model, or `undefined` if
 * the model has no encrypted fields. Callers MUST NOT mutate the
 * returned array.
 */
export function getEncryptedFields(
    modelName: string | undefined,
): readonly string[] | undefined {
    if (!modelName) return undefined;
    return ENCRYPTED_FIELDS[modelName];
}

/** Predicate — is this model in the manifest? */
export function isEncryptedModel(modelName: string | undefined): boolean {
    return modelName !== undefined && ENCRYPTED_MODELS.has(modelName);
}
