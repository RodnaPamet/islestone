/**
 * Sub-phase 5.4a — the production startup check for Slack.
 *
 * `src/env.ts` refuses a production configuration that opens Slack
 * (`CHAT_SLACK=1`) without the deployment's Slack app (`SLACK_APP_ID`,
 * `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`): without
 * the signing secret no request Slack sends can be verified, without the
 * client pair no workspace can install the app or a member link an account.
 * This is the same rule as a pure function, for `src/instrumentation-node.ts`
 * and `scripts/worker.ts`, so it also holds when `SKIP_ENV_VALIDATION=1`
 * leaks into the runtime container. Islestone-owned, on the pattern of
 * `startup-intake-email-check.ts`.
 */
import type { StartupCheckOutcome } from './startup-encryption-check';

export const SLACK_APP_VALUES = ['SLACK_APP_ID', 'SLACK_CLIENT_ID', 'SLACK_CLIENT_SECRET', 'SLACK_SIGNING_SECRET'] as const;

export function checkProductionSlack(env: Readonly<Record<string, string | undefined>>): StartupCheckOutcome {
    if (env.NODE_ENV !== 'production') return { ok: true };
    if (env.NEXT_TEST_MODE === '1') return { ok: true };
    if (env.CHAT_SLACK !== '1') return { ok: true };
    const missing = SLACK_APP_VALUES.filter((key) => !env[key]);
    if (missing.length > 0) {
        return { ok: false, reason: `CHAT_SLACK=1 but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set: the deployment's Slack app is incomplete.` };
    }
    return { ok: true };
}
