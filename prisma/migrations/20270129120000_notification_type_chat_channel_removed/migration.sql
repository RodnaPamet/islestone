-- Sub-phase 5.4b: Slack said Islestone can no longer post to a chat channel
-- (the app left it, it was deleted or archived), or the channel became
-- shared with another organisation. The bell only, to the holders of
-- `integrations.manage`. A bare ADD VALUE, alone in its migration.
ALTER TYPE "NotificationType" ADD VALUE 'CHAT_CHANNEL_REMOVED';
