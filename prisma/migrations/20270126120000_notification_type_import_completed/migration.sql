-- Sub-phase 5.5a: an import you started or last resumed completed (owner
-- decision 734: the one bell an import rings). Bell only. A bare ADD VALUE,
-- alone in its migration.
ALTER TYPE "NotificationType" ADD VALUE 'IMPORT_COMPLETED';
