/**
 * The bounds of a review step (sub-phase 2.8a), in a module of their own so a
 * page that only validates a step's shape (5.1d's "Add review step" action on
 * the Automations page) does not carry the review rules (`review-steps.ts`,
 * which re-exports them). Pure and client-safe; owner decision 753.
 *
 * Written fresh for Islestone.
 */

/** Bounds the usecases and the request schemas share. */
export const REVIEW_LIMITS = {
    /** Steps in one round. */
    maxSteps: 10,
    /** Members named directly on one step. */
    maxMembersPerStep: 25,
    /** Recipient lists named on one step. */
    maxListsPerStep: 5,
    /** A step's name. */
    stepNameMax: 120,
    /** The working days a step is due after it opens. */
    minDueInWorkingDays: 1,
    maxDueInWorkingDays: 60,
    /** A response's text (decision 157). */
    responseTextMax: 4000,
} as const;
