-- Sub-phase 5.4d's performance follow-up (owner decision 758; docs/performance.md,
-- "Comment by email (5.4d)").
--
-- The sweep's read of a workspace's pending replies ran on the tenant-leading
-- `(tenantId, receivedAt)` index and filtered every settled reply of the last
-- days: 20,013 buffers on a fresh 10k seed (30,000 replies, 1 % pending). The
-- partial index it was given led with `receivedAt` alone, and a status Prisma
-- binds as a parameter cannot prove its predicate, so the planner never used it.
-- The read now names the 'PENDING' literal (`CommentEmailRepository.stalePending`),
-- and the partial index leads with the workspace, so a workspace's pending
-- replies are read on their own. Partial, so Prisma cannot declare it; the
-- drift check does not see it.
DROP INDEX "InboundCommentEmail_pending";
CREATE INDEX "InboundCommentEmail_pending" ON "InboundCommentEmail"("tenantId", "receivedAt") WHERE "status" = 'PENDING';
