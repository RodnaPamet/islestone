/**
 * Object keys (sub-phase 4.4a; ADR 0017 "The key rule"; docs/files.md).
 *
 *   tenants/<tenantId>/files/<yyyy>/<mm>/<storedFileId>    a CLEAN or allowed file
 *   tenants/<tenantId>/held/<yyyy>/<mm>/<storedFileId>     a QUARANTINED or UNCHECKED one
 *   tenants/<tenantId>/derived/<yyyy>/<mm>/<storedFileId>.<kind>   a thumbnail or preview (4.4b)
 *
 * `yyyy/mm` is the stored file's `createdAt` in UTC. A key holds no name: a
 * name in a key is plaintext in the bucket's listing and every access log,
 * beside an encrypted column. A key is derived from its row, so a retried
 * check writes the same object, and the CHECK `StoredFile_storage_key_derived`
 * and the removal trigger derive the same two keys in SQL.
 *
 * `assertTenantKey` and `parseTenantKey` are copied from inflect-compliance
 * `src/lib/storage/index.ts` at 5528464fc54a8681956f3b9ce23ca9c075f0420e
 * (BUSL-1.1) and adapted: the areas are Islestone's, the last segment is a
 * row id and never a name, and a key that does not parse is refused too.
 */
import { DomainError } from '@/lib/errors/types';

/** Where in a workspace's prefix an object lives. */
export type StorageArea = 'files' | 'held' | 'derived';

const ID = '[A-Za-z0-9_-]{1,64}';
const TENANT_KEY_REGEX = new RegExp(`^tenants/(${ID})/(files|held|derived)/(\\d{4})/(\\d{2})/(${ID})(\\.(thumbnail|preview))?$`);

function partition(createdAt: Date): string {
    const yyyy = createdAt.getUTCFullYear().toString().padStart(4, '0');
    const mm = (createdAt.getUTCMonth() + 1).toString().padStart(2, '0');
    return `${yyyy}/${mm}`;
}

function assertId(value: string, what: string): void {
    if (!new RegExp(`^${ID}$`).test(value)) {
        throw new DomainError(`${what} is not a valid id for an object key`, 'TENANT_ISOLATION_VIOLATION', 400);
    }
}

/** The key of a stored file's bytes, in its area. */
export function storedFileKey(input: { tenantId: string; storedFileId: string; createdAt: Date }, area: 'files' | 'held'): string {
    assertId(input.tenantId, 'tenantId');
    assertId(input.storedFileId, 'storedFileId');
    return `tenants/${input.tenantId}/${area}/${partition(input.createdAt)}/${input.storedFileId}`;
}

/** The key of a derived object (4.4b's thumbnail and preview). */
export function derivedKey(input: { tenantId: string; storedFileId: string; createdAt: Date }, kind: 'thumbnail' | 'preview'): string {
    assertId(input.tenantId, 'tenantId');
    assertId(input.storedFileId, 'storedFileId');
    return `tenants/${input.tenantId}/derived/${partition(input.createdAt)}/${input.storedFileId}.${kind}`;
}

export interface ParsedTenantKey {
    tenantId: string;
    area: StorageArea;
    storedFileId: string;
}

/** A key's parts, or `null` when it is not a key this module builds. */
export function parseTenantKey(key: string): ParsedTenantKey | null {
    const match = TENANT_KEY_REGEX.exec(key);
    if (!match) return null;
    const area = match[2] as StorageArea;
    // A derived object carries its kind; the bytes' own keys never do.
    if ((area === 'derived') !== Boolean(match[7])) return null;
    return { tenantId: match[1]!, area, storedFileId: match[5]! };
}

/**
 * Runtime guard: the key is one this module builds, in the expected
 * workspace. Called before every storage operation on a key read from a row.
 *
 * @throws DomainError TENANT_ISOLATION_VIOLATION otherwise
 */
export function assertTenantKey(key: string, expectedTenantId: string): ParsedTenantKey {
    const parsed = parseTenantKey(key);
    if (!parsed || parsed.tenantId !== expectedTenantId || !key.startsWith(`tenants/${expectedTenantId}/`)) {
        throw new DomainError('Tenant isolation violation: the object key does not belong to this workspace', 'TENANT_ISOLATION_VIOLATION', 403);
    }
    return parsed;
}

/** A held object (QUARANTINED or UNCHECKED) is never signed or streamed. */
export function isHeldKey(key: string): boolean {
    return parseTenantKey(key)?.area === 'held';
}
