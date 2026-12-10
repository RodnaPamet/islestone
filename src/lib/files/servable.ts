/**
 * The servable predicate (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Downloads and previews", step 4; rule 1, "one mode, strict"; owner
 * decisions 462 and 463). Every route that streams or redirects a stored
 * object asks {@link assertServable} first
 * (`tests/guards/file-servable-seam.test.ts`): a file is served only when its
 * check is CLEAN, or a person allowed it; a PENDING file is 409
 * `FILE_CHECKING` and a QUARANTINED or UNCHECKED one 403 `FILE_HELD`, to
 * every role. A held key is never served whatever its row says.
 *
 * Written fresh for Islestone.
 */
import type { FileCheck } from '@prisma/client';

import { AppError } from '@/lib/errors/types';
import { isHeldKey } from '@/lib/storage/keys';

export interface ServableFile {
    check: FileCheck;
    allowedAt: Date | null;
    storageKey: string | null;
}

export type ServableRefusal = 'FILE_CHECKING' | 'FILE_HELD';

/** Why a file may not be served, or `null` when it may. */
export function servableRefusal(file: ServableFile): ServableRefusal | null {
    if (file.check === 'PENDING' || !file.storageKey) return 'FILE_CHECKING';
    if (isHeldKey(file.storageKey)) return 'FILE_HELD';
    if (file.check === 'CLEAN') return null;
    return file.allowedAt ? null : 'FILE_HELD';
}

/** Throws unless the file may be served; narrows its key. */
export function assertServable<T extends ServableFile>(file: T): asserts file is T & { storageKey: string } {
    const refusal = servableRefusal(file);
    if (refusal === 'FILE_CHECKING') {
        throw new AppError('This file is still being checked for malware.', 'CONFLICT', 409, true, { reason: 'FILE_CHECKING' });
    }
    if (refusal === 'FILE_HELD') {
        throw new AppError('This file is held: it was quarantined or could not be checked for malware.', 'FORBIDDEN', 403, true, { reason: 'FILE_HELD' });
    }
}
