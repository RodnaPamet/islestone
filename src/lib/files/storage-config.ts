/**
 * The production rules for file storage (sub-phase 4.4a; owner decisions 449
 * and 450; docs/files.md, "Configuration"), as one pure function over the raw
 * environment. `src/env.ts` refuses a production configuration it rejects at
 * module load, and `src/lib/security/startup-file-storage-check.ts` refuses it
 * again at startup, for when `SKIP_ENV_VALIDATION=1` leaks into a runtime
 * container. No imports: `src/env.ts` reads it.
 *
 * Unset `STORAGE_PROVIDER` is not refused: it means the deployment stores no
 * files (nothing can be uploaded, the file jobs do nothing), so an image that
 * knows files can roll onto a host whose environment does not name a bucket
 * yet (Watchtower rolls images, never the env file).
 */
export const S3_REQUIRED_VARIABLES = ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;

/** The refusal's sentence, or `null` when the configuration may start. */
export function fileStorageRefusal(env: Readonly<Record<string, string | undefined>>): string | null {
    const provider = env.STORAGE_PROVIDER;
    if (provider === undefined || provider === '') return null;
    if (provider === 'local' && env.FILE_STORAGE_LOCAL_IN_PRODUCTION !== '1') {
        return 'STORAGE_PROVIDER=local in production needs FILE_STORAGE_LOCAL_IN_PRODUCTION=1, said on purpose: files on the host\'s disk are not in the bucket\'s recovery window and need backup.sh to copy the volume.';
    }
    if (provider === 's3') {
        const missing = S3_REQUIRED_VARIABLES.filter((key) => !env[key]);
        if (missing.length > 0) {
            return `STORAGE_PROVIDER=s3 in production needs ${missing.join(', ')}: without them no file can be stored or read.`;
        }
    }
    if (provider !== 'local' && provider !== 's3') {
        return `STORAGE_PROVIDER must be s3 or local, not "${provider}".`;
    }
    if (!env.CLAMAV_HOST) {
        return 'STORAGE_PROVIDER is set in production without CLAMAV_HOST: every file is checked for malware before it is stored, and without the scanner no upload could finish.';
    }
    return null;
}
