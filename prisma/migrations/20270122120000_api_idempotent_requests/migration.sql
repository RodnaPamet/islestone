-- Sub-phase 5.2b: idempotent requests (docs/porting/maps/5.2.md, "Shapes"
-- and "The model"; ADR 0020; owner decision 643).
--
-- `ApiIdempotentRequest`: one POST to the public API made with an
-- `Idempotency-Key` header, kept 24 hours per API key. The same key and body
-- replay the first answer, a different body is 422, one still in flight 409.
-- Neither the header's value nor the request's body is stored: their hex
-- SHA-256s are. The answer's JSON is encrypted (the manifest), written once
-- when the request succeeds; an answer that is not a success deletes the row,
-- so the request may be tried again. The hourly `api-idempotency-purge`
-- deletes rows past their expiry.
--
-- A tenant table: a tenant-leading unique index and the purge's index, the
-- four row-level-security policies with FORCE, and its own grants (DELETE
-- included: a row is released or purged). It goes with its key's and its
-- workspace's cascade. The previous image never reads it.

-- ─── 1) Prisma's DDL ─────────────────────────────────────────────
CREATE TABLE "ApiIdempotentRequest" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "apiKeyId" TEXT NOT NULL,
    "idempotencyKeyHash" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "httpStatus" INTEGER,
    "responseBodyEncrypted" TEXT,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApiIdempotentRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ApiIdempotentRequest_tenantId_expiresAt_idx" ON "ApiIdempotentRequest"("tenantId", "expiresAt");
CREATE UNIQUE INDEX "ApiIdempotentRequest_tenantId_apiKeyId_idempotencyKeyHash_key" ON "ApiIdempotentRequest"("tenantId", "apiKeyId", "idempotencyKeyHash");

ALTER TABLE "ApiIdempotentRequest" ADD CONSTRAINT "ApiIdempotentRequest_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ApiIdempotentRequest" ADD CONSTRAINT "ApiIdempotentRequest_apiKeyId_tenantId_fkey" FOREIGN KEY ("apiKeyId", "tenantId") REFERENCES "TenantApiKey"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2) What Prisma cannot declare ────────────────────────────────

-- Both hashes are 64 hex characters: nothing the caller sent is stored as it was.
ALTER TABLE "ApiIdempotentRequest" ADD CONSTRAINT "ApiIdempotentRequest_hash_shape"
    CHECK ("idempotencyKeyHash" ~ '^[0-9a-f]{64}$' AND "requestHash" ~ '^[0-9a-f]{64}$');

-- An answer is its time, its status and its encrypted body, together or not
-- at all; a stored answer is a success (2xx) and a ciphertext.
ALTER TABLE "ApiIdempotentRequest" ADD CONSTRAINT "ApiIdempotentRequest_answer_whole"
    CHECK (("completedAt" IS NULL) = ("httpStatus" IS NULL) AND ("completedAt" IS NULL) = ("responseBodyEncrypted" IS NULL));
ALTER TABLE "ApiIdempotentRequest" ADD CONSTRAINT "ApiIdempotentRequest_answer_shape"
    CHECK (("httpStatus" IS NULL OR "httpStatus" BETWEEN 200 AND 299)
        AND ("responseBodyEncrypted" IS NULL OR "responseBodyEncrypted" ~ '^v[12]:'));

-- Kept 24 hours (decision 643): the expiry after creation and at most a day later.
ALTER TABLE "ApiIdempotentRequest" ADD CONSTRAINT "ApiIdempotentRequest_expiry_window"
    CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + INTERVAL '24 hours');

-- ─── 3) Grants and row-level security ─────────────────────────────
GRANT SELECT, INSERT, UPDATE, DELETE ON "ApiIdempotentRequest" TO app_user;

ALTER TABLE "ApiIdempotentRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ApiIdempotentRequest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ApiIdempotentRequest"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ApiIdempotentRequest"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ApiIdempotentRequest"
    USING (current_setting('role') != 'app_user');
