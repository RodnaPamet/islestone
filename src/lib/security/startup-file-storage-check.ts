/**
 * Sub-phase 4.4a — the production startup checks for files (owner decisions
 * 449 and 450; ADR 0017 "one mode, strict").
 *
 * `src/env.ts` refuses the same configurations at module load; these are the
 * pure functions `src/instrumentation-node.ts` and `scripts/worker.ts` run
 * again, so the rules also hold when `SKIP_ENV_VALIDATION=1` leaks into a
 * runtime container. Islestone-owned, on the pattern of
 * `startup-intake-email-check.ts`.
 */
import type { StartupCheckOutcome } from './startup-encryption-check';
import { fileStorageRefusal } from '../files/storage-config';

/** The storage provider and the scanner (`fileStorageRefusal`). */
export function checkProductionFileStorage(env: Readonly<Record<string, string | undefined>>): StartupCheckOutcome {
    if (env.NODE_ENV !== 'production') return { ok: true };
    if (env.NEXT_TEST_MODE === '1') return { ok: true };
    const refusal = fileStorageRefusal(env);
    return refusal ? { ok: false, reason: refusal } : { ok: true };
}

/** The in-process scanner marks files clean without a check: never in production. */
export function checkProductionFakeScanner(env: Readonly<Record<string, string | undefined>>): StartupCheckOutcome {
    if (env.NODE_ENV !== 'production') return { ok: true };
    if (env.NEXT_TEST_MODE === '1') return { ok: true };
    if (env.FILE_CHECK_FAKE_SCANNER === '1') {
        return { ok: false, reason: 'FILE_CHECK_FAKE_SCANNER=1 is set in production: it marks files clean without a malware check. Remove it from the production environment.' };
    }
    return { ok: true };
}
