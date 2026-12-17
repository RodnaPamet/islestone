-- Sub-phase 5.4d (owner decision 715): your emailed reply to an item was not
-- posted. Bell only, never an email. A bare ADD VALUE, alone in its migration.
ALTER TYPE "NotificationType" ADD VALUE 'EMAIL_COMMENT_NOT_POSTED';
