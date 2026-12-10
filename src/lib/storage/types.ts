/**
 * The storage provider interface (sub-phase 4.4a; ADR 0017; owner decision
 * 449): one interface, two providers, the local filesystem and an
 * S3-compatible store (Google Cloud Storage's XML API in production).
 *
 * Copied from inflect-compliance `src/lib/storage/types.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (PROVENANCE.md): the browser never uploads to the bucket (decision 460), so
 * the presigned upload target is gone; a write names the byte ceiling it
 * enforces; `head` answers `null` for a missing object; the signed download
 * always lives `SIGNED_DOWNLOAD_URL_TTL_SECONDS`; the interface is
 * `FileStorage`, because `StorageProvider` is the Prisma enum of the row's
 * provider.
 */
import type { Readable } from 'node:stream';

/** A provider's name in configuration (`STORAGE_PROVIDER`). */
export type StorageProviderName = 'local' | 's3';

export interface WriteResult {
    /** SHA-256 hex digest of the bytes written. */
    sha256: string;
    /** Bytes written. */
    byteCount: number;
}

export interface HeadResult {
    byteCount: number;
    lastModified?: Date;
}

export interface WriteOptions {
    /** The detected type, stored as the object's type. */
    contentType?: string;
    /** The write fails, and leaves no object, past this many bytes. */
    maxBytes: number;
}

export interface DownloadUrlOptions {
    /** The name for `Content-Disposition: attachment`, sanitised by the provider. */
    downloadFilename?: string;
    /** The type the object is served as (the stored, detected type). */
    contentType?: string;
}

export interface FileStorage {
    readonly name: StorageProviderName;
    /** Streams the bytes to `key`, hashing them; nothing is left behind on failure. */
    write(key: string, source: Readable | Buffer, opts: WriteOptions): Promise<WriteResult>;
    /** The bytes; the stream errors when the object does not exist. */
    readStream(key: string): Readable;
    /**
     * A URL that serves the object for `SIGNED_DOWNLOAD_URL_TTL_SECONDS`, or
     * `null` when the provider has none (the local provider: the app streams).
     * A held object (`held/`) is never signed.
     */
    createSignedDownloadUrl(key: string, opts?: DownloadUrlOptions): Promise<string | null>;
    /** The object's metadata, or `null` when it does not exist. */
    head(key: string): Promise<HeadResult | null>;
    /** Deletes the object; deleting a missing one is done, not an error. */
    delete(key: string): Promise<void>;
    /** Copies an object within the store. */
    copy(srcKey: string, destKey: string): Promise<void>;
}
