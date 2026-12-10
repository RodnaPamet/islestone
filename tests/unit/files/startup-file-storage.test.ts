/**
 * Production refuses a store without a scanner, `local` unless said on
 * purpose, `s3` without its five values, and the in-process scanner
 * (sub-phase 4.4a; owner decisions 449 and 450; ADR 0017 "one mode, strict"):
 * in `src/env.ts`'s schema and again at startup.
 */
import { fileStorageRefusal } from '@/lib/files/storage-config';
import { checkProductionFakeScanner, checkProductionFileStorage } from '@/lib/security/startup-file-storage-check';

const S3 = {
    STORAGE_PROVIDER: 's3',
    S3_ENDPOINT: 'https://storage.googleapis.com',
    S3_REGION: 'europe-west1',
    S3_BUCKET: 'islestone-files-p',
    S3_ACCESS_KEY_ID: 'GOOG1X', // pragma: allowlist secret
    S3_SECRET_ACCESS_KEY: 'not-a-real-secret', // pragma: allowlist secret
    CLAMAV_HOST: 'islestone-clamav:3310',
};

describe('fileStorageRefusal', () => {
    it('lets a deployment with no store start (no uploads)', () => {
        expect(fileStorageRefusal({})).toBeNull();
        expect(fileStorageRefusal({ STORAGE_PROVIDER: '' })).toBeNull();
    });

    it('accepts s3 with all five values and a scanner', () => {
        expect(fileStorageRefusal(S3)).toBeNull();
    });

    it.each(['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'])('refuses s3 without %s', (key) => {
        expect(fileStorageRefusal({ ...S3, [key]: undefined })).toContain(key);
    });

    it('refuses local unless FILE_STORAGE_LOCAL_IN_PRODUCTION=1', () => {
        expect(fileStorageRefusal({ STORAGE_PROVIDER: 'local', CLAMAV_HOST: 'c:3310' })).toMatch(/FILE_STORAGE_LOCAL_IN_PRODUCTION/);
        expect(fileStorageRefusal({ STORAGE_PROVIDER: 'local', FILE_STORAGE_LOCAL_IN_PRODUCTION: '1', CLAMAV_HOST: 'c:3310' })).toBeNull();
    });

    it('refuses a store without a scanner and an unknown provider', () => {
        expect(fileStorageRefusal({ ...S3, CLAMAV_HOST: undefined })).toMatch(/CLAMAV_HOST/);
        expect(fileStorageRefusal({ STORAGE_PROVIDER: 'gcs' })).toMatch(/s3 or local/);
    });
});

describe('the startup checks', () => {
    it('apply in production only, and not beside NEXT_TEST_MODE=1', () => {
        expect(checkProductionFileStorage({ NODE_ENV: 'development', STORAGE_PROVIDER: 'local' })).toEqual({ ok: true });
        expect(checkProductionFileStorage({ NODE_ENV: 'production', NEXT_TEST_MODE: '1', STORAGE_PROVIDER: 'local' })).toEqual({ ok: true });
        expect(checkProductionFileStorage({ NODE_ENV: 'production', STORAGE_PROVIDER: 'local' }).ok).toBe(false);
        expect(checkProductionFileStorage({ NODE_ENV: 'production', ...S3 })).toEqual({ ok: true });
    });

    it('refuse the in-process scanner in production', () => {
        expect(checkProductionFakeScanner({ NODE_ENV: 'production', FILE_CHECK_FAKE_SCANNER: '1' }).ok).toBe(false);
        expect(checkProductionFakeScanner({ NODE_ENV: 'production', NEXT_TEST_MODE: '1', FILE_CHECK_FAKE_SCANNER: '1' })).toEqual({ ok: true });
        expect(checkProductionFakeScanner({ NODE_ENV: 'development', FILE_CHECK_FAKE_SCANNER: '1' })).toEqual({ ok: true });
    });
});
