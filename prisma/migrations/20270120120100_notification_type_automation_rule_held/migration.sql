-- Sub-phase 5.1a: an automation rule was put on hold (owner decision 623:
-- ten failures in a row; its project archived; a target it names gone).
-- Bell only, to every ACTIVE holder of `automations.manage` (at most 50).
-- A bare ADD VALUE, alone in its migration.
ALTER TYPE "NotificationType" ADD VALUE 'AUTOMATION_RULE_HELD';
