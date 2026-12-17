/**
 * Comment by email's deployment switch (sub-phase 5.4d; docs/porting/maps/
 * 5.4.md, "The switches and the gate"; the map's rule 1).
 *
 *   EMAIL_COMMENTS=1   open
 *   EMAIL_COMMENTS=0   closed
 *   unset              closed when NODE_ENV is production, open otherwise
 *
 * The same three states as `INTAKE_EMAIL`, and independent of it: it opens
 * comment replies whether or not intake email is open. Closed, a comment email
 * carries neither the comment's text nor a Reply-To and mints no address, the
 * webhook stores nothing for a comment address, and the jobs settle what they
 * find without posting. Production refuses `1` without Resend's values
 * (`src/env.ts`, `startup-intake-email-check.ts`). Server-only.
 */
import { env } from '@/env';

export function isEmailCommentsOpen(): boolean {
    if (env.EMAIL_COMMENTS === '1') return true;
    if (env.EMAIL_COMMENTS === '0') return false;
    return env.NODE_ENV !== 'production';
}
