/**
 * The removal drain (sub-phase 4.4a; docs/porting/maps/4.4.md, "StoredFileRemoval"
 * and "Jobs"; docs/files.md, "Removal").
 *
 * `StoredFileRemoval` rows are written only by the trigger on a stored
 * file's delete, one per object key. The drain deletes each object from the
 * provider that wrote it (a delete is idempotent; a missing object counts as
 * done), then the row, in pages of 200:
 *
 *   - per live workspace, in its own context as its system user;
 *   - then the rows of workspaces that are gone, under the named bypass
 *     `file-removal-orphans` (the rows have no FK and outlive the workspace).
 *
 * Every key is checked to belong to its row's workspace (`assertTenantKey`)
 * before it is deleted. A key whose provider is not configured here stays
 * queued and is reported. Written fresh for Islestone.
 */
import { buildTenantSystemJobContext } from '../context-system';
import { FileRepository, FILE_REMOVAL_PAGE, type RemovalRow } from '../repositories/FileRepository';
import { runInTenantContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';
import { assertTenantKey, configuredStorageName, getStorageByName, storageNameOf, type FileStorage } from '@/lib/storage';

/** At most this many pages per workspace a run; the next run continues. */
const MAX_PAGES_PER_WORKSPACE = 50;

export interface FileRemovalResult {
    workspaces: number;
    removed: number;
    kept: number;
}

export interface FileRemovalDeps {
    /** The store for a row's provider; the configured provider of that name when absent. */
    storageFor?: (row: RemovalRow) => FileStorage | null;
}

function defaultStorageFor(row: RemovalRow): FileStorage | null {
    const name = storageNameOf(row.provider);
    // The local provider needs only a path, so it is always reachable; S3
    // needs its configuration, which is present only when S3 is configured.
    if (name === 's3' && configuredStorageName() !== 's3') return null;
    return getStorageByName(name);
}

/** Delete one page's objects; returns the ids whose objects are gone. */
async function deleteObjects(rows: RemovalRow[], storageFor: (row: RemovalRow) => FileStorage | null): Promise<{ done: bigint[]; kept: number }> {
    const done: bigint[] = [];
    let kept = 0;
    for (const row of rows) {
        const storage = storageFor(row);
        if (!storage) {
            kept += 1;
            continue;
        }
        try {
            assertTenantKey(row.storageKey, row.tenantId);
            // guardrail-allow: n+1 — one object delete per queued key, bounded by the page
            await storage.delete(row.storageKey);
            done.push(row.id);
        } catch (err) {
            kept += 1;
            logger.warn('file removal: object not deleted; kept for the next run', { component: 'files', removalId: String(row.id), error: err instanceof Error ? err.name : 'unknown' });
        }
    }
    return { done, kept };
}

export async function drainFileRemovals(options: { tenantId?: string } = {}, deps: FileRemovalDeps = {}): Promise<FileRemovalResult> {
    const storageFor = deps.storageFor ?? defaultStorageFor;
    const { live, gone } = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => FileRepository.workspacesWithRemovals(db));
    const result: FileRemovalResult = { workspaces: 0, removed: 0, kept: 0 };
    for (const tenantId of live) {
        if (options.tenantId && tenantId !== options.tenantId) continue;
        const ctx = await buildTenantSystemJobContext({ tenantId, job: 'file-removal' });
        result.workspaces += 1;
        for (let page = 0; page < MAX_PAGES_PER_WORKSPACE; page += 1) {
            const rows = await runInTenantContext(ctx, (db) => FileRepository.removalPage(db, ctx));
            if (rows.length === 0) break;
            const { done, kept } = await deleteObjects(rows, storageFor);
            result.kept += kept;
            if (done.length > 0) result.removed += await runInTenantContext(ctx, (db) => FileRepository.deleteRemovals(db, done));
            if (done.length === 0 || rows.length < FILE_REMOVAL_PAGE) break;
        }
    }
    if (!options.tenantId && gone.length > 0) {
        result.workspaces += gone.length;
        for (let page = 0; page < MAX_PAGES_PER_WORKSPACE; page += 1) {
            const rows = await runWithoutRls({ reason: 'file-removal-orphans' }, (db) => FileRepository.orphanRemovalPage(db, gone));
            if (rows.length === 0) break;
            const { done, kept } = await deleteObjects(rows, storageFor);
            result.kept += kept;
            if (done.length > 0) result.removed += await runWithoutRls({ reason: 'file-removal-orphans' }, (db) => FileRepository.deleteRemovals(db, done));
            if (done.length === 0 || rows.length < FILE_REMOVAL_PAGE) break;
        }
    }
    logger.info('file removal finished', { component: 'files', ...result });
    return result;
}
