-- Sub-phase 5.2c: a webhook was put on hold (owner decision 656): its
-- deliveries only failed for 3 days, at least 20 of them, or its URL was
-- refused, or its project archived. The bell only, to the holders of
-- `integrations.manage`. A bare ADD VALUE, alone in its migration.
ALTER TYPE "NotificationType" ADD VALUE 'WEBHOOK_HELD';
