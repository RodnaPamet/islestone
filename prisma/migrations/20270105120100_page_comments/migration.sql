-- Sub-phase 4.1d: comments on pages (docs/porting/maps/4.1.md, "Comments
-- (decisions 355 and 356; 4.1d)" and "Notifications (decision 364)"; ADR
-- 0015 §7 and §11; ADR 0002 §12 (Comment's two parents); ADR 0006's
-- Comment, Comment anchor, Reply and Resolved rows; owner decisions 355, 356
-- and 364).
--
--   1. `Comment` takes a second parent: `workItemId` nullable, `pageId`
--      added with `(pageId, tenantId)` → `Page`, cascading; exactly one parent
--      by CHECK; `(id, pageId, tenantId)` unique beside the existing
--      `(id, workItemId, tenantId)` (the answer key and the item mention key
--      still name an item's comment, so a page comment can never be an answer).
--   2. Rich text (decision 356): `bodyJson`, the validated item-text document,
--      ENCRYPTED by the application (the manifest), required on a page
--      comment; `body` stays the encrypted plain-text projection.
--   3. An anchor (decision 355): `anchorFrom` and `anchorTo`, two Yjs relative
--      positions in base64, both or neither, on a root page comment only. They
--      hold ids and clocks, never text (a base64 shape, at most 512 characters).
--   4. Replies one level deep: `parentCommentId` → `Comment(id, pageId,
--      tenantId)` (a reply is on its root's page), page comments only, never
--      itself; the trigger `comment_reply_one_level` refuses a reply to a reply.
--   5. Resolved: `resolvedAt` and `resolvedByUserId` (an actor stamp, no FK),
--      both or neither, on a root page comment only.
--   6. `Mention`'s twin comment key `(commentId, pageId, tenantId)` →
--      `Comment(id, pageId, tenantId)`, so a page comment's mention names a
--      comment of its own page. Each key is enforced only when all its
--      columns are set (MATCH SIMPLE), which `Mention_one_parent` makes exact.
--
-- The previous image keeps working: every read it makes of `Comment` names a
-- work item (its list, edit, delete, answer, Activity and search reads), so a
-- page comment never meets its code, and every column it writes is unchanged.
-- One exception, named: the previous image's nightly `search-index-rebuild`
-- walks every live comment, so during the roll it could pick a page comment
-- and fail that workspace's comment pass for one run; the new image's walk
-- reads item comments only (`SearchVectorRepository.staleCommentPage`).

-- ─── 1) Comment: a work item or a page ────────────────────────────

ALTER TABLE "Comment" ALTER COLUMN "workItemId" DROP NOT NULL,
ADD COLUMN "pageId" TEXT,
ADD COLUMN "parentCommentId" TEXT,
ADD COLUMN "bodyJson" TEXT,
ADD COLUMN "anchorFrom" TEXT,
ADD COLUMN "anchorTo" TEXT,
ADD COLUMN "resolvedAt" TIMESTAMP(3),
ADD COLUMN "resolvedByUserId" TEXT;

CREATE UNIQUE INDEX "Comment_id_pageId_tenantId_key" ON "Comment"("id", "pageId", "tenantId");

CREATE INDEX "Comment_tenantId_pageId_createdAt_idx" ON "Comment"("tenantId", "pageId", "createdAt");

CREATE INDEX "Comment_tenantId_parentCommentId_idx" ON "Comment"("tenantId", "parentCommentId");

ALTER TABLE "Comment" ADD CONSTRAINT "Comment_pageId_tenantId_fkey" FOREIGN KEY ("pageId", "tenantId") REFERENCES "Page"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Comment" ADD CONSTRAINT "Comment_parentCommentId_pageId_tenantId_fkey" FOREIGN KEY ("parentCommentId", "pageId", "tenantId") REFERENCES "Comment"("id", "pageId", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Exactly one parent (ADR 0002 §12: a comment is on a work item or a page).
ALTER TABLE "Comment" ADD CONSTRAINT "Comment_one_parent"
    CHECK (("workItemId" IS NULL) <> ("pageId" IS NULL));

-- ─── 2) A page comment is rich text ───────────────────────────────

ALTER TABLE "Comment" ADD CONSTRAINT "Comment_page_rich_text"
    CHECK ("pageId" IS NULL OR "bodyJson" IS NOT NULL);

-- ─── 3) The anchor: two positions, on a root page comment ─────────

ALTER TABLE "Comment" ADD CONSTRAINT "Comment_anchor_pair"
    CHECK (("anchorFrom" IS NULL) = ("anchorTo" IS NULL));
ALTER TABLE "Comment" ADD CONSTRAINT "Comment_anchor_page_root"
    CHECK ("anchorFrom" IS NULL OR ("pageId" IS NOT NULL AND "parentCommentId" IS NULL));
-- Positions only: base64, bounded, so no text can be stored in them.
ALTER TABLE "Comment" ADD CONSTRAINT "Comment_anchor_shape"
    CHECK (
        -- Postgres caps a regex's repetition count at 255, so the length is its own term.
        ("anchorFrom" IS NULL OR ("anchorFrom" ~ '^[A-Za-z0-9+/]+={0,2}$' AND char_length("anchorFrom") <= 512))
        AND ("anchorTo" IS NULL OR ("anchorTo" ~ '^[A-Za-z0-9+/]+={0,2}$' AND char_length("anchorTo") <= 512))
    );

-- ─── 4) Replies: page comments only, one level deep ───────────────

ALTER TABLE "Comment" ADD CONSTRAINT "Comment_reply_page_only"
    CHECK ("parentCommentId" IS NULL OR ("pageId" IS NOT NULL AND "parentCommentId" <> "id"));

-- The reply key (MATCH SIMPLE) holds a reply on its root's page; this holds
-- the root a root: a reply to a reply is refused for every writer.
CREATE OR REPLACE FUNCTION comment_reply_one_level() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF NEW."parentCommentId" IS NOT NULL AND EXISTS (
        SELECT 1 FROM "Comment" p
         WHERE p."tenantId" = NEW."tenantId"
           AND p."id" = NEW."parentCommentId"
           AND p."parentCommentId" IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'COMMENT_REPLY_TO_REPLY: a reply answers a root comment, never another reply'
            USING ERRCODE = 'check_violation';
    END IF;
    -- A comment's place never changes: a root stays a root (so a comment
    -- with replies never becomes a reply) and a reply stays its root's.
    IF TG_OP = 'UPDATE' AND NEW."parentCommentId" IS DISTINCT FROM OLD."parentCommentId" THEN
        RAISE EXCEPTION 'COMMENT_REPLY_TO_REPLY: a comment never moves between conversations'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER comment_reply_one_level
    BEFORE INSERT OR UPDATE OF "parentCommentId" ON "Comment"
    FOR EACH ROW EXECUTE FUNCTION comment_reply_one_level();

-- ─── 5) Resolved: a root page comment ─────────────────────────────

ALTER TABLE "Comment" ADD CONSTRAINT "Comment_resolved_pair"
    CHECK (("resolvedAt" IS NULL) = ("resolvedByUserId" IS NULL));
ALTER TABLE "Comment" ADD CONSTRAINT "Comment_resolved_page_root"
    CHECK ("resolvedAt" IS NULL OR ("pageId" IS NOT NULL AND "parentCommentId" IS NULL));

-- ─── 6) Mention: a page comment's key ─────────────────────────────

ALTER TABLE "Mention" ADD CONSTRAINT "Mention_commentId_pageId_tenantId_fkey" FOREIGN KEY ("commentId", "pageId", "tenantId") REFERENCES "Comment"("id", "pageId", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
