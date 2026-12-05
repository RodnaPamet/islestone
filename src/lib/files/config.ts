/**
 * The deployment's file settings, read from `@/env` with their defaults
 * (sub-phase 4.4a; docs/porting/maps/4.4.md, "Storage"; owner decision 453).
 * Server only. The defaults repeat `src/env.ts`'s, because a test's env (the
 * live mock) does not apply the schema's defaults.
 *
 * Written fresh for Islestone.
 */
import path from 'node:path';

import type { FileCeilings } from './limits';
import { env } from '@/env';

export const DEFAULT_FILE_MAX_BYTES = 104_857_600;
export const DEFAULT_FILE_WORKSPACE_MAX_BYTES = 10_737_418_240;
export const DEFAULT_FILE_CHECK_CONCURRENCY = 2;
export const DEFAULT_ATTACHMENT_PURGE_DAYS = 30;
/** A held file nobody allowed is removed this many days after its check (decisions 462 and 463). */
export const HELD_FILE_DAYS = 30;

function positiveInt(raw: unknown, fallback: number): number {
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
}

/** The deployment's ceilings (`FILE_MAX_BYTES`, `FILE_WORKSPACE_MAX_BYTES`). */
export function fileCeilings(): FileCeilings {
    return {
        maxFileBytes: BigInt(positiveInt(env.FILE_MAX_BYTES, DEFAULT_FILE_MAX_BYTES)),
        maxWorkspaceBytes: BigInt(positiveInt(env.FILE_WORKSPACE_MAX_BYTES, DEFAULT_FILE_WORKSPACE_MAX_BYTES)),
    };
}

export function fileCheckConcurrency(): number {
    return Math.min(8, positiveInt(env.FILE_CHECK_CONCURRENCY, DEFAULT_FILE_CHECK_CONCURRENCY));
}

export function attachmentPurgeDays(): number {
    return positiveInt(env.ATTACHMENT_PURGE_DAYS, DEFAULT_ATTACHMENT_PURGE_DAYS);
}

/** The staging directory tus writes into (4.4b) and the check reads from. */
export function uploadStagingRoot(): string {
    // A run-time directory, never a file the server reads at build time: without
    // the ignore Turbopack traces the whole repository into the standalone output.
    return path.resolve(/*turbopackIgnore: true*/ env.FILE_UPLOAD_STAGING_PATH || '.data/uploads');
}

const UPLOAD_ID = /^[a-z0-9]{20,40}$/;

/** The staged bytes of one upload; refuses an id that is not a cuid, so no id walks the tree. */
export function stagedUploadPath(uploadId: string): string {
    if (!UPLOAD_ID.test(uploadId)) throw new Error('Not an upload id');
    return path.join(/*turbopackIgnore: true*/ uploadStagingRoot(), uploadId);
}
