-- Sub-phase 4.6b: the equipment library (owner decision 413;
-- docs/porting/maps/4.6.md, "Where properties live (decision 413)" and
-- "Rules no decision names (4.6b, as built)"; docs/electrical.md, "The
-- equipment library").
--
-- `ElectricalEquipment`: a workspace's equipment, each entry a kind of the
-- electrical spec (`EQUIPMENT_KINDS` in src/lib/electrical/spec.ts), a
-- manufacturer and a model (plaintext, as titles are) and the kind's values as
-- one JSON object, validated by the spec on every write, and an optional
-- remark (owner decision 567: encrypted by the field manifest, so CHECKed to a
-- ciphertext shape). Picking an entry COPIES its values onto a symbol, so no
-- drawing refers to this table for a value and an entry is deleted for good
-- (app_user holds DELETE). The CHECKs hold the kind to the spec's list, the
-- names to 1 to 120 characters, the values to an object, the remark to a
-- ciphertext and the version positive. The names are unique per kind without
-- regard to case (owner decision 568): a unique index on their lower() forms,
-- which Prisma cannot declare (the schema declares the plain
-- ("tenantId", "kind") index beside it).

-- CreateTable
CREATE TABLE "ElectricalEquipment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "manufacturer" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "valuesJson" JSONB NOT NULL,
    "remark" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ElectricalEquipment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ElectricalEquipment_tenantId_kind_idx" ON "ElectricalEquipment"("tenantId", "kind");

-- Decision 568: manufacturer and model unique per kind and workspace, ignoring case.
CREATE UNIQUE INDEX "ElectricalEquipment_names_unique" ON "ElectricalEquipment"("tenantId", "kind", lower("manufacturer"), lower("model"));

-- AddForeignKey
ALTER TABLE "ElectricalEquipment" ADD CONSTRAINT "ElectricalEquipment_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ElectricalEquipment" ADD CONSTRAINT "ElectricalEquipment_kind_known" CHECK ("kind" IN (
    'pv-module', 'optimiser', 'combiner-box', 'inverter', 'hybrid-inverter', 'charge-controller',
    'battery', 'meter', 'monitoring-device', 'generator', 'ev-charger'
));
ALTER TABLE "ElectricalEquipment" ADD CONSTRAINT "ElectricalEquipment_names_length" CHECK (
    char_length("manufacturer") BETWEEN 1 AND 120 AND char_length("model") BETWEEN 1 AND 120
);
ALTER TABLE "ElectricalEquipment" ADD CONSTRAINT "ElectricalEquipment_values_object" CHECK (jsonb_typeof("valuesJson") = 'object');
ALTER TABLE "ElectricalEquipment" ADD CONSTRAINT "ElectricalEquipment_remark_ciphertext" CHECK ("remark" IS NULL OR "remark" ~ '^v[12]:');
ALTER TABLE "ElectricalEquipment" ADD CONSTRAINT "ElectricalEquipment_version_positive" CHECK ("version" >= 1);

GRANT SELECT, INSERT, UPDATE, DELETE ON "ElectricalEquipment" TO app_user;

ALTER TABLE "ElectricalEquipment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ElectricalEquipment" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ElectricalEquipment"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ElectricalEquipment"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ElectricalEquipment"
    USING (current_setting('role') != 'app_user');
