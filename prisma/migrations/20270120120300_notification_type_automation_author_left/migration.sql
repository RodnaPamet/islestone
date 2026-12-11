-- Sub-phase 5.1a: a member who created automation rules left the workspace
-- (owner decision 631). The rules keep running; one bell names how many,
-- to every ACTIVE holder of `automations.manage` (at most 50). Bell only.
-- A bare ADD VALUE, alone in its migration.
ALTER TYPE "NotificationType" ADD VALUE 'AUTOMATION_AUTHOR_LEFT';
