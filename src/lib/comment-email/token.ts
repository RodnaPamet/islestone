/**
 * A comment address's token (sub-phase 5.4d; the map's rule 33):
 *
 *   token     = 20 characters of TOKEN_ALPHABET from
 *               HMAC-SHA256(deriveSubkey('islestone-comment-address-v1'), <address row id>)
 *   tokenHash = SHA-256(token), hex: the only form the database holds
 *
 * Derived, not stored, so a later email to the same member about the same
 * item carries the same address while its row lives (the map: "reused by
 * later emails"), and the database never holds the token. A row purged after
 * its 90 days takes its token with it: the next email makes a new row, a new
 * id and so a new token. The purpose string is a one-way literal: changing it
 * invalidates every address in every email already sent. `deriveSubkey` reads
 * `DERIVED_SUBKEY_KEY`, which a master-key rotation keeps (docs/encryption.md).
 *
 * Server-only. Written fresh for Islestone.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';

import { COMMENT_TOKEN_LENGTH, TOKEN_ALPHABET } from '@/lib/intake/email/address';
import { deriveSubkey } from '@/lib/security/encryption';

const PURPOSE = 'islestone-comment-address-v1';

let key: Buffer | null = null;
function subkey(): Buffer {
    key ??= deriveSubkey(PURPOSE);
    return key;
}

/** A new address row's id: 128 random bits, base64url. */
export function mintCommentAddressId(): string {
    return randomBytes(16).toString('base64url');
}

/** The address's token, from its row's id. 256 bits read base 31: the bias is below 2^-150. */
export function commentTokenFor(addressId: string): string {
    let n = BigInt(`0x${createHmac('sha256', subkey()).update(addressId).digest('hex')}`);
    const base = BigInt(TOKEN_ALPHABET.length);
    let out = '';
    for (let i = 0; i < COMMENT_TOKEN_LENGTH; i++) {
        out += TOKEN_ALPHABET[Number(n % base)];
        n /= base;
    }
    return out;
}

/** The form the database keeps and the webhook looks up. */
export function commentTokenHash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

/** For tests: forget the cached key after the environment changed. */
export function resetCommentTokenKeyForTests(): void {
    key = null;
}
