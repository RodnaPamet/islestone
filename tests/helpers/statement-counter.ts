/**
 * Counts the statements this process sends to Postgres (owner decision 783,
 * sub-phase 5.4a), for an integration test that holds a path to a number of
 * statements without `pg_stat_statements`, which CI's Integration job does
 * not load. Every statement goes through `pg`'s `Client.prototype.query`
 * (`@prisma/adapter-pg`, a pool's `query` included), so wrapping it sees them
 * all. Counted as `pg_stat_statements` counts them in the perf project
 * (`track_utility = off`): utility statements (BEGIN, COMMIT, ROLLBACK, SET,
 * SAVEPOINT, RELEASE, …) are left out, and `SELECT set_config(…)`, a tenant
 * transaction's own statement, is counted.
 *
 * Written fresh for Islestone.
 */
import { Client } from 'pg';

const UTILITY = /^\s*(BEGIN|COMMIT|ROLLBACK|SET|RESET|SAVEPOINT|RELEASE|START\s+TRANSACTION|END|DEALLOCATE|DISCARD)\b/i;

export interface StatementCounter {
    /** The non-utility statements sent since the counter started or was last reset, in order. */
    readonly statements: readonly string[];
    reset(): void;
    /** Stop counting and restore `Client.prototype.query`. */
    stop(): void;
}

function textOf(arg: unknown): string | null {
    if (typeof arg === 'string') return arg;
    if (arg && typeof arg === 'object' && typeof (arg as { text?: unknown }).text === 'string') return (arg as { text: string }).text;
    return null;
}

/** Start counting. One counter at a time. */
export function startStatementCounter(): StatementCounter {
    const proto = Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
    const original = proto.query;
    const statements: string[] = [];
    proto.query = function counted(this: unknown, ...args: unknown[]) {
        const text = textOf(args[0]);
        if (text !== null && !UTILITY.test(text)) statements.push(text);
        return original.apply(this, args);
    };
    return {
        statements,
        reset: () => {
            statements.length = 0;
        },
        stop: () => {
            proto.query = original;
        },
    };
}
