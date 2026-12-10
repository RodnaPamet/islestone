/**
 * File limits and usage arithmetic (sub-phase 4.4a; owner decision 453; ADR
 * 0017 "limits under a ceiling"). Pure and client-safe: Settings → Files reads
 * the effective limits, the usecases decide reservations with them, and the
 * property test holds that no sequence of reservations, promotions, returns
 * and removals takes usage below zero or past the workspace's limit.
 *
 * A workspace's limit may be lowered, never raised, under the deployment's
 * ceiling (`FILE_MAX_BYTES`, `FILE_WORKSPACE_MAX_BYTES`); a ceiling lowered
 * later wins at read time, so the effective limit is always the smaller.
 * Bytes are `bigint` here, as in the database: 10 GB fits a number, 8.1's
 * plans may not. Written fresh for Islestone.
 */

export interface FileCeilings {
    maxFileBytes: bigint;
    maxWorkspaceBytes: bigint;
}

export interface WorkspaceFileLimits {
    maxFileBytes: bigint | null;
    maxWorkspaceBytes: bigint | null;
}

export interface FileUsage {
    byteCount: bigint;
    reservedByteCount: bigint;
}

/** The limits in force: each the smaller of the workspace's and the ceiling. */
export function effectiveLimits(ceilings: FileCeilings, workspace: WorkspaceFileLimits | null): FileCeilings {
    const min = (a: bigint, b: bigint | null) => (b !== null && b < a ? b : a);
    return {
        maxFileBytes: min(ceilings.maxFileBytes, workspace?.maxFileBytes ?? null),
        maxWorkspaceBytes: min(ceilings.maxWorkspaceBytes, workspace?.maxWorkspaceBytes ?? null),
    };
}

/** Why a workspace's limits cannot be saved, or `null`. */
export function limitsRefusal(ceilings: FileCeilings, next: WorkspaceFileLimits): 'FILE_LIMIT_ABOVE_CEILING' | 'WORKSPACE_LIMIT_ABOVE_CEILING' | 'FILE_LIMIT_ABOVE_WORKSPACE_LIMIT' | 'LIMIT_NOT_POSITIVE' | null {
    if ((next.maxFileBytes !== null && next.maxFileBytes <= 0n) || (next.maxWorkspaceBytes !== null && next.maxWorkspaceBytes <= 0n)) {
        return 'LIMIT_NOT_POSITIVE';
    }
    if (next.maxFileBytes !== null && next.maxFileBytes > ceilings.maxFileBytes) return 'FILE_LIMIT_ABOVE_CEILING';
    if (next.maxWorkspaceBytes !== null && next.maxWorkspaceBytes > ceilings.maxWorkspaceBytes) return 'WORKSPACE_LIMIT_ABOVE_CEILING';
    const effective = effectiveLimits(ceilings, next);
    if (effective.maxFileBytes > effective.maxWorkspaceBytes) return 'FILE_LIMIT_ABOVE_WORKSPACE_LIMIT';
    return null;
}

export type ReservationOutcome =
    | { ok: true; usage: FileUsage }
    | { ok: false; reason: 'TOO_LARGE' | 'LIMIT_REACHED' };

/** Reserve `bytes` for an upload: refused past the per-file limit or the workspace's total. */
export function reserve(usage: FileUsage, limits: FileCeilings, bytes: bigint): ReservationOutcome {
    if (bytes <= 0n || bytes > limits.maxFileBytes) return { ok: false, reason: 'TOO_LARGE' };
    if (usage.byteCount + usage.reservedByteCount + bytes > limits.maxWorkspaceBytes) return { ok: false, reason: 'LIMIT_REACHED' };
    return { ok: true, usage: { byteCount: usage.byteCount, reservedByteCount: usage.reservedByteCount + bytes } };
}

/**
 * A file Islestone makes itself (4.5c: a completed checklist record's PDF,
 * placement GENERATED): reserved past the workspace's total and past its own
 * per-file limit, and counted (decision 474: "a workspace at its limit still
 * gets its PDF"), but never past the deployment's per-file ceiling, which is
 * the scanner's limit too: a file above it could never be checked.
 */
export function reserveGenerated(usage: FileUsage, ceilings: FileCeilings, bytes: bigint): ReservationOutcome {
    if (bytes <= 0n || bytes > ceilings.maxFileBytes) return { ok: false, reason: 'TOO_LARGE' };
    return { ok: true, usage: { byteCount: usage.byteCount, reservedByteCount: usage.reservedByteCount + bytes } };
}

/** A stored upload's reservation becomes stored bytes. */
export function promote(usage: FileUsage, bytes: bigint): FileUsage {
    const moved = bytes < usage.reservedByteCount ? bytes : usage.reservedByteCount;
    return { byteCount: usage.byteCount + moved, reservedByteCount: usage.reservedByteCount - moved };
}

/** A refused or expired upload returns its reservation. */
export function release(usage: FileUsage, bytes: bigint): FileUsage {
    const back = bytes < usage.reservedByteCount ? bytes : usage.reservedByteCount;
    return { byteCount: usage.byteCount, reservedByteCount: usage.reservedByteCount - back };
}

/** A removed stored file's bytes leave the workspace's usage. */
export function remove(usage: FileUsage, bytes: bigint): FileUsage {
    const gone = bytes < usage.byteCount ? bytes : usage.byteCount;
    return { byteCount: usage.byteCount - gone, reservedByteCount: usage.reservedByteCount };
}
