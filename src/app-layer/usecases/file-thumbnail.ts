/**
 * An available image's derived copies (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Jobs", `file-thumbnail`; owner decisions 458 and 459). As the workspace's
 * system user, in the worker:
 *
 *   - the thumbnail: the first frame, at most 480 px on its long side, WebP;
 *   - the preview copy: at most 2,560 px, the original's format;
 *
 * both rotated by their orientation and with every metadata field dropped
 * (sharp writes none unless asked), under the `derived/` prefix, then their
 * keys and the image's size written once on the file. The original is never
 * served as a preview: the preview route serves the stripped copy (decision
 * 459). An image sharp cannot read ends with no copies, and the file is still
 * downloaded.
 *
 * Written fresh for Islestone.
 */
import sharp from 'sharp';

import { runInTenantContext } from '@/lib/db-context';
import { previewKindOf } from '@/lib/files/attachments';
import { logger } from '@/lib/observability/logger';
import { derivedKey, getStorageByName, type FileStorage } from '@/lib/storage';

import { FileRepository } from '../repositories/FileRepository';
import type { RequestContext } from '../types';

export const THUMBNAIL_EDGE_PX = 480;
export const PREVIEW_EDGE_PX = 2560;
/** sharp refuses an image above this many pixels (a decompression bomb). */
export const MAX_INPUT_PIXELS = 100_000_000;

export type FileThumbnailOutcome = 'MADE' | 'NOT_FOUND' | 'NOT_AN_IMAGE' | 'DONE_ALREADY' | 'UNREADABLE' | 'GONE';

async function readAll(storage: FileStorage, key: string, maxBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of storage.readStream(key)) {
        const buf = chunk as Buffer;
        total += buf.length;
        if (total > maxBytes) throw new Error('stored object larger than its row');
        chunks.push(buf);
    }
    return Buffer.concat(chunks);
}

const FORMAT_OF: Record<string, 'png' | 'jpeg' | 'gif' | 'webp'> = {
    'image/png': 'png',
    'image/jpeg': 'jpeg',
    'image/gif': 'gif',
    'image/webp': 'webp',
};

export async function makeFileThumbnail(ctx: RequestContext, storedFileId: string, deps: { storage?: FileStorage } = {}): Promise<FileThumbnailOutcome> {
    const file = await runInTenantContext(ctx, (db) => FileRepository.findFile(db, ctx, storedFileId));
    if (!file || !file.storageKey) return 'NOT_FOUND';
    if (file.check !== 'CLEAN' || previewKindOf(file.contentType) !== 'image') return 'NOT_AN_IMAGE';
    if (await runInTenantContext(ctx, (db) => FileRepository.thumbnailKeyOf(db, ctx, storedFileId))) return 'DONE_ALREADY';
    const storage = deps.storage ?? getStorageByName(file.provider);
    const bytes = await readAll(storage, file.storageKey, Number(file.byteCount));
    const format = FORMAT_OF[file.contentType ?? ''] ?? 'png';
    let thumbnail: Buffer;
    let preview: Buffer;
    let width: number;
    let height: number;
    try {
        const input = () => sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, animated: false, failOn: 'error' }).rotate();
        thumbnail = await input().resize({ width: THUMBNAIL_EDGE_PX, height: THUMBNAIL_EDGE_PX, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
        const out = await input().resize({ width: PREVIEW_EDGE_PX, height: PREVIEW_EDGE_PX, fit: 'inside', withoutEnlargement: true }).toFormat(format).toBuffer({ resolveWithObject: true });
        preview = out.data;
        width = out.info.width;
        height = out.info.height;
    } catch (err) {
        logger.info('file thumbnail: image not readable', { component: 'files', storedFileId, error: err instanceof Error ? err.name : 'unknown' });
        return 'UNREADABLE';
    }
    const at = { tenantId: ctx.tenantId, storedFileId, createdAt: file.createdAt };
    const thumbnailKey = derivedKey(at, 'thumbnail');
    const previewKey = derivedKey(at, 'preview');
    await storage.write(thumbnailKey, thumbnail, { contentType: 'image/webp', maxBytes: thumbnail.length });
    await storage.write(previewKey, preview, { contentType: file.contentType ?? undefined, maxBytes: preview.length });
    const written = await runInTenantContext(ctx, (db) => FileRepository.setDerived(db, ctx, storedFileId, { thumbnailKey, previewKey, imageWidth: width, imageHeight: height }));
    if (written !== 1) {
        // Removed meanwhile, or another run wrote first: these objects are nobody's.
        const still = await runInTenantContext(ctx, (db) => FileRepository.thumbnailKeyOf(db, ctx, storedFileId));
        if (still !== thumbnailKey) {
            await storage.delete(thumbnailKey);
            await storage.delete(previewKey);
        }
        return 'GONE';
    }
    logger.info('file thumbnail made', { component: 'files', storedFileId, width, height });
    return 'MADE';
}
