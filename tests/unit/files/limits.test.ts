/**
 * File limits and usage arithmetic (sub-phase 4.4a; owner decision 453).
 * The property: no sequence of reservations, promotions, returns and
 * removals takes usage below zero or the reserved-and-stored total past the
 * workspace's limit, and a ceiling lowered later wins at read time.
 */
import fc from 'fast-check';

import { effectiveLimits, limitsRefusal, promote, release, remove, reserve, reserveGenerated, type FileUsage } from '@/lib/files/limits';

const MB = 1024n * 1024n;
const ceilings = { maxFileBytes: 100n * MB, maxWorkspaceBytes: 10_240n * MB };

describe('effectiveLimits', () => {
    it('takes the smaller of the workspace limit and the ceiling', () => {
        expect(effectiveLimits(ceilings, null)).toEqual(ceilings);
        expect(effectiveLimits(ceilings, { maxFileBytes: 10n * MB, maxWorkspaceBytes: null })).toEqual({ maxFileBytes: 10n * MB, maxWorkspaceBytes: ceilings.maxWorkspaceBytes });
        // A ceiling lowered after the workspace saved a higher limit wins.
        expect(effectiveLimits({ maxFileBytes: 5n * MB, maxWorkspaceBytes: 50n * MB }, { maxFileBytes: 10n * MB, maxWorkspaceBytes: 100n * MB })).toEqual({ maxFileBytes: 5n * MB, maxWorkspaceBytes: 50n * MB });
    });
});

describe('limitsRefusal', () => {
    it('refuses a limit above the ceiling, a file limit above the total and a non-positive limit', () => {
        expect(limitsRefusal(ceilings, { maxFileBytes: 200n * MB, maxWorkspaceBytes: null })).toBe('FILE_LIMIT_ABOVE_CEILING');
        expect(limitsRefusal(ceilings, { maxFileBytes: null, maxWorkspaceBytes: 20_000n * MB })).toBe('WORKSPACE_LIMIT_ABOVE_CEILING');
        expect(limitsRefusal(ceilings, { maxFileBytes: 50n * MB, maxWorkspaceBytes: 10n * MB })).toBe('FILE_LIMIT_ABOVE_WORKSPACE_LIMIT');
        expect(limitsRefusal(ceilings, { maxFileBytes: 0n, maxWorkspaceBytes: null })).toBe('LIMIT_NOT_POSITIVE');
        expect(limitsRefusal(ceilings, { maxFileBytes: null, maxWorkspaceBytes: null })).toBeNull();
        expect(limitsRefusal(ceilings, { maxFileBytes: 10n * MB, maxWorkspaceBytes: 1_000n * MB })).toBeNull();
    });
});

describe('reserve', () => {
    it('refuses past the per-file limit and past the total', () => {
        const usage = { byteCount: 0n, reservedByteCount: 0n };
        const small = { maxFileBytes: 10n, maxWorkspaceBytes: 25n };
        expect(reserve(usage, small, 11n)).toEqual({ ok: false, reason: 'TOO_LARGE' });
        expect(reserve(usage, small, 0n)).toEqual({ ok: false, reason: 'TOO_LARGE' });
        expect(reserve({ byteCount: 10n, reservedByteCount: 10n }, small, 6n)).toEqual({ ok: false, reason: 'LIMIT_REACHED' });
        expect(reserve({ byteCount: 10n, reservedByteCount: 10n }, small, 5n)).toEqual({ ok: true, usage: { byteCount: 10n, reservedByteCount: 15n } });
    });
});

describe('reserveGenerated (4.5c: a checklist record\'s PDF)', () => {
    it("is reserved past the workspace's total and counted, never past the deployment's per-file ceiling", () => {
        const full = { byteCount: ceilings.maxWorkspaceBytes, reservedByteCount: 0n };
        expect(reserve(full, ceilings, 10n * MB)).toEqual({ ok: false, reason: 'LIMIT_REACHED' });
        expect(reserveGenerated(full, ceilings, 10n * MB)).toEqual({ ok: true, usage: { byteCount: ceilings.maxWorkspaceBytes, reservedByteCount: 10n * MB } });
        expect(reserveGenerated(full, ceilings, ceilings.maxFileBytes)).toMatchObject({ ok: true });
        expect(reserveGenerated(full, ceilings, ceilings.maxFileBytes + 1n)).toEqual({ ok: false, reason: 'TOO_LARGE' });
        expect(reserveGenerated(full, ceilings, 0n)).toEqual({ ok: false, reason: 'TOO_LARGE' });
    });
});

type Op = { kind: 'reserve' | 'promote' | 'release' | 'remove'; bytes: number };

describe('usage arithmetic (property)', () => {
    it('never goes below zero or past the total, whatever the order', () => {
        const limits = { maxFileBytes: 50n, maxWorkspaceBytes: 200n };
        fc.assert(
            fc.property(
                fc.array(fc.record({ kind: fc.constantFrom<Op['kind']>('reserve', 'promote', 'release', 'remove'), bytes: fc.integer({ min: 0, max: 80 }) }), { maxLength: 200 }),
                (ops) => {
                    let usage: FileUsage = { byteCount: 0n, reservedByteCount: 0n };
                    for (const op of ops) {
                        const bytes = BigInt(op.bytes);
                        if (op.kind === 'reserve') {
                            const r = reserve(usage, limits, bytes);
                            if (r.ok) usage = r.usage;
                        } else if (op.kind === 'promote') usage = promote(usage, bytes);
                        else if (op.kind === 'release') usage = release(usage, bytes);
                        else usage = remove(usage, bytes);
                        expect(usage.byteCount >= 0n && usage.reservedByteCount >= 0n).toBe(true);
                        expect(usage.byteCount + usage.reservedByteCount <= limits.maxWorkspaceBytes).toBe(true);
                    }
                },
            ),
        );
    });

    it('moves a promoted reservation to stored bytes, unchanged in total', () => {
        expect(promote({ byteCount: 5n, reservedByteCount: 7n }, 7n)).toEqual({ byteCount: 12n, reservedByteCount: 0n });
        expect(release({ byteCount: 5n, reservedByteCount: 7n }, 7n)).toEqual({ byteCount: 5n, reservedByteCount: 0n });
        expect(remove({ byteCount: 5n, reservedByteCount: 7n }, 5n)).toEqual({ byteCount: 0n, reservedByteCount: 7n });
    });
});
