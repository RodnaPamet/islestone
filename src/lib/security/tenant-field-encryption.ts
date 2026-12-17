/**
 * Encrypt a manifest field's value for one workspace outside the Prisma
 * encryption extension (sub-phase 4.1g; docs/encryption.md, "Raw writes"),
 * and decrypt one a raw read selected (sub-phase 5.4a, owner decision 783;
 * docs/encryption.md, "Raw reads").
 *
 * The one-time rich-text conversion (`rich-text-conversion`, decision 373)
 * writes its rows with raw, conditional `UPDATE`s, so that a row converted is
 * not an edit: no `version`, no `updatedAt`, and no audit-extension row per
 * row (one counts-only entry per workspace and run instead). Raw SQL is
 * invisible to the extension, so the value is encrypted here exactly as the
 * extension's write path does (`encryptValue` in `encryption-middleware.ts`):
 * under the workspace's current DEK (`v2:`), which the extension and both key
 * rotations read. A workspace whose DEK cannot be resolved is a thrown error,
 * never a fallback to the global key: the caller stops and the next run
 * retries.
 *
 * Server-only. Written fresh for Islestone.
 */
import { decryptField, decryptWithKeyOrPrevious, encryptWithKey, getCiphertextVersion } from '@/lib/security/encryption';
import { getTenantDek, getTenantPreviousDek } from '@/lib/security/tenant-key-manager';

/** A function that encrypts a plaintext for the workspace, resolved once. */
export type TenantFieldEncrypter = (plaintext: string) => string;

export async function tenantFieldEncrypter(tenantId: string): Promise<TenantFieldEncrypter> {
    const dek = await getTenantDek(tenantId);
    return (plaintext: string) => encryptWithKey(dek, plaintext);
}

/** A function that decrypts a manifest field's stored value for the workspace, resolved once. */
export type TenantFieldDecrypter = (ciphertext: string) => string;

/**
 * Decrypt as the extension's read path does (`decryptValue` in
 * `encryption-middleware.ts`): a `v2:` value under the workspace's current
 * DEK, falling back to the previous one while a DEK rotation is in flight; a
 * `v1:` value under the global key. Anything else, or a value neither key
 * opens, is a thrown error: a raw reader never hands on ciphertext or a
 * guess. A workspace whose DEK cannot be resolved throws too.
 */
export async function tenantFieldDecrypter(tenantId: string): Promise<TenantFieldDecrypter> {
    const primary = await getTenantDek(tenantId);
    const previous = await getTenantPreviousDek(tenantId);
    return (ciphertext: string) => {
        const version = getCiphertextVersion(ciphertext);
        if (version === 'v2') return decryptWithKeyOrPrevious(primary, previous, ciphertext);
        if (version === 'v1') return decryptField(ciphertext);
        throw new Error('tenant-field-encryption: not a stored ciphertext');
    };
}
