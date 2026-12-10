/**
 * The local provider's download link (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Downloads and previews" and H4's "Signed URLs expire"; owner decision
 * 460). The local provider has no presigner, so a download is a 302 to the
 * app's own token route, whose token is an HMAC bound to the workspace, the
 * attachment and the person, valid for `SIGNED_DOWNLOAD_URL_TTL_SECONDS`
 * (300). The token route re-reads the session and checks the person is the
 * one the token names: a leaked link is useless to anyone else.
 *
 *   token = base64url(issuedAtSeconds) "." base64url(HMAC-SHA256(
 *           deriveSubkey('islestone-file-download-v1'),
 *           tenantId | attachmentId | userId | issuedAtSeconds))
 *
 * Written fresh for Islestone; the shape follows the intake form token
 * (`src/lib/intake/public/form-token.ts`).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { deriveSubkey } from '@/lib/security/encryption';
import { SIGNED_DOWNLOAD_URL_TTL_SECONDS } from '@/lib/storage/signed-url-policy';

const PURPOSE = 'islestone-file-download-v1';

export interface DownloadTokenSubject {
    tenantId: string;
    attachmentId: string;
    userId: string;
}

function mac(subject: DownloadTokenSubject, issuedAt: number): Buffer {
    return createHmac('sha256', deriveSubkey(PURPOSE)).update(`${subject.tenantId}|${subject.attachmentId}|${subject.userId}|${issuedAt}`).digest();
}

export function createDownloadToken(subject: DownloadTokenSubject, now: Date = new Date()): string {
    const issuedAt = Math.floor(now.getTime() / 1000);
    return `${Buffer.from(String(issuedAt)).toString('base64url')}.${mac(subject, issuedAt).toString('base64url')}`;
}

export type DownloadTokenRefusal = 'MALFORMED' | 'EXPIRED' | 'MISMATCH';

/** `null` when the token is this subject's and younger than 300 seconds. */
export function downloadTokenRefusal(token: string, subject: DownloadTokenSubject, now: Date = new Date()): DownloadTokenRefusal | null {
    const parts = token.split('.');
    if (parts.length !== 2 || !/^[A-Za-z0-9_-]{1,16}$/.test(parts[0]!) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1]!)) return 'MALFORMED';
    const issuedAt = Number(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(issuedAt)) return 'MALFORMED';
    const age = Math.floor(now.getTime() / 1000) - issuedAt;
    if (age < 0 || age > SIGNED_DOWNLOAD_URL_TTL_SECONDS) return 'EXPIRED';
    const given = Buffer.from(parts[1]!, 'base64url');
    const expected = mac(subject, issuedAt);
    return given.length === expected.length && timingSafeEqual(given, expected) ? null : 'MISMATCH';
}
