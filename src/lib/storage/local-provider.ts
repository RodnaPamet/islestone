/**
 * The local filesystem provider (sub-phase 4.4a; owner decision 449): a
 * directory, `FILE_STORAGE_PATH`, a volume in production (`islestone-files`)
 * only when FILE_STORAGE_LOCAL_IN_PRODUCTION=1 says so on purpose.
 *
 * Copied from inflect-compliance `src/lib/storage/local-provider.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (PROVENANCE.md): the root is passed in (no `/tmp/uploads` fallback); a write
 * always names its byte ceiling; there is no signed upload; the "signed"
 * download is `null` (4.4b streams through the app, with its own token);
 * `head` answers `null` for a missing file; a copy is exclusive and private
 * like a write; the stream path opens its temporary file before it reads the
 * source. The traversal check is unchanged.
 */
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { FileStorage, HeadResult, WriteOptions, WriteResult } from './types';

export class FileTooLargeError extends Error {
    constructor(maxBytes: number) {
        super(`The file is larger than ${maxBytes} bytes`);
        this.name = 'FileTooLargeError';
    }
}

export class LocalFileStorage implements FileStorage {
    readonly name = 'local' as const;
    private readonly root: string;

    constructor(root: string) {
        this.root = path.resolve(/*turbopackIgnore: true*/ root);
    }

    /** The absolute path under the root; throws on traversal. */
    resolve(key: string): string {
        const target = path.resolve(/*turbopackIgnore: true*/ this.root, key);
        if (!target.startsWith(this.root + path.sep)) {
            throw new Error('Path traversal detected');
        }
        return target;
    }

    async write(key: string, source: Readable | Buffer, opts: WriteOptions): Promise<WriteResult> {
        const finalPath = this.resolve(key);
        await fs.mkdir(path.dirname(finalPath), { recursive: true, mode: 0o700 });

        // Temp file: a 128-bit-random suffix, written with `wx` (exclusive
        // create, O_EXCL, so the open FAILS rather than follows a planted
        // symlink) and mode 0o600 (owner-readable only), then renamed.
        const tmpPath = `${finalPath}.tmp.${crypto.randomUUID()}`;
        const hash = crypto.createHash('sha256');
        let byteCount = 0;

        try {
            if (Buffer.isBuffer(source)) {
                if (source.length > opts.maxBytes) throw new FileTooLargeError(opts.maxBytes);
                hash.update(source);
                byteCount = source.length;
                await fs.writeFile(tmpPath, source, { flag: 'wx', mode: 0o600 });
            } else {
                // The temp file is opened before any byte is read. A stream
                // given only the path opens it on its own, later: a source
                // refused on its first chunk then left the file to be created
                // after the unlink below, and it stayed behind.
                const handle = await fs.open(tmpPath, 'wx', 0o600);
                const out = handle.createWriteStream();
                await pipeline(
                    source,
                    async function* (src: AsyncIterable<Buffer | string>) {
                        for await (const chunk of src) {
                            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                            byteCount += buf.length;
                            if (byteCount > opts.maxBytes) throw new FileTooLargeError(opts.maxBytes);
                            hash.update(buf);
                            yield buf;
                        }
                    },
                    out,
                );
            }
            await fs.rename(tmpPath, finalPath);
            return { sha256: hash.digest('hex'), byteCount };
        } catch (err) {
            await fs.unlink(tmpPath).catch(() => undefined);
            throw err;
        }
    }

    readStream(key: string): Readable {
        return createReadStream(this.resolve(key));
    }

    async createSignedDownloadUrl(): Promise<string | null> {
        return null;
    }

    async head(key: string): Promise<HeadResult | null> {
        try {
            const stat = await fs.stat(this.resolve(key));
            return { byteCount: stat.size, lastModified: stat.mtime };
        } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw err;
        }
    }

    async delete(key: string): Promise<void> {
        try {
            await fs.unlink(this.resolve(key));
        } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
    }

    async copy(srcKey: string, destKey: string): Promise<void> {
        const destPath = this.resolve(destKey);
        await fs.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
        const tmpPath = `${destPath}.tmp.${crypto.randomUUID()}`;
        try {
            await fs.copyFile(this.resolve(srcKey), tmpPath, fs.constants.COPYFILE_EXCL);
            await fs.chmod(tmpPath, 0o600);
            await fs.rename(tmpPath, destPath);
        } catch (err) {
            await fs.unlink(tmpPath).catch(() => undefined);
            throw err;
        }
    }
}
