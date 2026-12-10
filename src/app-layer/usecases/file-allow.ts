/**
 * "Allow this file" and the re-check (sub-phase 4.4c; owner decisions 462,
 * 463 and 520; docs/porting/maps/4.4.md, "Rules no decision names (4.4c, as
 * built)"; ADR 0017 §12; docs/files.md, "Allow this file and the re-check").
 * For a held file on an item, an item's comment, a page or a page's comment
 * alike: the file is reached through one of its attachments, under that
 * parent's view rule.
 *
 * **Allow** ({@link allowHeldFile}): an Owner's act (`admin.tenant_lifecycle`),
 * a person's, with a reason of at least ten characters. In this order:
 *
 *   1. the `FILE_ALLOWED` audit entry, in a transaction of its own, BEFORE
 *      anything changes (a write that then fails leaves the entry: the trail
 *      never lacks an allowance that happened);
 *   2. the bytes copied from `held/` to `files/` in the store, outside any
 *      transaction;
 *   3. the allowance written once (who, when, the encrypted reason, the key's
 *      one move), only while the file is still held and not allowed;
 *   4. the held object deleted.
 *
 * An allowed file is downloaded only: no preview or thumbnail is ever made of
 * a file that was not found clean. It is never held again and the allowance
 * is never taken back (the trigger `stored_file_write_once`).
 *
 * **Re-check** ({@link requestFileRecheck}, {@link recheckHeldFile}): anyone
 * who sees a held file that is not allowed may ask; the `file-recheck` job
 * scans the held bytes again, as the person re-resolved when it runs. CLEAN
 * makes the file available (the key moves, the thumbnail is queued); a file
 * that could not be checked and is now found infected becomes QUARANTINED;
 * any other answer changes nothing. A re-check never restarts the 30 days
 * after which a held file is removed.
 *
 * The audit order and the reason's length follow inflect-compliance's
 * `file-quarantine.ts` (copied and adapted, PROVENANCE.md); the re-check is
 * written fresh.
 */
import { createHash } from 'node:crypto';

import { logEvent } from '../events/audit';
import { mayAllowFiles } from '../policies/attachment.policies';
import { assertActingAsPerson } from '../policies/person-only.policies';
import { FileRepository } from '../repositories/FileRepository';
import type { RequestContext } from '../types';
import { ITEM_FILE_READS, refuseFileWrite, type FileReadScope } from './attachment';
import { runInTenantContext } from '@/lib/db-context';
import { AppError, badRequest, ConflictError } from '@/lib/errors/types';
import { ALLOW_REASON_MAX, ALLOW_REASON_MIN } from '@/lib/files/attachments';
import type { FileScanner } from '@/lib/files/clamd';
import { resolveScanner } from '@/lib/files/scanner';
import { scannerAnswers } from '@/lib/files/scanner-health';
import { logger } from '@/lib/observability/logger';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { getStorageByName, type FileStorage } from '@/lib/storage';
import { isHeldKey } from '@/lib/storage/keys';

function notHeld(): ConflictError {
    return new ConflictError('This file is not held.', { reason: 'FILE_NOT_HELD' });
}

/** A held key's twin under `files/` (the one move the write-once trigger admits). */
export function availableKeyOf(heldKey: string): string {
    if (!isHeldKey(heldKey)) throw new Error('availableKeyOf: not a held key');
    return heldKey.replace('/held/', '/files/');
}

interface HeldFile {
    attachmentId: string;
    parent: { workItemId: string | null; pageId: string | null; commentId: string | null };
    id: string;
    check: 'QUARANTINED' | 'UNCHECKED';
    storageKey: string;
    provider: Parameters<typeof getStorageByName>[0];
    byteCount: bigint;
}

/** The held, not allowed file behind an attachment the caller may see; 404 or 409 `FILE_NOT_HELD` otherwise. */
async function loadHeld(ctx: RequestContext, attachmentId: string, scope: FileReadScope): Promise<HeldFile> {
    const row = await runInTenantContext(ctx, (db) => scope.load(db, ctx, attachmentId));
    const file = row.storedFile;
    if ((file.check !== 'QUARANTINED' && file.check !== 'UNCHECKED') || file.allowedAt !== null || !file.storageKey || !isHeldKey(file.storageKey)) throw notHeld();
    return {
        attachmentId: row.id,
        parent: { workItemId: row.workItemId, pageId: row.pageId, commentId: row.commentId },
        id: file.id,
        check: file.check,
        storageKey: file.storageKey,
        provider: file.provider,
        byteCount: file.byteCount,
    };
}

export interface AllowFileInput {
    reason: string;
}

/**
 * `POST /files/:attachmentId/allow` (and a page's twin): "Allow this file".
 * See the module's order. The reason is sanitised and stored encrypted
 * (`StoredFile.allowReason`); the audit entry says how long it is, never what
 * it says.
 */
export async function allowHeldFile(
    ctx: RequestContext,
    attachmentId: string,
    input: AllowFileInput,
    deps: { scope?: FileReadScope; storage?: FileStorage; now?: () => Date } = {},
): Promise<{ allowed: true }> {
    const scope = deps.scope ?? ITEM_FILE_READS;
    scope.assertRead(ctx);
    assertActingAsPerson(ctx, 'Allowing a file');
    if (!mayAllowFiles(ctx)) await refuseFileWrite(ctx, 'Attachment', attachmentId, 'ALLOW_NEEDS_OWNER', 'Only a workspace owner can allow a held file.');
    const reason = sanitizePlainText(input.reason).trim();
    if (reason.length < ALLOW_REASON_MIN || reason.length > ALLOW_REASON_MAX) {
        throw badRequest(`Say why this file is safe, in ${ALLOW_REASON_MIN} to ${ALLOW_REASON_MAX} characters.`, { reason: 'ALLOW_REASON' });
    }
    const held = await loadHeld(ctx, attachmentId, scope);
    const storage = deps.storage ?? getStorageByName(held.provider);
    const toKey = availableKeyOf(held.storageKey);

    // 1. The trail, before anything changes.
    await runInTenantContext(ctx, (db) =>
        logEvent(db, ctx, {
            action: 'FILE_ALLOWED',
            entityType: 'StoredFile',
            entityId: held.id,
            details: 'A workspace owner allowed a held file',
            detailsJson: { category: 'status_change', entityName: 'StoredFile', fromStatus: held.check, toStatus: 'ALLOWED' },
            metadata: { attachmentId: held.attachmentId, ...held.parent, check: held.check, byteCount: Number(held.byteCount), reasonLength: reason.length },
        }),
    );

    // 2. The bytes, outside any transaction.
    await storage.copy(held.storageKey, toKey);

    // 3. The allowance, once.
    const written = await runInTenantContext(ctx, async (db) => {
        const count = await FileRepository.allowFile(db, ctx, held.id, {
            allowedAt: (deps.now ?? (() => new Date()))(),
            allowedByUserId: ctx.userId,
            allowReason: reason,
            fromKey: held.storageKey,
            toKey,
        });
        if (count === 1) await FileRepository.clearUploadsHeld(db, ctx, held.id);
        return count === 1;
    });
    if (!written) {
        // Lost to a re-check that found it clean (the same key), a removal or another allowance.
        const still = await runInTenantContext(ctx, (db) => FileRepository.findFile(db, ctx, held.id));
        if (!still || still.storageKey !== toKey) await storage.delete(toKey).catch(() => undefined);
        throw notHeld();
    }

    // 4. The held copy goes; a failure leaves an object nothing reads or serves.
    await storage.delete(held.storageKey).catch((err: unknown) => {
        logger.error('file allow: the held object was not deleted', { component: 'files', storedFileId: held.id, error: err instanceof Error ? err.name : 'unknown' });
    });
    logger.info('file allowed', { component: 'files', storedFileId: held.id, check: held.check });
    return { allowed: true };
}

/**
 * `POST /files/:attachmentId/recheck` (and a page's twin): ask for a re-check
 * of a held file that is not allowed. A person's act; anyone who sees the
 * file. `enqueueRecheck` queues `file-recheck` once per file and hour.
 */
export async function requestFileRecheck(
    ctx: RequestContext,
    attachmentId: string,
    deps: { scope?: FileReadScope; enqueueRecheck: (payload: { storedFileId: string; attachmentId: string; /** The start of the hour the request was made in, epoch ms: one re-check per file and hour. */ hour: number }) => Promise<void>; now?: () => Date },
): Promise<{ queued: true }> {
    const scope = deps.scope ?? ITEM_FILE_READS;
    scope.assertRead(ctx);
    assertActingAsPerson(ctx, 'Asking for a re-check');
    const held = await loadHeld(ctx, attachmentId, scope);
    if (!(await scannerAnswers())) {
        throw new AppError('Files cannot be checked for malware right now. Try again in a few minutes.', 'SERVICE_UNAVAILABLE', 503, true, { reason: 'FILE_CHECKS_UNAVAILABLE' });
    }
    await runInTenantContext(ctx, (db) =>
        logEvent(db, ctx, {
            action: 'FILE_RECHECK_REQUESTED',
            entityType: 'StoredFile',
            entityId: held.id,
            details: 'A re-check of a held file was asked for',
            detailsJson: { category: 'custom', event: 'file_recheck_requested' },
            metadata: { attachmentId: held.attachmentId, ...held.parent, check: held.check },
        }),
    );
    const now = (deps.now ?? (() => new Date()))();
    await deps.enqueueRecheck({ storedFileId: held.id, attachmentId: held.attachmentId, hour: Math.floor(now.getTime() / 3_600_000) * 3_600_000 });
    return { queued: true };
}

export type FileRecheckOutcome = 'NOT_HELD' | 'NO_SCANNER' | 'NO_ANSWER' | 'MISMATCH' | 'UNCHANGED' | 'CLEAN' | 'QUARANTINED' | 'LOST';

/** Scan the held bytes once from the store, hashing them on the way. */
async function scanHeld(scanner: FileScanner, storage: FileStorage, key: string, byteCount: number) {
    const hash = createHash('sha256');
    let bytesRead = 0;
    async function* hashed(): AsyncIterable<Buffer> {
        for await (const chunk of storage.readStream(key)) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            hash.update(buf);
            bytesRead += buf.length;
            yield buf;
        }
    }
    const verdict = await scanner.scan(hashed(), byteCount);
    return { verdict, sha256: hash.digest('hex'), bytesRead };
}

/**
 * The `file-recheck` job's body, as the person who asked (re-resolved by the
 * job; the file is reached again under its parent's view rule, so a person
 * who no longer sees it changes nothing). No byte is read or written inside a
 * transaction.
 */
export async function recheckHeldFile(
    ctx: RequestContext,
    attachmentId: string,
    scopeOf: (parent: { pageId: string | null }) => FileReadScope,
    deps: { scanner?: FileScanner | null; storage?: FileStorage; now?: () => Date; afterClean?: (storedFileId: string) => Promise<void> } = {},
): Promise<FileRecheckOutcome> {
    let held: HeldFile;
    try {
        const parent = await runInTenantContext(ctx, (db) => FileRepository.findAttachment(db, ctx, attachmentId));
        if (!parent) return 'NOT_HELD';
        held = await loadHeld(ctx, attachmentId, scopeOf(parent));
    } catch (err) {
        if (err instanceof AppError) return 'NOT_HELD';
        throw err;
    }
    const scanner = deps.scanner === undefined ? resolveScanner() : deps.scanner;
    if (!scanner) return 'NO_SCANNER';
    const storage = deps.storage ?? getStorageByName(held.provider);
    const stored = await runInTenantContext(ctx, (db) => FileRepository.findFile(db, ctx, held.id));
    if (!stored) return 'NOT_HELD';

    const scan = await scanHeld(scanner, storage, held.storageKey, Number(held.byteCount));
    if (scan.verdict.kind === 'ERROR') return 'NO_ANSWER';
    if (BigInt(scan.bytesRead) !== held.byteCount || (stored.sha256 !== null && scan.sha256 !== stored.sha256)) {
        logger.error('file recheck: the held bytes are not the bytes that were checked', { component: 'files', storedFileId: held.id });
        return 'MISMATCH';
    }
    const verdict = scan.verdict;
    const engine = verdict.engine.slice(0, 200);
    const to: 'CLEAN' | 'QUARANTINED' | null = verdict.kind === 'CLEAN' ? 'CLEAN' : verdict.kind === 'FOUND' && held.check === 'UNCHECKED' ? 'QUARANTINED' : null;

    const audit = (toCheck: string, changed: boolean) =>
        runInTenantContext(ctx, (db) =>
            logEvent(db, ctx, {
                action: 'FILE_RECHECKED',
                entityType: 'StoredFile',
                entityId: held.id,
                details: changed ? `A re-check changed a held file to ${toCheck}` : 'A re-check left a held file as it was',
                detailsJson: { category: 'status_change', entityName: 'StoredFile', fromStatus: held.check, toStatus: toCheck },
                metadata: { attachmentId: held.attachmentId, ...held.parent, engine, verdict: verdict.kind },
            }),
        );

    if (to === null) {
        await audit(held.check, false);
        return 'UNCHANGED';
    }
    if (to === 'QUARANTINED') {
        const count = await runInTenantContext(ctx, (db) => FileRepository.finishRecheck(db, ctx, held.id, { check: held.check, storageKey: held.storageKey }, { check: 'QUARANTINED', checkEngine: engine }));
        if (count !== 1) return 'LOST';
        await audit('QUARANTINED', true);
        return 'QUARANTINED';
    }
    const toKey = availableKeyOf(held.storageKey);
    await storage.copy(held.storageKey, toKey);
    const promoted = await runInTenantContext(ctx, async (db) => {
        const count = await FileRepository.finishRecheck(
            db,
            ctx,
            held.id,
            { check: held.check, storageKey: held.storageKey },
            { check: 'CLEAN', storageKey: toKey, checkEngine: engine, checkedAt: (deps.now ?? (() => new Date()))() },
        );
        if (count === 1) await FileRepository.clearUploadsHeld(db, ctx, held.id);
        return count === 1;
    });
    if (!promoted) {
        const still = await runInTenantContext(ctx, (db) => FileRepository.findFile(db, ctx, held.id));
        if (!still || still.storageKey !== toKey) await storage.delete(toKey).catch(() => undefined);
        return 'LOST';
    }
    await audit('CLEAN', true);
    await storage.delete(held.storageKey).catch((err: unknown) => {
        logger.error('file recheck: the held object was not deleted', { component: 'files', storedFileId: held.id, error: err instanceof Error ? err.name : 'unknown' });
    });
    if (deps.afterClean) await deps.afterClean(held.id);
    return 'CLEAN';
}
