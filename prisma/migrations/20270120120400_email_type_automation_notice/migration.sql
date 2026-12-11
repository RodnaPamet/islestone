-- Sub-phase 5.1a: an automation notice mailed at once when a person's
-- preference says so (owner decision 624). A bare ADD VALUE, alone in its
-- migration. The email carries the rule's words and the item's key and
-- title, never a description or a comment.
ALTER TYPE "EmailNotificationType" ADD VALUE 'AUTOMATION_NOTICE';
