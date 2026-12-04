/**
 * Encrypt a manifest field's value for one workspace outside the Prisma
 * encryption extension (sub-phase 4.1g; docs/encryption.md, "Raw writes").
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
import { encryptWithKey } from '@/lib/security/encryption';
import { getTenantDek } from '@/lib/security/tenant-key-manager';

/** A function that encrypts a plaintext for the workspace, resolved once. */
export type TenantFieldEncrypter = (plaintext: string) => string;

export async function tenantFieldEncrypter(tenantId: string): Promise<TenantFieldEncrypter> {
    const dek = await getTenantDek(tenantId);
    return (plaintext: string) => encryptWithKey(dek, plaintext);
}
