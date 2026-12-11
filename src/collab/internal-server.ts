/**
 * The collaboration server's private HTTP port (sub-phase 4.1b;
 * docs/collaboration.md, "Server-side writes"; ADR 0005 §6.6; owner decision
 * 361). On the internal networks only; Caddy never routes it.
 *
 *   GET  /healthz                         liveness and counts (the container's healthcheck)
 *   POST /internal/pages/:pageId/apply    a signed server-side write (`src/lib/collab/internal.ts`)
 *
 * An apply is refused unless its signature verifies and is fresh (401), its
 * body parses and names the page in the path (400), and the acting person
 * may still edit the page (`authorizeServerWrite`, 403). It is then applied
 * through a direct connection as that person, in one Yjs transaction, and
 * stored before the response: live editors see it at once, and the next
 * store keeps it. Content that does not project over the page schema is a
 * 400 and changes nothing.
 *
 * Versions (4.1e): `saveVersion` asks the store the disconnect runs to record
 * a saved version of the live content and answers it (503 when the store
 * failed); `restoreVersion` reads the version as the person restoring (404
 * when the page holds no such version), takes the live content's projection,
 * replaces it with the version's in one Yjs transaction, and asks the store
 * to record a before-restore version of what it replaced, answering it with
 * the restored version (`stored: false` when the store failed: the restore
 * is in the live document and the next store records it).
 *
 * Canvases (4.2b, `docs/canvas.md`, "Server-side writes"): a canvas takes
 * only the `canvas` change, its operation set checked whole against the live
 * document and applied in one Yjs transaction as the acting person
 * (`applyCanvasOperations`), a refusal a 422 naming its reason that changes
 * nothing; a text page never takes it, and a canvas takes no text change
 * (400 `kind`). A canvas past a cap takes nothing (422). Since 4.2d a canvas
 * takes `saveVersion` and `restoreVersion` too (decision 395): a restore reads
 * the version's records (`canvasVersionRecords`: its state, carried to the
 * current revision and projected over the canvas schema), takes the live
 * canvas's projection and state, and writes the version's records over the
 * live ones in one Yjs transaction (`applyCanvasRestore`: what it lacks
 * added, what differs changed, what it does not hold removed), then asks the
 * store for a before-restore version keeping what it replaced, state and all.
 *
 * Since 4.6a every canvas write is held to the canvas's kind
 * (`Page.canvasKind`, read by `authorizeServerWrite`; decision 401): an
 * operation adding a shape or binding the kind does not admit refuses the
 * set (422 `KIND`), and a restore keeps only what the kind admits.
 *
 * Written fresh for Islestone.
 */
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import * as Y from 'yjs';

import type { CollabServer, DirectConnectionContext, VersionOutcome } from './server';
import { logger } from '@/lib/observability/logger';
import { recordCollabRefusal } from '@/lib/observability/metrics';
import {
    INTERNAL_MAX_BODY_BYTES,
    INTERNAL_SIGNATURE_HEADER,
    INTERNAL_TIMESTAMP_HEADER,
    PageChangeSchema,
    verifyInternalRequest,
} from '@/lib/collab/internal';
import { pageDocumentName } from '@/lib/collab/token';
import { projectDoc, replaceDocContent } from '@/lib/pages/projection';
import { authorizeServerWrite, loadPageVersionForRestore } from '@/app-layer/usecases/page-collaboration';
import { applyCanvasOperations, type CanvasOperationResult } from '@/lib/canvas/operations';
import { projectCanvasDoc } from '@/lib/canvas/projection';
import { applyCanvasRestore, canvasVersionRecords } from '@/lib/canvas/restore';
import { EMPTY_PAGE_CONTENT_JSON } from '@/app-layer/domain/page-version';

function send(res: ServerResponse, status: number, body: Record<string, unknown>): void {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
}

/** The request's body as text, refused past the cap without reading the rest. */
function readBody(req: IncomingMessage): Promise<string | null> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.byteLength;
            if (size > INTERNAL_MAX_BODY_BYTES) {
                resolve(null);
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

async function apply(collab: CollabServer, req: IncomingMessage, res: ServerResponse, pageId: string): Promise<void> {
    const body = await readBody(req);
    if (body === null) return send(res, 413, { error: 'too_large' });
    if (!verifyInternalRequest(body, req.headers[INTERNAL_TIMESTAMP_HEADER], req.headers[INTERNAL_SIGNATURE_HEADER])) {
        recordCollabRefusal('internal_signature');
        return send(res, 401, { error: 'signature' });
    }
    let parsed;
    try {
        parsed = PageChangeSchema.safeParse(JSON.parse(body));
    } catch {
        return send(res, 400, { error: 'body' });
    }
    if (!parsed.success || parsed.data.pageId !== pageId) return send(res, 400, { error: 'body' });
    const change = parsed.data;
    const authorized = await authorizeServerWrite({ tenantId: change.tenantId, userId: change.actorUserId, pageId });
    if (!authorized) {
        recordCollabRefusal('internal_forbidden');
        return send(res, 403, { error: 'forbidden' });
    }
    const ctx = authorized.ctx;
    const context: DirectConnectionContext = { kind: 'direct', tenantId: change.tenantId, pageId, userId: change.actorUserId };
    const documentName = pageDocumentName(change.tenantId, pageId);
    const kind = change.change;
    // A canvas takes its operation set and versions, never a text change; a text page never takes an operation set.
    const canvas = authorized.kind === 'CANVAS';
    if (canvas ? kind.kind === 'replace' : kind.kind === 'canvas') return send(res, 400, { error: 'kind' });

    if (kind.kind === 'canvas') {
        const connection = await collab.hocuspocus.openDirectConnection(documentName, context);
        let result: CanvasOperationResult = { ok: false, reason: 'NO_PAGE' };
        try {
            if (collab.isOverCap(documentName)) {
                result = { ok: false, reason: 'OVER_CAP', cap: 'shapes', count: 0, limit: 0 };
            } else {
                await connection.transact((doc) => {
                    result = applyCanvasOperations(doc, kind.operations, null, authorized.canvasKind);
                });
            }
        } finally {
            // Stores at once; the store keeps what was applied.
            await connection.disconnect();
        }
        const outcome = result as CanvasOperationResult;
        if (!outcome.ok) return send(res, 422, { error: 'canvas', reason: outcome.reason });
        return send(res, 200, { applied: true });
    }

    if (kind.kind === 'saveVersion') {
        const connection = await collab.hocuspocus.openDirectConnection(documentName, context);
        let outcome: Promise<VersionOutcome>;
        try {
            outcome = collab.requestVersion(documentName, { origin: 'SAVED', actorUserId: change.actorUserId, name: kind.name });
        } finally {
            // Stores at once; the store records the version.
            await connection.disconnect();
        }
        const saved = await outcome;
        if (!saved.stored || !saved.version) return send(res, 503, { error: 'unavailable' });
        return send(res, 200, { stored: true, version: saved.version });
    }

    if (kind.kind === 'restoreVersion' && canvas) {
        const version = await loadPageVersionForRestore(ctx, pageId, kind.versionId);
        if (!version) return send(res, 404, { error: 'not_found' });
        const target = canvasVersionRecords(version, authorized.canvasKind);
        if (!target) return send(res, 400, { error: 'content' });
        if (collab.isOverCap(documentName)) return send(res, 422, { error: 'canvas', reason: 'OVER_CAP' });
        const connection = await collab.hocuspocus.openDirectConnection(documentName, context);
        let outcome: Promise<VersionOutcome> | null = null;
        try {
            const editorsBefore = collab.editorsOf(documentName);
            let beforeContentJson = '';
            let beforeState = '';
            await connection.transact((doc) => {
                beforeContentJson = JSON.stringify(projectCanvasDoc(doc, authorized.canvasKind).content);
                beforeState = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
                applyCanvasRestore(doc, target, null);
            });
            outcome = collab.requestVersion(documentName, {
                origin: 'BEFORE_RESTORE',
                actorUserId: change.actorUserId,
                beforeContentJson,
                beforeState,
                editorsBefore: editorsBefore.filter((id) => id !== change.actorUserId),
                restored: { id: version.id, number: version.number },
            });
        } finally {
            await connection.disconnect();
        }
        const stored = await outcome;
        return send(res, 200, {
            applied: true,
            stored: stored.stored,
            version: { id: version.id, number: version.number },
            beforeRestoreVersion: stored.version,
        });
    }

    if (kind.kind === 'restoreVersion') {
        const version = await loadPageVersionForRestore(ctx, pageId, kind.versionId);
        if (!version) return send(res, 404, { error: 'not_found' });
        let target: unknown;
        try {
            target = JSON.parse(version.contentJson);
        } catch {
            return send(res, 400, { error: 'content' });
        }
        const connection = await collab.hocuspocus.openDirectConnection(documentName, context);
        let applied = false;
        let outcome: Promise<VersionOutcome> | null = null;
        try {
            const editorsBefore = collab.editorsOf(documentName);
            let before: string | null = null;
            await connection.transact((doc) => {
                const projected = projectDoc(doc);
                before = projected.ok ? JSON.stringify(projected.contentJson) : null;
                applied = replaceDocContent(doc, target);
            });
            if (applied) {
                if (before === null) logger.warn('collab: the content a restore replaced did not project; its version is empty', { component: 'collab', pageId });
                outcome = collab.requestVersion(documentName, {
                    origin: 'BEFORE_RESTORE',
                    actorUserId: change.actorUserId,
                    beforeContentJson: before ?? EMPTY_PAGE_CONTENT_JSON,
                    editorsBefore: editorsBefore.filter((id) => id !== change.actorUserId),
                    restored: { id: version.id, number: version.number },
                });
            }
        } finally {
            await connection.disconnect();
        }
        if (!applied || !outcome) return send(res, 400, { error: 'content' });
        const stored = await outcome;
        return send(res, 200, {
            applied: true,
            stored: stored.stored,
            version: { id: version.id, number: version.number },
            beforeRestoreVersion: stored.version,
        });
    }

    const connection = await collab.hocuspocus.openDirectConnection(documentName, context);
    let applied = false;
    try {
        await connection.transact((doc) => {
            applied = replaceDocContent(doc, kind.contentJson);
        });
    } finally {
        // Stores at once (Hocuspocus's default for a direct connection's disconnect).
        await connection.disconnect();
    }
    if (!applied) return send(res, 400, { error: 'content' });
    send(res, 200, { applied: true });
}

/** The private listener. `collab` is the running collaboration server. */
export function createInternalServer(collab: CollabServer): HttpServer {
    return createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://internal');
        if (req.method === 'GET' && url.pathname === '/healthz') {
            return send(res, 200, {
                ok: true,
                documents: collab.hocuspocus.getDocumentsCount(),
                connections: collab.hocuspocus.getConnectionsCount(),
            });
        }
        const m = /^\/internal\/pages\/([A-Za-z0-9_-]{1,64})\/apply$/.exec(url.pathname);
        if (req.method === 'POST' && m) {
            apply(collab, req, res, m[1]!).catch((err) => {
                logger.error('collab: a server-side write failed', { component: 'collab', pageId: m[1], error: err instanceof Error ? err.message : String(err) });
                if (!res.headersSent) send(res, 503, { error: 'unavailable' });
            });
            return;
        }
        send(res, 404, { error: 'not_found' });
    });
}
