/**
 * The storage providers (sub-phase 4.4a; ADR 0017; owner decision 449).
 *
 * `configuredStorageName()` is the provider new files are written with
 * (`STORAGE_PROVIDER`), or `null` when the deployment stores no files. To
 * read, copy or delete a stored object, ask the provider that WROTE it,
 * `getStorageByName(row.provider)`, so a later change of the configured
 * provider still reaches old objects.
 *
 * Copied from inflect-compliance `src/lib/storage/index.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (PROVENANCE.md): no default provider (inflect's was `s3`) and no warning for
 * `local` in production (refused unless said on purpose, `src/env.ts`); the
 * providers are built from explicit configuration and cached by name; the key
 * functions moved to `keys.ts` without the name in the key; the MIME
 * allowlist and the declared-type check are not taken (decision 454: the type
 * is detected, `src/lib/files/detect.ts`).
 */
import { LocalFileStorage } from './local-provider';
import { S3FileStorage } from './s3-provider';
import type { FileStorage, StorageProviderName } from './types';
import { env } from '@/env';
import type { StorageProvider } from '@prisma/client';

export type { FileStorage, StorageProviderName, WriteResult, HeadResult, WriteOptions, DownloadUrlOptions } from './types';
export { FileTooLargeError } from './local-provider';
export { SIGNED_DOWNLOAD_URL_TTL_SECONDS } from './signed-url-policy';
export { assertTenantKey, derivedKey, isHeldKey, parseTenantKey, storedFileKey } from './keys';

const cache = new Map<StorageProviderName, FileStorage>();

/** The provider new files are written with, or `null`: the deployment stores no files. */
export function configuredStorageName(): StorageProviderName | null {
    const name = env.STORAGE_PROVIDER;
    return name === 'local' || name === 's3' ? name : null;
}

/** The row's enum for a provider name. */
export function storageProviderEnum(name: StorageProviderName): StorageProvider {
    return name === 's3' ? 'S3' : 'LOCAL';
}

/** The provider name of a row's enum. */
export function storageNameOf(provider: StorageProvider): StorageProviderName {
    return provider === 'S3' ? 's3' : 'local';
}

function build(name: StorageProviderName): FileStorage {
    if (name === 'local') return new LocalFileStorage(env.FILE_STORAGE_PATH);
    const missing = (['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const).filter((k) => !env[k]);
    if (missing.length > 0) {
        throw new Error(`The S3 provider is not configured: ${missing.join(', ')} unset`);
    }
    return new S3FileStorage({
        endpoint: env.S3_ENDPOINT!,
        region: env.S3_REGION!,
        bucket: env.S3_BUCKET!,
        accessKeyId: env.S3_ACCESS_KEY_ID!,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
        forcePathStyle: env.S3_FORCE_PATH_STYLE === '1',
    });
}

/** The provider by name, built once. */
export function getStorageByName(name: StorageProviderName | StorageProvider): FileStorage {
    const key: StorageProviderName = name === 'S3' || name === 's3' ? 's3' : 'local';
    const cached = cache.get(key);
    if (cached) return cached;
    const provider = build(key);
    cache.set(key, provider);
    return provider;
}

/** Forget the built providers (tests change the configuration between suites). */
export function resetStorageProviders(): void {
    cache.clear();
}

/** Put a provider in place of the configured one (tests only). */
export function setStorageForTests(name: StorageProviderName, provider: FileStorage): void {
    cache.set(name, provider);
}
