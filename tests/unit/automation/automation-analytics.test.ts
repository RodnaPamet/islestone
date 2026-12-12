/**
 * The Analytics tab's figures (sub-phase 5.1b): executions per day by
 * status, rates over finished executions only (Skipped is neutral, the map's
 * rule 6), each rule's count and average time, and the commonest codes.
 */
import { summariseExecutions } from '@/app-layer/usecases/automation-analytics';

const at = (iso: string) => new Date(iso);
function row(ruleId: string, status: string, created: string, opts: { reason?: string; ms?: number } = {}) {
    const createdAt = at(created);
    return {
        ruleId,
        status,
        failureReason: opts.reason ?? null,
        startedAt: opts.ms === undefined ? null : createdAt,
        finishedAt: opts.ms === undefined ? null : new Date(createdAt.getTime() + opts.ms),
        createdAt,
    };
}

describe('summariseExecutions', () => {
    it('bins by UTC day, counts statuses and rates over finished executions only', () => {
        const s = summariseExecutions([
            row('a', 'SUCCEEDED', '2026-12-02T10:00:00Z', { ms: 100 }),
            row('a', 'FAILED', '2026-12-02T23:59:00Z', { reason: 'FIELD_SET_UNMET', ms: 300 }),
            row('b', 'SKIPPED', '2026-12-01T09:00:00Z', { reason: 'CONDITIONS_NOT_MET' }),
            row('b', 'TIMED_OUT', '2026-12-01T09:30:00Z'),
            row('b', 'PENDING', '2026-12-03T00:00:00Z'),
        ]);
        expect(s.executions).toEqual([
            { date: '2026-12-01', succeeded: 0, failed: 1, skipped: 1, other: 0 },
            { date: '2026-12-02', succeeded: 1, failed: 1, skipped: 0, other: 0 },
            { date: '2026-12-03', succeeded: 0, failed: 0, skipped: 0, other: 1 },
        ]);
        expect(s.totalExecutions).toBe(5);
        expect(s.finishedExecutions).toBe(2);
        expect(s.successRate).toBe(50);
        expect(s.failureRate).toBe(50);
        expect(s.reasons).toEqual([
            { code: 'CONDITIONS_NOT_MET', count: 1 },
            { code: 'FIELD_SET_UNMET', count: 1 },
            { code: 'TIMED_OUT', count: 1 },
        ]);
        expect(s.perRule.get('a')).toEqual({ count: 2, failed: 1, succeeded: 1, durationMs: 400, finished: 2 });
        expect(s.perRule.get('b')!.finished).toBe(0);
    });

    it('says nothing about rates when nothing finished, rather than 0 % or 100 %', () => {
        const s = summariseExecutions([row('a', 'SKIPPED', '2026-12-02T10:00:00Z')]);
        expect(s.successRate).toBeNull();
        expect(s.failureRate).toBeNull();
        expect(summariseExecutions([]).executions).toEqual([]);
    });
});
