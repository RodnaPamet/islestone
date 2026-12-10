/**
 * The tus server behind the upload routes (sub-phase 4.4b;
 * docs/porting/maps/4.4.md, "The upload path (4.4b)"; ADR 0017; owner
 * decision 453).
 *
 * `@tus/server` 2.4.7 with `@tus/file-store` on the staging volume
 * (`uploadStagingRoot()`: the bytes at `<root>/<uploadId>`, which the file
 * check reads, and tus's own `<uploadId>.json`), one per process, driven by
 * the routes through `handleWeb`. What tus decides is only the protocol: the
 * routes decide who may upload and to what before they hand it a request.
 *
 *   - The id is never tus's: a creation's id is the `FileUpload` row's,
 *     reserved by `startUpload` before the request reaches tus, and handed to
 *     `namingFunction` through {@link handleTusCreation}'s request map.
 *   - The finish (`onUploadFinish`) calls the route's finisher for that
 *     request, which binds the attachment and enqueues the check.
 *   - The `Location` is relative to the request's own path, so the workspace
 *     slug in it is the request's; CORS answers the app's own origin only.
 *   - A deferred length is refused (the reservation needs the size), and a
 *     finished upload is never terminated.
 *
 * Written fresh for Islestone.
 */
import { FileStore } from '@tus/file-store';
import { Server } from '@tus/server';

import { env as clientEnv } from '@/env-client';
import { ATTACHMENT_ID_HEADER } from '@/lib/files/attachments';
import { fileCeilings, uploadStagingRoot } from '@/lib/files/config';

/** What to do when the bytes are complete; answers the attachment the finish made, if it made one (4.4c). */
type Finisher = () => Promise<{ attachmentId: string | null } | void>;

/** A creation's id (the `FileUpload` row's), by its request. */
const namedIds = new WeakMap<Request, string>();
/** What to do when this request's bytes are complete. */
const finishers = new WeakMap<Request, Finisher>();

let server: Server | null = null;

function appOrigin(): string | null {
    try {
        return clientEnv.NEXT_PUBLIC_APP_URL ? new URL(clientEnv.NEXT_PUBLIC_APP_URL).origin : null;
    } catch {
        return null;
    }
}

function tusServer(): Server {
    if (server) return server;
    const origin = appOrigin();
    server = new Server({
        path: '/uploads',
        datastore: new FileStore({ directory: uploadStagingRoot() }),
        maxSize: Number(fileCeilings().maxFileBytes),
        allowedOrigins: (o: string) => origin !== null && o === origin,
        disableTerminationForFinishedUploads: true,
        generateUrl: (req, { id }) => `${new URL(req.url).pathname.replace(/\/+$/, '')}/${encodeURIComponent(id)}`,
        namingFunction: (req) => {
            const id = namedIds.get(req as unknown as Request);
            if (!id) throw { status_code: 400, body: 'An upload must be started through the upload route.\n' };
            return id;
        },
        onUploadFinish: async (req) => {
            const finish = finishers.get(req as unknown as Request);
            const finished = finish ? await finish() : undefined;
            // The attachment's id, for a client that places it (an image in a page, 4.4c). An id only.
            return finished?.attachmentId ? { headers: { [ATTACHMENT_ID_HEADER]: finished.attachmentId } } : {};
        },
    });
    return server;
}

/** A tus creation, its row already reserved: tus writes the staged file under `uploadId`. */
export async function handleTusCreation(req: Request, uploadId: string, onFinish: Finisher): Promise<Response> {
    namedIds.set(req, uploadId);
    finishers.set(req, onFinish);
    return tusServer().handleWeb(req as Parameters<Server['handleWeb']>[0]);
}

/** A tus `HEAD`, `PATCH` or `DELETE` on an upload the route has already found to be the caller's. */
export async function handleTusRequest(req: Request, onFinish: Finisher): Promise<Response> {
    finishers.set(req, onFinish);
    return tusServer().handleWeb(req as Parameters<Server['handleWeb']>[0]);
}

/** The creation's headers the route reads before tus does: the length and the metadata. */
export interface TusCreation {
    byteCount: bigint;
    metadata: Record<string, string>;
}

/** Parse `Upload-Length` and `Upload-Metadata`; `null` when either is missing or malformed. */
export function parseTusCreation(headers: Headers): TusCreation | null {
    const length = headers.get('upload-length');
    if (!length || !/^\d{1,15}$/.test(length)) return null;
    const metadata: Record<string, string> = {};
    const raw = headers.get('upload-metadata') ?? '';
    for (const pair of raw.split(',')) {
        const trimmed = pair.trim();
        if (!trimmed) continue;
        const [key, value, extra] = trimmed.split(' ');
        if (!key || extra !== undefined || !/^[A-Za-z0-9_-]{1,64}$/.test(key) || key in metadata) return null;
        if (value === undefined) {
            metadata[key] = '';
            continue;
        }
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length > 4096) return null;
        metadata[key] = Buffer.from(value, 'base64').toString('utf8');
    }
    return { byteCount: BigInt(length), metadata };
}

/** For tests: forget the server so a changed environment is read again. */
export function resetTusServerForTests(): void {
    server = null;
}
