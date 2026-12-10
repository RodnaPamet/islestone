/**
 * The storage seam (sub-phase 4.4a; owner decision 449; ADR 0017): object
 * keys carry no name and belong to one workspace; the local provider writes
 * atomically, privately and within its root; the S3 client sends checksums
 * only when an operation requires them (GCS's XML API refuses the newer
 * defaults) and signs a download for 300 seconds, never a held object.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import fc from 'fast-check';

import { FileTooLargeError } from '@/lib/storage/local-provider';
import { LocalFileStorage } from '@/lib/storage/local-provider';
import { assertTenantKey, derivedKey, isHeldKey, parseTenantKey, storedFileKey } from '@/lib/storage/keys';
import { S3FileStorage, s3ClientOptions } from '@/lib/storage/s3-provider';
import { SIGNED_DOWNLOAD_URL_TTL_SECONDS } from '@/lib/storage/signed-url-policy';

const at = new Date('2026-12-31T23:30:00Z');

describe('object keys', () => {
    it('derive from the row: workspace, area, UTC year and month, id', () => {
        expect(storedFileKey({ tenantId: 't1', storedFileId: 'f1', createdAt: at }, 'files')).toBe('tenants/t1/files/2026/12/f1');
        expect(storedFileKey({ tenantId: 't1', storedFileId: 'f1', createdAt: at }, 'held')).toBe('tenants/t1/held/2026/12/f1');
        expect(derivedKey({ tenantId: 't1', storedFileId: 'f1', createdAt: at }, 'thumbnail')).toBe('tenants/t1/derived/2026/12/f1.thumbnail');
    });

    it('refuse an id that could walk the tree', () => {
        for (const bad of ['../x', 'a/b', '', 'x y', '..']) {
            expect(() => storedFileKey({ tenantId: 't1', storedFileId: bad, createdAt: at }, 'files')).toThrow();
            expect(() => storedFileKey({ tenantId: bad, storedFileId: 'f1', createdAt: at }, 'files')).toThrow();
        }
    });

    it('assertTenantKey refuses another workspace and every malformed key', () => {
        const key = storedFileKey({ tenantId: 't1', storedFileId: 'f1', createdAt: at }, 'files');
        expect(assertTenantKey(key, 't1')).toEqual({ tenantId: 't1', area: 'files', storedFileId: 'f1' });
        expect(() => assertTenantKey(key, 't2')).toThrow(/Tenant isolation/);
        for (const bad of ['tenants/t1/files/2026/12/f1/../../t2/files/2026/12/f2', 'tenants/t1/other/2026/12/f1', '/tenants/t1/files/2026/12/f1', 'tenants/t1/derived/2026/12/f1']) {
            expect(() => assertTenantKey(bad, 't1')).toThrow();
        }
    });

    it('round-trips any id pair and tells held keys apart', () => {
        fc.assert(
            fc.property(fc.stringMatching(/^[A-Za-z0-9_-]{1,64}$/), fc.stringMatching(/^[A-Za-z0-9_-]{1,64}$/), fc.boolean(), (tenantId, storedFileId, held) => {
                const key = storedFileKey({ tenantId, storedFileId, createdAt: at }, held ? 'held' : 'files');
                expect(parseTenantKey(key)).toEqual({ tenantId, area: held ? 'held' : 'files', storedFileId });
                expect(isHeldKey(key)).toBe(held);
            }),
        );
    });
});

describe('LocalFileStorage', () => {
    let root: string;
    let storage: LocalFileStorage;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'isl-files-'));
        storage = new LocalFileStorage(root);
    });
    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    it('writes a stream, hashes it, and keeps it private to the user', async () => {
        const key = 'tenants/t1/files/2026/12/f1';
        const result = await storage.write(key, Readable.from([Buffer.from('hello '), Buffer.from('world')]), { maxBytes: 100 });
        expect(result).toEqual({ byteCount: 11, sha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9' });
        const stat = await fs.stat(path.join(root, key));
        expect(stat.mode & 0o777).toBe(0o600);
        expect(await storage.head(key)).toMatchObject({ byteCount: 11 });
        expect(await storage.createSignedDownloadUrl()).toBeNull();
    });

    it('refuses more bytes than the limit and leaves nothing behind', async () => {
        const key = 'tenants/t1/files/2026/12/f2';
        await expect(storage.write(key, Readable.from([Buffer.alloc(60), Buffer.alloc(60)]), { maxBytes: 100 })).rejects.toBeInstanceOf(FileTooLargeError);
        expect(await storage.head(key)).toBeNull();
        expect(await fs.readdir(path.join(root, 'tenants/t1/files/2026/12'))).toEqual([]);
    });

    it('leaves no temp file when the first chunk is refused, however the open and the refusal race', async () => {
        // The temp file used to be opened by the write stream itself, after
        // the source's first chunk could already have been refused: the
        // unlink then ran before the open, and the opened file stayed (CI on
        // main, 2026-12-10). About one write in a hundred left one; 500 make
        // the old order show almost surely.
        const dir = 'tenants/t1/files/2026/12';
        for (let i = 0; i < 500; i++) {
            await expect(storage.write(`${dir}/r${i}`, Readable.from([Buffer.alloc(200)]), { maxBytes: 100 })).rejects.toBeInstanceOf(FileTooLargeError);
        }
        expect(await fs.readdir(path.join(root, dir))).toEqual([]);
    });

    it('deletes idempotently and refuses a path outside its root', async () => {
        await storage.delete('tenants/t1/files/2026/12/missing');
        expect(() => storage.resolve('../outside')).toThrow(/traversal/);
        expect(() => storage.resolve('/etc/passwd')).toThrow(/traversal/);
    });

    it('copies to a new key', async () => {
        await storage.write('tenants/t1/held/2026/12/f3', Buffer.from('x'), { maxBytes: 10 });
        await storage.copy('tenants/t1/held/2026/12/f3', 'tenants/t1/files/2026/12/f3');
        expect(await storage.head('tenants/t1/files/2026/12/f3')).toMatchObject({ byteCount: 1 });
    });
});

describe('S3FileStorage', () => {
    const config = {
        endpoint: 'https://storage.googleapis.com',
        region: 'europe-west1',
        bucket: 'islestone-files-test',
        accessKeyId: 'GOOG1TESTACCESSKEY', // pragma: allowlist secret
        secretAccessKey: 'test-secret-not-real', // pragma: allowlist secret
        forcePathStyle: false,
    };

    it('sends and checks checksums only when an operation requires them (GCS)', () => {
        expect(s3ClientOptions(config)).toMatchObject({ requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED', region: 'europe-west1' });
    });

    it('signs a download for exactly 300 seconds with an attachment disposition', async () => {
        expect(SIGNED_DOWNLOAD_URL_TTL_SECONDS).toBe(300);
        const url = new URL((await new S3FileStorage(config).createSignedDownloadUrl('tenants/t1/files/2026/12/f1', { downloadFilename: 'a".pdf', contentType: 'application/pdf' }))!);
        expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
        expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
        expect(url.searchParams.get('response-content-disposition')).toBe(`attachment; filename="a'.pdf"`);
        expect(url.hostname).toBe('islestone-files-test.storage.googleapis.com');
    });

    it('never signs a held object', async () => {
        await expect(new S3FileStorage(config).createSignedDownloadUrl('tenants/t1/held/2026/12/f1')).rejects.toThrow(/held/);
    });
});
