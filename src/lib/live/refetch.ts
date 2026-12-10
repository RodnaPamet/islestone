/**
 * Notice-driven reads are marked (sub-phase 4.3b; ADR 0005 §7's second reopen
 * threshold, "notice-driven refetches above half of API reads"; map rule 17).
 *
 * A read the live views make because of a change notice (the rows read, a
 * list asked which ids it holds, a mounted read revalidated) carries this
 * header, and `withApiErrorHandling` counts it in `live.refetches` beside
 * `api.request.count`. The header names nothing and changes no answer: the
 * read is authorised and answered exactly as any other.
 *
 * Client-safe. Written fresh for Islestone.
 */

/** The header a notice-driven read carries (value `1`). */
export const LIVE_REFETCH_HEADER = 'x-islestone-live';

/** How long a marked prefix stays marked: a revalidation starts within this of the mark. */
export const LIVE_REFETCH_MARK_MS = 3_000;
