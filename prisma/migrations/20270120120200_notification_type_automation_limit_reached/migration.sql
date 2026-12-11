-- Sub-phase 5.1a: a workspace's or a rule's execution limit was reached
-- (owner decision 622). Bell only, one an hour per workspace or rule, to
-- every ACTIVE holder of `automations.manage` (at most 50). A bare ADD
-- VALUE, alone in its migration.
ALTER TYPE "NotificationType" ADD VALUE 'AUTOMATION_LIMIT_REACHED';
