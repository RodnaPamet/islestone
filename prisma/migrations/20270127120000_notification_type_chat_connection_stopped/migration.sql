-- Sub-phase 5.4a: Slack told Islestone the app was uninstalled or its token
-- revoked, so a workspace's chat connection stopped. The bell only, to the
-- holders of `integrations.manage`. A bare ADD VALUE, alone in its migration.
ALTER TYPE "NotificationType" ADD VALUE 'CHAT_CONNECTION_STOPPED';
