/**
 * The S3-compatible provider (sub-phase 4.4a; owner decision 449). In
 * production it is a Google Cloud Storage bucket in europe-west1 through its
 * XML API, with a dedicated service account's HMAC key; the operator creates
 * both (docs/deployment.md, "The file bucket"), never Islestone.
 *
 * Copied from inflect-compliance `src/lib/storage/s3-provider.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (PROVENANCE.md):
 *   - the configuration is passed in, every value required (no IAM fallback,
 *     no `us-east-1` default, path style only when asked);
 *   - `requestChecksumCalculation` and `responseChecksumValidation` are
 *     `'WHEN_REQUIRED'`: since early 2025 the SDK sends CRC32 checksums by
 *     default (3.1173.0's default is `WHEN_SUPPORTED`, and `lib-storage`'s
 *     `Upload` then adds `ChecksumAlgorithm: CRC32` to every part), which
 *     S3-compatible stores such as GCS's XML API do not all accept;
 *   - `write` streams through `@aws-sdk/lib-storage`'s multipart `Upload`
 *     instead of buffering the whole file, hashes as it goes, enforces the
 *     byte ceiling and sends no `ChecksumSHA256`;
 *   - the signed GET always lives `SIGNED_DOWNLOAD_URL_TTL_SECONDS` (300),
 *     names the stored type, and refuses a held key;
 *   - `head` answers `null` for a missing object and `delete` treats a
 *     missing object as done (GCS answers 404 where S3 answers 204);
 *   - no presigned upload (the browser never writes to the bucket, decision
 *     460).
 *
 * This is the only module that imports `@aws-sdk/*` (ADR 0017).
 */
import crypto from 'node:crypto';
import { PassThrough, Transform, type Readable } from 'node:stream';

import {
    CopyObjectCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    S3Client,
    S3ServiceException,
    type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import { isHeldKey } from './keys';
import { FileTooLargeError } from './local-provider';
import { SIGNED_DOWNLOAD_URL_TTL_SECONDS } from './signed-url-policy';
import type { DownloadUrlOptions, FileStorage, HeadResult, WriteOptions, WriteResult } from './types';
import { contentDispositionHeader } from '@/lib/http/content-disposition';

export interface S3StorageConfig {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
}

/** A multipart part: S3's minimum is 5 MiB; one part in flight bounds memory. */
const PART_BYTES = 8 * 1024 * 1024;

/** The client options; exported for the unit test that pins them. */
export function s3ClientOptions(config: S3StorageConfig): S3ClientConfig {
    return {
        endpoint: config.endpoint,
        region: config.region,
        forcePathStyle: config.forcePathStyle,
        credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        maxAttempts: 3,
    };
}

function isNotFound(err: unknown): boolean {
    if (err instanceof S3ServiceException) {
        return err.$metadata.httpStatusCode === 404 || err.name === 'NotFound' || err.name === 'NoSuchKey';
    }
    return false;
}

export class S3FileStorage implements FileStorage {
    readonly name = 's3' as const;
    private readonly client: S3Client;
    private readonly bucket: string;

    constructor(config: S3StorageConfig) {
        this.client = new S3Client(s3ClientOptions(config));
        this.bucket = config.bucket;
    }

    async write(key: string, source: Readable | Buffer, opts: WriteOptions): Promise<WriteResult> {
        const hash = crypto.createHash('sha256');
        let byteCount = 0;
        const meter = new Transform({
            transform(chunk: Buffer, _enc, done) {
                byteCount += chunk.length;
                if (byteCount > opts.maxBytes) {
                    done(new FileTooLargeError(opts.maxBytes));
                    return;
                }
                hash.update(chunk);
                done(null, chunk);
            },
        });
        const input = Buffer.isBuffer(source) ? (() => { const p = new PassThrough(); p.end(source); return p; })() : source;
        input.on('error', (err) => meter.destroy(err));
        input.pipe(meter);

        const upload = new Upload({
            client: this.client,
            params: {
                Bucket: this.bucket,
                Key: key,
                Body: meter,
                ContentType: opts.contentType ?? 'application/octet-stream',
            },
            queueSize: 1,
            partSize: PART_BYTES,
            leavePartsOnError: false,
        });
        await upload.done();
        return { sha256: hash.digest('hex'), byteCount };
    }

    readStream(key: string): Readable {
        const out = new PassThrough();
        this.client
            .send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))
            .then((response) => {
                const body = response.Body as Readable | undefined;
                if (!body) {
                    out.destroy(new Error('The object has no body'));
                    return;
                }
                body.on('error', (err) => out.destroy(err));
                body.pipe(out);
            })
            .catch((err: unknown) => out.destroy(err instanceof Error ? err : new Error(String(err))));
        return out;
    }

    async createSignedDownloadUrl(key: string, opts?: DownloadUrlOptions): Promise<string | null> {
        if (isHeldKey(key)) {
            throw new Error('A held file is never signed');
        }
        const command = new GetObjectCommand({
            Bucket: this.bucket,
            Key: key,
            // The store echoes these back as the real response headers, so an
            // unsanitised name is the same injection as building the header
            // ourselves, laundered through a signed URL.
            ResponseContentDisposition: contentDispositionHeader(opts?.downloadFilename),
            ...(opts?.contentType ? { ResponseContentType: opts.contentType } : {}),
        });
        return getSignedUrl(this.client, command, { expiresIn: SIGNED_DOWNLOAD_URL_TTL_SECONDS });
    }

    async head(key: string): Promise<HeadResult | null> {
        try {
            const response = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
            return { byteCount: response.ContentLength ?? 0, lastModified: response.LastModified };
        } catch (err) {
            if (isNotFound(err)) return null;
            throw err;
        }
    }

    async delete(key: string): Promise<void> {
        try {
            await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
        } catch (err) {
            if (isNotFound(err)) return;
            throw err;
        }
    }

    async copy(srcKey: string, destKey: string): Promise<void> {
        await this.client.send(new CopyObjectCommand({
            Bucket: this.bucket,
            Key: destKey,
            CopySource: `${this.bucket}/${srcKey}`,
        }));
    }
}
