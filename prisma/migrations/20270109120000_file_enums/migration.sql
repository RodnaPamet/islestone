-- Sub-phase 4.4a: files, storage and the check (docs/porting/maps/4.4.md, "The
-- model (4.4a)"; ADR 0017; owner decisions 448 to 465). The five enums are
-- created in a migration of their own, before the tables that use them (the
-- next migration), so each lands on its own boundary
-- (tests/guards/migration-enum-isolation.test.ts).

-- CreateEnum
CREATE TYPE "StorageProvider" AS ENUM ('LOCAL', 'S3');

-- CreateEnum
CREATE TYPE "FileCheck" AS ENUM ('PENDING', 'CLEAN', 'QUARANTINED', 'UNCHECKED');

-- CreateEnum
CREATE TYPE "AttachmentParent" AS ENUM ('WORK_ITEM', 'COMMENT', 'PAGE', 'INTAKE_REQUEST');

-- CreateEnum
CREATE TYPE "AttachmentPlacement" AS ENUM ('LISTED', 'EMBEDDED');

-- CreateEnum
CREATE TYPE "FileUploadFailure" AS ENUM ('TOO_LARGE', 'LIMIT_REACHED', 'TYPE_REFUSED', 'PARENT_GONE', 'QUARANTINED', 'UNCHECKED');
