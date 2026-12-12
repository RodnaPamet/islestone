-- Sub-phase 5.2a: one of your API keys expires in 7 days (owner decision 649:
-- only a key that has an expiry is reminded). The bell, and the daily digest
-- by preference. A bare ADD VALUE, alone in its migration.
ALTER TYPE "NotificationType" ADD VALUE 'API_KEY_EXPIRING';
