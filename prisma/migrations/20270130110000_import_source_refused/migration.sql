-- Sub-phase 5.5b: Jira Cloud imports (docs/porting/maps/5.5.md, "Receiving
-- from the sources"; docs/imports.md, "Connected sources").
--
-- A source whose credential the source refused (a 401, a 403 or Jira's
-- `X-Seraph-LoginReason: AUTHENTICATED_FAILED`) is marked: the import that
-- met the refusal stops `FAILED` `SOURCE_REFUSED`, and Settings → Import says
-- the source needs a new token. Connecting the same site again with a new
-- token clears the mark. The column is a time, never the refusal's body.
ALTER TABLE "ImportSource" ADD COLUMN "refusedAt" TIMESTAMP(3);
