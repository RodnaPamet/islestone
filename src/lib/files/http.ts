/**
 * The HTTP edges of uploads and file reads (sub-phase 4.4b;
 * docs/porting/maps/4.4.md, "The upload path (4.4b)" and "Downloads and
 * previews").
 *
 *   - {@link refuseCrossSite}: an upload is a same-origin act; a request the
 *     browser marks cross-site is refused before anything is read.
 *   - {@link sessionUserId}: the rate-limit key of the upload tiers (per
 *     member, never per address).
 *   - {@link fileResponse}: the bytes the app streams (a preview, a thumbnail,
 *     the local store's download), with the headers that keep a served file
 *     from being run as a page: the detected type, `nosniff`, a sandboxing
 *     Content-Security-Policy, same-origin resource policy, a private cache.
 *
 * Written fresh for Islestone.
 */
import { Readable } from 'node:stream';

import type { NextRequest } from 'next/server';

import { getSession } from '@/lib/auth/session';
import { AppError } from '@/lib/errors/types';
import { contentDispositionHeader } from '@/lib/http/content-disposition';

/** A request the browser says came from another site: 403 `CROSS_SITE_REFUSED`. */
export function refuseCrossSite(req: Request): void {
    if (req.headers.get('sec-fetch-site') === 'cross-site') {
        throw new AppError('Requests from other sites are refused.', 'CROSS_SITE_REFUSED', 403);
    }
}

/** The signed-in person's id, for a per-member rate-limit key. */
export async function sessionUserId(_req: NextRequest): Promise<string | null> {
    const session = await getSession();
    return session?.userId ?? null;
}

/** The policy a served file carries: no script, no plugin, no frame, images from here only. */
export const SERVED_FILE_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox";

/** Stream a file the app serves itself. */
export function fileResponse(input: {
    body: Readable;
    contentType: string;
    byteCount: number | null;
    fileName: string;
    disposition: 'attachment' | 'inline';
}): Response {
    const headers = new Headers({
        'Content-Type': input.contentType,
        'Content-Disposition': contentDispositionHeader(input.fileName, input.disposition),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': SERVED_FILE_CSP,
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'private, max-age=300',
    });
    if (input.byteCount !== null) headers.set('Content-Length', String(input.byteCount));
    return new Response(Readable.toWeb(input.body) as ReadableStream<Uint8Array>, { status: 200, headers });
}
