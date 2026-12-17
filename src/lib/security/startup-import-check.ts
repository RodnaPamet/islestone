/**
 * Sub-phase 5.5b — the production startup check for Jira imports.
 *
 * `src/env.ts` refuses a production configuration that opens Jira imports
 * (`IMPORT_JIRA=1`) without a file store (`STORAGE_PROVIDER`): a Jira import
 * brings its attachments through 4.4's path (owner decision 736), which has
 * nowhere to put them without one. This is the same rule as a pure function,
 * for `src/instrumentation-node.ts` and `scripts/worker.ts`, so it also holds
 * when `SKIP_ENV_VALIDATION=1` leaks into the runtime container. Written
 * fresh for Islestone, on the pattern of `startup-intake-email-check.ts`.
 */
import type { StartupCheckOutcome } from './startup-encryption-check';

export function checkProductionImportSources(env: Readonly<Record<string, string | undefined>>): StartupCheckOutcome {
    if (env.NODE_ENV !== 'production') return { ok: true };
    if (env.NEXT_TEST_MODE === '1') return { ok: true };
    if (env.IMPORT_JIRA !== '1') return { ok: true };
    if (!env.STORAGE_PROVIDER) return { ok: false, reason: 'IMPORT_JIRA=1 but STORAGE_PROVIDER is not set: a Jira import brings its attachments into the file store.' };
    return { ok: true };
}
