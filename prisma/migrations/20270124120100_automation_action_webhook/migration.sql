-- Sub-phase 5.1d: the "Call webhook" action (decision 659). A bare ADD VALUE, alone in its
-- migration.
ALTER TYPE "AutomationActionType" ADD VALUE 'WEBHOOK';
