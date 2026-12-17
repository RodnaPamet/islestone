/**
 * Slack's request signature, verified by hand (sub-phase 5.4a; the map's
 * "Receiving" step 3 and rule 18; decision 698).
 *
 * Every request Slack sends (an event, an interaction, a slash command, an
 * options load) carries `X-Slack-Request-Timestamp` and `X-Slack-Signature`.
 * The signature is `v0=` and the lower-case hex of HMAC-SHA256 over
 * `v0:<timestamp>:<raw body>` under the app's signing secret (Slack's
 * receivers in `@slack/bolt` and the Chat SDK's `adapter-slack` compute the
 * same base string; pattern only, no code copied).
 *
 * One spelling verifies (H2f's rule): the timestamp is a whole number of
 * seconds within 300 of now, written without a sign, leading zeros or a
 * fraction; the signature is exactly `v0=` and 64 lower-case hex digits,
 * compared as text in constant time. Upper case, a missing prefix, extra
 * characters, a SHA-1 length or a stale timestamp are refused before any
 * comparison. Nothing of the request reaches the refusal but its reason.
 *
 * Pure and server-only (node:crypto). Written fresh for Islestone.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Slack's window: five minutes either side. */
export const SLACK_TIMESTAMP_TOLERANCE_SECONDS = 300;

const TIMESTAMP = /^[1-9][0-9]{0,11}$/;
const SIGNATURE = /^v0=[0-9a-f]{64}$/;

export type SlackSignatureRefusal = 'NO_SECRET' | 'TIMESTAMP_MISSING' | 'TIMESTAMP_MALFORMED' | 'TIMESTAMP_STALE' | 'SIGNATURE_MISSING' | 'SIGNATURE_MALFORMED' | 'SIGNATURE_MISMATCH';

export type SlackSignatureCheck = { ok: true; timestamp: number } | { ok: false; reason: SlackSignatureRefusal };

/** The signature Slack would send for `rawBody` at `timestamp` (used by tests and the fake Slack). */
export function slackSignatureOf(secret: string, timestamp: number | string, rawBody: string): string {
    return `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`, 'utf8').digest('hex')}`;
}

export function verifySlackSignature(input: {
    secret: string | undefined;
    timestamp: string | null;
    signature: string | null;
    rawBody: string;
    nowSeconds?: number;
}): SlackSignatureCheck {
    if (!input.secret) return { ok: false, reason: 'NO_SECRET' };
    if (input.timestamp === null) return { ok: false, reason: 'TIMESTAMP_MISSING' };
    if (!TIMESTAMP.test(input.timestamp)) return { ok: false, reason: 'TIMESTAMP_MALFORMED' };
    const timestamp = Number(input.timestamp);
    const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - timestamp) > SLACK_TIMESTAMP_TOLERANCE_SECONDS) return { ok: false, reason: 'TIMESTAMP_STALE' };
    if (input.signature === null) return { ok: false, reason: 'SIGNATURE_MISSING' };
    if (!SIGNATURE.test(input.signature)) return { ok: false, reason: 'SIGNATURE_MALFORMED' };
    const expected = Buffer.from(slackSignatureOf(input.secret, input.timestamp, input.rawBody), 'utf8');
    const given = Buffer.from(input.signature, 'utf8');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'SIGNATURE_MISMATCH' };
    return { ok: true, timestamp };
}
