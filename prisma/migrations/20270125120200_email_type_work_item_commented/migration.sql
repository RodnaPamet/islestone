-- Sub-phase 5.4d (owner decision 714): the "Comments on items you watch"
-- email, carrying the comment's text and the recipient's comment address as
-- Reply-To. A bare ADD VALUE, alone in its migration.
--
-- Its writer ships in the same release; it mails nobody until a member opts
-- in (the type's email is OFF by default), and it carries a Reply-To only
-- while an operator opens comment replies (`EMAIL_COMMENTS`, closed in
-- production by default).
ALTER TYPE "EmailNotificationType" ADD VALUE 'WORK_ITEM_COMMENTED';
