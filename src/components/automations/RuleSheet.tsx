'use client';

/**
 * A rule's sheet (sub-phase 5.1b; the map's "The rule's sheet"): its
 * configuration in words, its hold and why, "Turn on again", its Next and
 * Otherwise rules, what it runs as, who made and last changed it, and its
 * recent executions. For a viewer the server says may build rules: Edit,
 * Turn on or off, "Run now" on a work item, and Archive through the undo
 * toast. "Test" (writing nothing) is every reader's.
 *
 * Adapted from inflect-compliance's `src/components/processes/RuleDetailSheet.tsx` (BUSL-1.1,
 * PROVENANCE.md): the sheet's sections, on Islestone's rule and Sheet.
 */
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useCallback, useMemo, useState, type FormEvent } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { useToast } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import { Sheet } from '@/components/ui/sheet';
import { StatusBadge } from '@/components/ui/status-badge';
import { useResolveWorkItemKey } from '@/components/work-items/data/use-work-item-refs';
import { actionKeysFor } from '@/lib/automation/action-keys';
import { parseActionConfig } from '@/lib/automation/action-config';
import { AUTOMATION_PAGES, type AutomationDryRunData, type AutomationPageAffordances, type AutomationRuleData } from '@/lib/automation/types';
import { triggerHasItem, triggerRunsOnItem } from '@/lib/automation/trigger-item';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { automationRefusal, useAutomationRule, useAutomationWrites, useRuleExecutions } from './data/use-automations';
import { ExecutionStatusBadge } from './ExecutionLogView';
import { actionWords, conditionCount, filterWords, scheduleWords, statusKey, triggerWords } from './rule-words';
import { useRuleNames } from './use-rule-names';

const STATUS_VARIANT = { held: 'warning', DRAFT: 'neutral', ENABLED: 'success', DISABLED: 'neutral', ARCHIVED: 'neutral' } as const;

export interface RuleSheetProps {
    ruleId: string | null;
    /** The row the list already holds, shown while the rule is read. */
    fallback: AutomationRuleData | null;
    rules: readonly AutomationRuleData[];
    affordances: AutomationPageAffordances;
    onClose: () => void;
    onOpenRule: (id: string) => void;
    onEdit: (rule: AutomationRuleData) => void;
}

export function RuleSheet({ ruleId, fallback, rules, affordances, onClose, onOpenRule, onEdit }: RuleSheetProps) {
    const tSheet = useTranslations('automations');
    const read = useAutomationRule(ruleId);
    const rule = read.data ?? fallback;
    const title = rule?.name ?? tSheet('sheet.title');
    return (
        <Sheet open={ruleId !== null} onOpenChange={(open: boolean) => !open && onClose()} title={title} size="lg">
            <Sheet.Header title={title} />
            <Sheet.Body>
                <div className="space-y-section" data-testid="automation-rule-sheet">
                    {!rule && read.error && (
                        <p role="alert" className="text-sm text-content-error">
                            {tSheet('sheet.notFound')}
                        </p>
                    )}
                    {!rule && !read.error && <p className="text-sm text-content-muted">{tSheet('loading')}</p>}
                    {rule && <RuleDetails rule={rule} rules={rules} affordances={affordances} onOpenRule={onOpenRule} onEdit={onEdit} onGone={onClose} />}
                </div>
            </Sheet.Body>
        </Sheet>
    );
}

function RuleDetails({
    rule,
    rules,
    affordances,
    onOpenRule,
    onEdit,
    onGone,
}: {
    rule: AutomationRuleData;
    rules: readonly AutomationRuleData[];
    affordances: AutomationPageAffordances;
    onOpenRule: (id: string) => void;
    onEdit: (rule: AutomationRuleData) => void;
    onGone: () => void;
}) {
    const t = useTranslations('automations');
    const toast = useToast();
    const writes = useAutomationWrites();
    const names = useRuleNames(rules, { webhooks: affordances.heldKeys.includes('integrations.manage') });
    const [busy, setBusy] = useState(false);
    const tWords = useCallback((key: string, values?: Record<string, string | number>) => t(key, values), [t]);
    const s = statusKey(rule);
    const action = parseActionConfig(rule.actionType, rule.actionConfig);
    const keys = action ? actionKeysFor(action) : [];
    const filters = filterWords(tWords, rule.triggerFilter);
    const schedule = scheduleWords(tWords, rule);
    const conditions = conditionCount(rule.conditions);

    const setStatus = async (status: 'ENABLED' | 'DISABLED') => {
        setBusy(true);
        try {
            await writes.setStatus(rule, status);
            toast.success(status === 'ENABLED' ? t('writes.turnedOn') : t('writes.turnedOff'));
        } catch (err) {
            toast.error(automationRefusal(err, t('writes.failed')));
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <section aria-labelledby="rule-sheet-summary" className="space-y-default">
                <h2 id="rule-sheet-summary" className="sr-only">
                    {t('sheet.summary')}
                </h2>
                <div className="flex flex-wrap items-center gap-tight">
                    <StatusBadge variant={STATUS_VARIANT[s]} icon={null}>
                        {t(`status.${s}`)}
                    </StatusBadge>
                    <span className="text-sm text-content-muted">{rule.projectId ? (names.project(rule.projectId) ?? t('words.unknown')) : t('scopeWorkspace')}</span>
                </div>
                {rule.held && (
                    <div role="status" className="space-y-tight rounded-md border border-border-subtle p-3 text-sm" data-testid="automation-rule-hold">
                        <p className="font-medium text-content-warning">{t('sheet.heldSince', { at: formatDateTime(rule.held.at) })}</p>
                        <p className="text-content-default">{t(`hold.${rule.held.reason}`)}</p>
                        {affordances.manage && <Button variant="secondary" loading={busy} text={t('sheet.turnOnAgain')} onClick={() => void setStatus('ENABLED')} />}
                    </div>
                )}
                {rule.description && <p className="text-sm text-content-default">{rule.description}</p>}
                <dl className="grid grid-cols-[max-content_1fr] gap-x-default gap-y-tight text-sm">
                    <dt className="text-content-muted">{t('sheet.when')}</dt>
                    <dd>
                        <p>{triggerWords(tWords, rule.triggerEvent)}</p>
                        {schedule && <p data-testid="automation-rule-schedule">{schedule}</p>}
                        {rule.nextFireAt && rule.status === 'ENABLED' && !rule.held && (
                            <p className="text-content-muted">{t('sheet.nextFire', { at: formatDateTime(rule.nextFireAt) })}</p>
                        )}
                        {filters.length > 0 && (
                            <ul className="list-disc pl-5 text-content-muted" aria-label={t('sheet.filter')}>
                                {filters.map((f, i) => (
                                    <li key={i}>{f}</li>
                                ))}
                            </ul>
                        )}
                    </dd>
                    {conditions > 0 && (
                        <>
                            <dt className="text-content-muted">{t('sheet.if')}</dt>
                            <dd>{t('sheet.conditions', { count: conditions })}</dd>
                        </>
                    )}
                    <dt className="text-content-muted">{t('sheet.then')}</dt>
                    <dd>{actionWords(tWords, rule, names)}</dd>
                    {rule.nextRuleId && (
                        <>
                            <dt className="text-content-muted">{t('sheet.next')}</dt>
                            <dd>
                                <button type="button" className="hover:underline" onClick={() => onOpenRule(rule.nextRuleId!)}>
                                    {names.rule(rule.nextRuleId) ?? t('words.unknown')}
                                </button>
                                {rule.nextRuleDelayMinutes > 0 && <span className="text-content-muted"> {t('sheet.after', { minutes: rule.nextRuleDelayMinutes })}</span>}
                            </dd>
                        </>
                    )}
                    {rule.elseRuleId && (
                        <>
                            <dt className="text-content-muted">{t('sheet.otherwise')}</dt>
                            <dd>
                                <button type="button" className="hover:underline" onClick={() => onOpenRule(rule.elseRuleId!)}>
                                    {names.rule(rule.elseRuleId) ?? t('words.unknown')}
                                </button>
                            </dd>
                        </>
                    )}
                    <dt className="text-content-muted">{t('sheet.runsAs')}</dt>
                    <dd>
                        <p>{t('builder.runsAsAutomation')}</p>
                        <p className="text-content-muted">{keys.length > 0 ? t('builder.keys', { keys: keys.join(', ') }) : t('builder.noKeys')}</p>
                    </dd>
                    <dt className="text-content-muted">{t('sheet.createdBy')}</dt>
                    <dd>{t('sheet.byAt', { name: names.person(rule.createdByUserId) ?? t('formerMember'), at: formatDateTime(rule.createdAt) })}</dd>
                    <dt className="text-content-muted">{t('sheet.changedBy')}</dt>
                    <dd>{t('sheet.byAt', { name: names.person(rule.updatedByUserId) ?? t('formerMember'), at: formatDateTime(rule.updatedAt) })}</dd>
                </dl>
                {affordances.manage && (
                    <div className="flex flex-wrap gap-tight">
                        <Button variant="secondary" text={t('sheet.edit')} onClick={() => onEdit(rule)} />
                        {rule.status === 'ENABLED' && !rule.held ? (
                            <Button variant="secondary" loading={busy} text={t('sheet.turnOff')} onClick={() => void setStatus('DISABLED')} />
                        ) : (
                            !rule.held && <Button variant="secondary" loading={busy} text={t('sheet.turnOn')} onClick={() => void setStatus('ENABLED')} />
                        )}
                        <Button variant="destructive" text={t('sheet.archive')} onClick={() => writes.archive(rule, onGone)} />
                    </div>
                )}
            </section>
            <ItemTools rule={rule} affordances={affordances} />
            <RecentExecutions ruleId={rule.id} />
        </>
    );
}

/** "Test" (every reader) and "Run now" (a builder of rules) over a work item named by its key. */
function ItemTools({ rule, affordances }: { rule: AutomationRuleData; affordances: AutomationPageAffordances }) {
    const tTools = useTranslations('automations.tools');
    const writes = useAutomationWrites();
    const resolveKey = useResolveWorkItemKey();
    const toast = useToast();
    const [key, setKey] = useState('');
    const [result, setResult] = useState<AutomationDryRunData | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [busy, setBusy] = useState<'test' | 'run' | null>(null);
    const runsOnItem = triggerHasItem(rule.triggerEvent);
    const canRun = affordances.manage && rule.status === 'ENABLED' && !rule.held && triggerRunsOnItem(rule.triggerEvent);

    const itemOf = async (): Promise<string | null | undefined> => {
        const typed = key.trim();
        if (!typed) return undefined;
        const id = await resolveKey(typed.toUpperCase());
        if (!id) setProblem(tTools('noSuchItem', { key: typed }));
        return id;
    };

    const test = async (e?: FormEvent) => {
        e?.preventDefault();
        setProblem(null);
        setBusy('test');
        try {
            const itemId = await itemOf();
            if (itemId === null) return;
            setResult(await writes.dryRun(rule.id, itemId ? { workItemId: itemId } : {}));
        } catch (err) {
            setProblem(automationRefusal(err, tTools('failed')));
        } finally {
            setBusy(null);
        }
    };

    const run = async () => {
        setProblem(null);
        setBusy('run');
        try {
            const itemId = await itemOf();
            if (!itemId) {
                if (itemId === undefined) setProblem(tTools('nameItem'));
                return;
            }
            await writes.runNow(rule.id, itemId);
            toast.success(tTools('queued'));
        } catch (err) {
            setProblem(automationRefusal(err, tTools('failed')));
        } finally {
            setBusy(null);
        }
    };

    return (
        <section aria-labelledby="rule-sheet-tools" className="space-y-default">
            <h2 id="rule-sheet-tools" className="text-base font-semibold text-content-emphasis">
                {tTools('heading')}
            </h2>
            <p className="text-sm text-content-muted">{runsOnItem ? tTools('hint') : tTools('hintNoItem')}</p>
            <form className="flex flex-wrap items-end gap-tight" onSubmit={(e) => void test(e)}>
                {runsOnItem && (
                    <label className="flex flex-col gap-tight text-sm" htmlFor="rule-tools-key">
                        {tTools('itemKey')}
                        <Input id="rule-tools-key" value={key} onChange={(e) => setKey(e.target.value)} placeholder={tTools('itemKeyPlaceholder')} className="w-40" />
                    </label>
                )}
                <Button type="submit" variant="secondary" loading={busy === 'test'} text={tTools('test')} />
                {canRun && <Button type="button" variant="secondary" loading={busy === 'run'} text={tTools('runNow')} onClick={() => void run()} />}
            </form>
            {problem && (
                <p role="alert" className="text-sm text-content-error">
                    {problem}
                </p>
            )}
            {result && <DryRunResult result={result} />}
        </section>
    );
}

function DryRunResult({ result }: { result: AutomationDryRunData }) {
    const tResult = useTranslations('automations.tools.result');
    return (
        <div role="status" className="space-y-tight rounded-md border border-border-subtle p-3 text-sm" data-testid="automation-dry-run">
            <p className="font-medium text-content-emphasis">{result.wouldAct ? tResult('wouldAct') : tResult(`reason.${result.reason ?? 'OFF'}`)}</p>
            {result.item && <p>{tResult('item', { key: result.item.key, title: result.item.title })}</p>}
            <p className="text-content-muted">
                {result.trigger.sample === 'none'
                    ? tResult('noSample')
                    : result.trigger.matches
                      ? tResult('filterMatched')
                      : tResult('filterNotMatched')}
            </p>
            {result.conditions && <p className="text-content-muted">{result.conditions.met ? tResult('conditionsMet') : tResult('conditionsNotMet')}</p>}
            <p className="text-xs text-content-muted">{tResult('nothingWritten')}</p>
        </div>
    );
}

function RecentExecutions({ ruleId }: { ruleId: string }) {
    const tRecent = useTranslations('automations');
    const tenantHref = useTenantHref();
    const { data, error, isLoading } = useRuleExecutions(ruleId);
    const items = useMemo(() => data?.items ?? [], [data]);
    return (
        <section aria-labelledby="rule-sheet-executions" className="space-y-default">
            <h2 id="rule-sheet-executions" className="text-base font-semibold text-content-emphasis">
                {tRecent('sheet.recent')}
            </h2>
            {error && (
                <p role="alert" className="text-sm text-content-error">
                    {tRecent('loadFailed')}
                </p>
            )}
            {isLoading && !data && <p className="text-sm text-content-muted">{tRecent('loading')}</p>}
            {data && items.length === 0 && <p className="text-sm text-content-muted">{tRecent('sheet.noExecutions')}</p>}
            {items.length > 0 && (
                <ul className="divide-y divide-border-subtle text-sm" data-testid="automation-rule-executions">
                    {items.map((e) => (
                        <li key={e.id} className="flex flex-wrap items-center justify-between gap-tight py-2">
                            <Link href={tenantHref(AUTOMATION_PAGES.execution(e.id))} className="hover:underline">
                                {formatDateTime(e.createdAt)}
                            </Link>
                            <span className="flex items-center gap-tight">
                                {e.failureReason && <code className="text-xs text-content-muted">{e.failureReason}</code>}
                                <ExecutionStatusBadge status={e.status} />
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}
