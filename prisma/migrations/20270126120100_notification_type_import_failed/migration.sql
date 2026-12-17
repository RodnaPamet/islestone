-- Sub-phase 5.5a: an import you started or last resumed failed, with its
-- code. Bell only. A bare ADD VALUE, alone in its migration.
ALTER TYPE "NotificationType" ADD VALUE 'IMPORT_FAILED';
