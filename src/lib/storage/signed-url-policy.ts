/**
 * How long a presigned download URL lives.
 *
 * A signed URL is a BEARER credential: once minted it works for anyone holding
 * it, is replayable, is visible to intermediaries, and is outside our
 * revocation — quarantining the row it points at does not stop it. Its lifetime
 * is therefore the exposure window for those bytes, and the only lever we have
 * over it is this number.
 *
 * It lives in its own leaf module (no imports, so any layer can read it)
 * because the places that mint a URL and the ones that record the window it
 * opens must agree on it.
 *
 * inflect-compliance #2040 is the cautionary tale: a path passed no
 * `expiresIn` at all and inherited the s3-provider's `?? 3600` fallback —
 * twelve times more generous than its authenticated sibling, by omission
 * rather than decision. Islestone's provider has no fallback: it always signs
 * for this many seconds. Shortening this is always safe; lengthening it needs
 * a reason written here.
 *
 * Copied from inflect-compliance `src/lib/storage/signed-url-policy.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1); the comment's
 * evidence-ledger paragraph is cut (PROVENANCE.md).
 */
export const SIGNED_DOWNLOAD_URL_TTL_SECONDS = 300;
