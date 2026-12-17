-- Sub-phase 5.5a's performance follow-up (owner decision 803; docs/performance.md,
-- "Findings", F4, and "Imports (5.5a)").
--
-- Under row-level security PostgreSQL uses a condition as an index condition
-- only when its function is LEAKPROOF, and an enum's `=` (`enum_eq`) is not
-- (`texteq` is). A chunk's and the dry run's records read names `sourceKind`
-- and `entityKind`, so the unique key was searched on `tenantId` alone and every
-- imported entity of the workspace was read: 289 buffers a read of 100 on a 10k
-- seed, growing with every import. The undo's walk names `entityKind` and takes
-- its rows in id order, so it walked the table's primary key across every
-- workspace's rows. Both indexes are on text columns only; each read keeps its
-- enum conditions as filters on the few rows the index finds.

-- CreateIndex
CREATE INDEX "ImportedEntity_tenantId_sourceWorkspaceId_sourceEntityId_idx" ON "ImportedEntity"("tenantId", "sourceWorkspaceId", "sourceEntityId");

-- CreateIndex
CREATE INDEX "ImportedEntity_tenantId_firstImportId_id_idx" ON "ImportedEntity"("tenantId", "firstImportId", "id");

-- The palette's exact key lookup by a source's key (owner decision 840): `ABC-12`
-- pasted from Jira finds the item it became. Text columns only, for the same
-- reason; the kind and the undo are filters on the rows it finds.

-- CreateIndex
CREATE INDEX "ImportedEntity_tenantId_sourceKey_idx" ON "ImportedEntity"("tenantId", "sourceKey");
