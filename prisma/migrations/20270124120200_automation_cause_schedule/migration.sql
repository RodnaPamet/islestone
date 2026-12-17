-- Sub-phase 5.1d: an execution of a date trigger from the daily date sweep (decision 620). A bare ADD VALUE, alone in its
-- migration.
ALTER TYPE "AutomationExecutionCause" ADD VALUE 'SCHEDULE';
