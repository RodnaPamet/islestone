/**
 * The audit extension in `src/lib/prisma.ts` writes an `entity_lifecycle` row
 * for every write except to the models in `EXCLUDED_MODELS`. Each entry
 * removes a table from the audit trail, so each one is an owner decision:
 *
 * - `AuditLog`: the extension must not audit its own writes (recursion).
 * - `CalendarSyncedEvent`: calendar sync's bookkeeping of what it pushed
 *   (3.3b, owner decision 2026-11-26).
 * - `ApiIdempotentRequest`: the public API's idempotency bookkeeping (5.2b,
 *   owner decision 681).
 * - `WebhookDelivery`, `WebhookDeliveryAttempt`: the webhook engine's
 *   bookkeeping of each delivery and attempt (5.2c, built as the option put
 *   to the owner with the sub-phase; the webhook's own acts stay audited).
 * - `AutomationExecution`: the automation engine's execution log, its
 *   record, claim and settle (5.1d, owner decision 778; what an action
 *   changes stays audited by the usecase it runs).
 * - `EmailCommentAddress` and `InboundCommentEmail`: comment by email's
 *   addresses and received replies (5.4d; the decided map's "Privacy, audit
 *   and encryption", decisions 714 to 718).
 * - `ImportStagedEntity`, `ImportedEntity`: an import's bookkeeping, its
 *   staged copy and its record of what it wrote (5.5a, owner decision 742);
 *   every other write and act of an import is still audited.
 * - `ChatIdentity`: a member's linked chat account (5.4a; its link and
 *   unlink are audited by their usecases, and every act from Slack touches
 *   the row's `lastActedAt`).
 * - `ChatConnection`: a workspace's Slack connection (5.4a; connecting,
 *   disconnecting, a stop and the teardown are audited by their usecases, and
 *   every act from Slack touches the row's `lastReceivedAt`).
 *
 * The guard holds the set to exactly these, so a new exclusion fails here
 * until it is decided and listed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { codeOf } from '../helpers/source-blocks';

const PRISMA_FILE = path.resolve(__dirname, '../../src/lib/prisma.ts');
const DECIDED = [
    'AuditLog',
    'CalendarSyncedEvent',
    'ApiIdempotentRequest',
    'WebhookDelivery',
    'WebhookDeliveryAttempt',
    'AutomationExecution',
    'EmailCommentAddress',
    'InboundCommentEmail',
    'ImportStagedEntity',
    'ImportedEntity',
    'ChatIdentity',
    'ChatConnection',
];

/** The string entries of the `EXCLUDED_MODELS` set literal, or null when there is no such literal. */
export function excludedModels(source: string): string[] | null {
    const code = codeOf(source);
    const m = /const\s+EXCLUDED_MODELS\s*=\s*new\s+Set\(\s*\[([^\]]*)\]\s*\)/.exec(code);
    if (!m) return null;
    const body = m[1]!;
    const entries = [...body.matchAll(/'([^']*)'|"([^"]*)"/g)].map((x) => x[1] ?? x[2]!);
    // Anything in the literal besides quoted names and commas (a spread, an identifier) is unreadable.
    const rest = body.replace(/'[^']*'|"[^"]*"/g, '').replace(/[\s,]/g, '');
    return rest === '' ? entries : null;
}

describe('the audit extension excludes only the decided models', () => {
    it('EXCLUDED_MODELS is exactly the decided set', () => {
        expect(excludedModels(fs.readFileSync(PRISMA_FILE, 'utf8'))?.sort()).toEqual([...DECIDED].sort());
    });

    it('reads a planted set, reports an added model, ignores comments, and refuses what it cannot read', () => {
        const planted = "const EXCLUDED_MODELS = new Set([\n    'AuditLog', // recursion\n    // 'Commented'\n    'WorkItem',\n]);\n";
        expect(excludedModels(planted)).toEqual(['AuditLog', 'WorkItem']);
        expect(excludedModels('const EXCLUDED_MODELS = new Set([...MORE, \'AuditLog\']);')).toBeNull();
        expect(excludedModels('const OTHER = new Set([]);')).toBeNull();
    });
});
