/**
 * Slack's deployment switch (sub-phase 5.4a; ADR 0022; the map's "The
 * switches and the gate").
 *
 *   CHAT_SLACK=1   open
 *   CHAT_SLACK=0   closed
 *   unset          closed when NODE_ENV is production, open otherwise
 *
 * The `CALENDAR_SYNC` and `INTAKE_EMAIL` shape. Closed, every Slack route,
 * receiver and callback answers 404 before anything is read, and the chat
 * jobs do nothing. `isSlackConfigured` says whether the deployment's Slack
 * app is complete: an open switch without it offers nothing (production
 * refuses that pairing at startup). Server-only.
 */
import { env } from '@/env';

export function isSlackOpen(): boolean {
    if (env.CHAT_SLACK === '1') return true;
    if (env.CHAT_SLACK === '0') return false;
    return env.NODE_ENV !== 'production';
}

/** Whether the deployment's Slack app (its id, client pair and signing secret) is configured. */
export function isSlackConfigured(): boolean {
    return Boolean(env.SLACK_APP_ID && env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && env.SLACK_SIGNING_SECRET);
}

/** Open and configured: what every Slack surface asks before it offers or answers anything. */
export function isSlackAvailable(): boolean {
    return isSlackOpen() && isSlackConfigured();
}
