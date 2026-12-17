/**
 * The scale seed's automation rules and executions (sub-phase 5.1d;
 * docs/porting/maps/5.1.md, "Performance"), so the dispatcher's rule read,
 * the rules list and the execution log are measured against real volumes:
 *
 *   - `AUTOMATION_SEED.rules` rules a workspace (200; a fifth of the shape's
 *     items, at least 20, at the `mini` shape): the triggers the engine emits
 *     spread by weight, the item events heaviest; half the workspace's, half
 *     a project's; nine in ten On, the rest Off or archived; a few date rules
 *     and recurring rules (at most 50 On, decision 632) with their schedule
 *     and next fire. Every action is a Notify with its configuration
 *     encrypted under the workspace's key.
 *   - `AUTOMATION_SEED.executionsPerItem` executions per item of the shape
 *     (100,000 at 10k), each of a live rule on one of the workspace's items,
 *     spread over the 89 days the purge keeps (decision 628), mostly
 *     Succeeded, a few Failed or Skipped with their codes.
 *
 * Written as the database superuser in bulk, after the items: no audit
 * entry, no bell, no change notice.
 *
 * Written fresh for Islestone.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

import { AUTOMATION_EVENT_NAMES, isReservedAutomationEvent, isRuleScopedAutomationEvent } from '../../src/app-layer/automation/events';
import { encryptWithKey } from '../../src/lib/security/encryption';
import { getTenantDek } from '../../src/lib/security/tenant-key-manager';

import { stream } from './random';
import type { SeedEnv, SeedWorkspace } from './workspace';
import { DAY_MS } from './workspace';

export const AUTOMATION_SEED = {
    rules: 200,
    executionsPerItem: 10,
    /** The share of rules On; the rest Off or archived. */
    on: 0.9,
    workspaceRules: 0.5,
    dateRules: 10,
    recurringRules: 10,
    failed: 0.03,
    skipped: 0.05,
    /** Days the executions cover: inside the 90-day purge (decision 628). */
    days: 89,
} as const;

/** How many rules and executions a workspace of `items` items holds. */
export function seedAutomationCounts(items: number): { rules: number; executions: number } {
    return { rules: Math.min(AUTOMATION_SEED.rules, Math.max(20, Math.round(items / 5))), executions: items * AUTOMATION_SEED.executionsPerItem };
}

const ITEM_EVENTS: ReadonlyArray<readonly [string, number]> = [
    ['WORK_ITEM_CREATED', 6],
    ['WORK_ITEM_STATE_CHANGED', 8],
    ['WORK_ITEM_ASSIGNED', 4],
    ['WORK_ITEM_LABELS_CHANGED', 3],
    ['WORK_ITEM_UPDATED', 3],
    ['COMMENT_ADDED', 4],
];

const PAGE = 5_000;

export async function seedAutomations(env: SeedEnv, bulk: PrismaClient, ws: SeedWorkspace, items: number): Promise<{ rules: number; executions: number }> {
    const rng = stream(env.seed, `${ws.slug}:automations`);
    const dek = await getTenantDek(ws.tenantId);
    const counts = seedAutomationCounts(items);
    const owner = ws.owner.userId;
    const notify = (words: string) => encryptWithKey(dek, JSON.stringify({ words, userIds: [ws.members[0]!.userId], recipientListIds: [], roles: [] }));
    const otherEvents = AUTOMATION_EVENT_NAMES.filter((e) => !isReservedAutomationEvent(e) && !isRuleScopedAutomationEvent(e) && !ITEM_EVENTS.some(([n]) => n === e));
    const weighted = [...ITEM_EVENTS, ...otherEvents.map((e) => [e, 1] as const)];

    const rules: Prisma.AutomationRuleCreateManyInput[] = [];
    const live: Array<{ id: string; triggerEvent: string; projectId: string | null }> = [];
    for (let i = 0; i < counts.rules; i++) {
        const id = rng.id();
        const date = i < AUTOMATION_SEED.dateRules;
        const recurring = !date && i < AUTOMATION_SEED.dateRules + AUTOMATION_SEED.recurringRules;
        const triggerEvent = date ? rng.pick(['WORK_ITEM_DUE', 'MILESTONE_DUE']) : recurring ? 'RULE_SCHEDULE_FIRED' : rng.weighted(weighted);
        const projectId = rng.chance(AUTOMATION_SEED.workspaceRules) ? null : rng.pick(ws.projects).id;
        const status = rng.chance(AUTOMATION_SEED.on) ? 'ENABLED' : rng.chance(0.5) ? 'DISABLED' : 'ARCHIVED';
        const createdAt = new Date(env.anchor.getTime() - rng.int(91, 400) * DAY_MS);
        const scheduleConfigJson = date
            ? { kind: 'DATE', offsetDays: rng.pick([-3, -1, 0, 1]) }
            : recurring
              ? { kind: 'RECURRING', frequency: rng.pick(['DAILY', 'WORKING_DAYS']), time: rng.pick(['08:00', '09:15', '17:30']) }
              : undefined;
        rules.push({
            id,
            tenantId: ws.tenantId,
            projectId,
            name: `Seeded rule ${i + 1}`,
            status,
            triggerEvent,
            ...(scheduleConfigJson ? { scheduleConfigJson } : {}),
            // An On recurring rule's next fire: the anchor's next morning, so no sweep of the seed fires it at once.
            nextFireAt: recurring && status === 'ENABLED' ? new Date(env.anchor.getTime() + DAY_MS + 8 * 3_600_000) : null,
            actionType: 'NOTIFY',
            actionConfigJson: notify(`Seeded rule ${i + 1}: {key}`),
            priority: rng.int(0, 3),
            createdByUserId: owner,
            updatedByUserId: owner,
            createdAt,
            deletedAt: status === 'ARCHIVED' ? new Date(createdAt.getTime() + DAY_MS) : null,
        });
        if (status !== 'ARCHIVED') live.push({ id, triggerEvent, projectId });
    }
    await bulk.automationRule.createMany({ data: rules });

    // Items to run on, read once: a deterministic spread of the workspace's.
    const itemRows = await bulk.$queryRawUnsafe<Array<{ id: string; projectId: string }>>(
        `SELECT "id", "projectId" FROM "WorkItem" WHERE "tenantId" = $1 ORDER BY md5("id") LIMIT 5000`,
        ws.tenantId,
    );
    const span = AUTOMATION_SEED.days * DAY_MS;
    let written = 0;
    while (written < counts.executions) {
        const page: Prisma.AutomationExecutionCreateManyInput[] = [];
        for (let n = 0; n < PAGE && written < counts.executions; n++, written++) {
            const rule = rng.pick(live);
            const item = rng.pick(itemRows);
            const createdAt = new Date(env.anchor.getTime() - Math.floor(rng.next() * span) - 60_000);
            const status = rng.chance(AUTOMATION_SEED.failed) ? 'FAILED' : rng.chance(AUTOMATION_SEED.skipped) ? 'SKIPPED' : 'SUCCEEDED';
            const scheduled = isRuleScopedAutomationEvent(rule.triggerEvent);
            page.push({
                id: rng.id(),
                tenantId: ws.tenantId,
                ruleId: rule.id,
                ruleVersion: 1,
                triggerEvent: rule.triggerEvent,
                entityType: rule.triggerEvent === 'RULE_SCHEDULE_FIRED' ? 'AutomationRule' : 'WorkItem',
                entityId: rule.triggerEvent === 'RULE_SCHEDULE_FIRED' ? rule.id : item.id,
                idempotencyKey: `${rule.id}:seed:${written}`,
                depth: 0,
                triggeredBy: rule.triggerEvent === 'RULE_SCHEDULE_FIRED' ? 'RECURRING' : scheduled ? 'SCHEDULE' : 'EVENT',
                status,
                failureReason: status === 'FAILED' ? 'ACTION_FAILED' : status === 'SKIPPED' ? rng.pick(['CONDITIONS_UNMET', 'LIMIT_REACHED']) : null,
                payloadJson: { projectId: item.projectId },
                startedAt: createdAt,
                finishedAt: new Date(createdAt.getTime() + rng.int(5, 900)),
                createdAt,
            });
        }
        // guardrail-allow: n+1 — the seed's bounded pages of PAGE executions.
        await bulk.automationExecution.createMany({ data: page });
    }
    env.log(`${ws.slug}: ${counts.rules} automation rules, ${counts.executions} executions`);
    return counts;
}
