'use client';

/**
 * A record's page, phone first (sub-phase 4.5b;
 * `docs/porting/maps/4.5.md`, "The UI" and "Field use"; decision 476). One
 * column on a 360-pixel screen: the progress, each section with "8 of 12
 * checked" and its checks as cards, a locked section naming whose sign-off it
 * opens after, the sign-off for its signer, and a sticky footer with what is
 * saved and "Complete" (or what is missing, each a link to its check). On an
 * older version the banner offers the move to the starter and admins. A
 * completed or cancelled record shows every result, remark and file with
 * no control, the results moves left behind, the sign-offs and the hash, and
 * a completed one its PDF (4.5c, `RecordPdf`).
 *
 * Online only: a write that did not arrive is kept in memory and retried, the
 * page warns before leaving with one waiting, and nothing is kept in browser
 * storage. `P`, `F` and `N` record the focused check's result and `J` / `K`
 * move between checks, within the record.
 *
 * Every control follows the read's `viewer`, asked on the server.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { SettingsFormModal } from '@/components/settings/SettingsFormModal';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';
import { useToast } from '@/components/ui/hooks';
import { Textarea } from '@/components/ui/textarea';
import { useMemberNameOf } from '@/components/work-items/attachments/AttachmentsPanel';
import { checklistEditorPage } from '@/lib/checklists/types';
import {
    RECORD_CANCEL_REASON_MAX,
    recordPage,
    type CheckResultValueName,
    type CompletionProblem,
    type ChecklistRecordCheckData,
    type ChecklistRecordData,
} from '@/lib/checklists/record-types';
import { useKeyboardShortcut } from '@/lib/hooks/use-keyboard-shortcut';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { useResultWrites, useChecklistRecord, useChecklistRecordWrites, recordRefusal, type ResultBody } from '../data/use-checklist-record';
import { CheckCard } from './CheckCard';
import { FailureItemDialog } from './FailureItemDialog';
import { MoveDialog } from './MoveDialog';
import { RecordPdf } from './RecordPdf';
import { SignOffBlock } from './SignOffBlock';

/** The first id a completion problem names: where its link goes. */
function anchorOf(problem: CompletionProblem, w: ChecklistRecordData): string {
    const id = problem.ids[0];
    if (!id) return '#';
    return problem.reason === 'SIGN_OFF_MISSING' || !w.sections.some((s) => s.checks.some((c) => c.id === id)) ? `#section-${id}` : `#check-${id}`;
}

export function ChecklistRecordView({ initial, hasWorkConfig }: { initial: ChecklistRecordData; hasWorkConfig: boolean }) {
    const t = useTranslations('checklists.record');
    const toast = useToast();
    const tenantHref = useTenantHref();
    const { data, mutate } = useChecklistRecord(initial.id, initial);
    const refresh = useCallback(() => void mutate(), [mutate]);
    const w = data ?? initial;
    const writes = useChecklistRecordWrites();
    const knownName = useMemberNameOf();
    const people = w.people;
    const nameOf = useCallback((id: string | null) => (id ? (people[id] ?? knownName(id)) : knownName(null)), [people, knownName]);
    const results = useResultWrites(w, (message) => toast.error(message || t('saveFailed')));
    const [failing, setFailing] = useState<{ check: ChecklistRecordCheckData; remark: string | null } | null>(null);
    const [moveOpen, setMoveOpen] = useState(false);
    const [cancelOpen, setCancelOpen] = useState(false);
    const [cancelReason, setCancelReason] = useState('');
    const [completeOpen, setCompleteOpen] = useState(false);
    const region = useRef<HTMLDivElement>(null);
    const started = w.status === 'STARTED';
    const waiting = results.state.retrying.size;
    const inFlight = results.state.saving.size + waiting;

    // Leaving with a write that has not arrived loses it: it lives in memory alone.
    useEffect(() => {
        if (inFlight === 0) return;
        const warn = (e: BeforeUnloadEvent) => {
            e.preventDefault();
        };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [inFlight]);

    const checkOfFocus = (): ChecklistRecordCheckData | null => {
        const el = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-check-id]');
        const id = el?.dataset.checkId;
        return id ? (w.sections.flatMap((s) => (s.state === 'open' ? s.checks : [])).find((c) => c.id === id) ?? null) : null;
    };
    const moveFocus = (by: 1 | -1) => {
        const cards = Array.from(region.current?.querySelectorAll<HTMLElement>('[data-check-id]') ?? []);
        if (cards.length === 0) return;
        const at = cards.findIndex((c) => c.contains(document.activeElement));
        const next = cards[Math.min(cards.length - 1, Math.max(0, at === -1 ? 0 : at + by))];
        next?.focus();
        next?.scrollIntoView({ block: 'nearest' });
    };
    const record = (value: CheckResultValueName) => {
        const check = checkOfFocus();
        if (!check || !started || !w.viewer.record || check.result?.value === value) return;
        if (value === 'NOT_APPLICABLE' && !check.notApplicableAllowed) return;
        if (value === 'FAILED' && check.failNeedsWorkItem && !check.result?.workItem) setFailing({ check, remark: check.result?.remark ?? null });
        else void results.save(check.id, { value, ...(check.result ? { remark: check.result.remark } : {}) });
    };
    const keys = started && w.viewer.record;
    useKeyboardShortcut('j', () => moveFocus(1), { description: t('shortcuts.next'), within: region });
    useKeyboardShortcut('k', () => moveFocus(-1), { description: t('shortcuts.previous'), within: region });
    useKeyboardShortcut('p', () => record('PASSED'), { description: t('shortcuts.passed'), within: region, enabled: keys });
    useKeyboardShortcut('f', () => record('FAILED'), { description: t('shortcuts.failed'), within: region, enabled: keys });
    useKeyboardShortcut('n', () => record('NOT_APPLICABLE'), { description: t('shortcuts.notApplicable'), within: region, enabled: keys });

    async function complete() {
        try {
            await writes.complete(w);
            toast.success(t('completedDone'));
        } catch (err) {
            toast.error(recordRefusal(err, t('completeFailed')));
        }
    }

    const title = w.name ? `${w.checklistName}: ${w.name}` : w.checklistName;
    const percent = w.counts.checks === 0 ? 0 : Math.round((w.counts.recorded / w.counts.checks) * 100);

    return (
        <DashboardLayout
            header={{
                title,
                description: t('headerLine', { project: w.project.name, number: w.versionNumber, status: t(`status.${w.status}`), name: nameOf(w.startedByUserId), when: formatDateTime(w.startedAt) }),
                back: { href: tenantHref('/checklists/records'), label: t('backToChecklistRecords') },
                actions:
                    started && w.viewer.manage ? <Button variant="secondary" className="min-h-11" text={t('cancelChecklistRecord')} onClick={() => setCancelOpen(true)} /> : undefined,
            }}
            data-testid="record-view"
        >
            <div ref={region} className="mx-auto w-full max-w-3xl space-y-section pb-32" data-record-status={w.status}>
                {w.project.archived && <p className="text-sm text-content-muted">{t('projectArchived')}</p>}
                {w.status === 'COMPLETED' && (
                    <div className="space-y-tight rounded-md border border-border-default p-default" role="status">
                        <p className="text-sm text-content-emphasis">{t('completedBy', { name: nameOf(w.completedByUserId), when: w.completedAt ? formatDateTime(w.completedAt) : '' })}</p>
                        {w.contentHash && (
                            <p className="break-all text-xs text-content-muted" data-testid="record-hash">
                                {t('contentHash', { hash: w.contentHash })}
                            </p>
                        )}
                    </div>
                )}
                {w.status === 'COMPLETED' && <RecordPdf record={w} refresh={refresh} />}
                {w.status === 'CANCELLED' && (
                    <div className="space-y-tight rounded-md border border-border-default p-default" role="status">
                        <p className="text-sm text-content-emphasis">{t('cancelledBy', { name: nameOf(w.cancelledByUserId), when: w.cancelledAt ? formatDateTime(w.cancelledAt) : '' })}</p>
                        {w.cancelReason && <p className="whitespace-pre-wrap text-sm text-content-default">{w.cancelReason}</p>}
                    </div>
                )}
                {w.supersedesChecklistRecordId && (
                    <p className="text-sm text-content-default">
                        <a className="underline" href={tenantHref(recordPage(w.supersedesChecklistRecordId))}>
                            {t('supersedes')}
                        </a>
                    </p>
                )}
                {w.workItem && (
                    <p className="text-sm text-content-default">
                        {t('against')}{' '}
                        {w.workItem.key ? (
                            <a className="text-content-emphasis underline" href={tenantHref(`/work-items/${encodeURIComponent(w.workItem.key)}`)}>
                                {w.workItem.key} {w.workItem.title}
                            </a>
                        ) : (
                            t('itemHidden')
                        )}
                    </p>
                )}
                {started && w.newerVersionNumber !== null && (
                    <div className="space-y-tight rounded-md border border-border-emphasis p-default" role="status" data-testid="newer-version-banner">
                        <p className="text-sm text-content-emphasis">{t('newerVersion', { number: w.newerVersionNumber })}</p>
                        {w.viewer.manage ? (
                            <Button variant="secondary" className="min-h-11" text={t('moveToVersion', { number: w.newerVersionNumber })} onClick={() => setMoveOpen(true)} />
                        ) : (
                            <p className="text-sm text-content-muted">{t('moveByStarter')}</p>
                        )}
                    </div>
                )}

                <div className="space-y-tight">
                    <p className="text-sm text-content-default" data-testid="record-progress">
                        {t('progress', { recorded: w.counts.recorded, checks: w.counts.checks })}
                    </p>
                    <progress className="h-2 w-full" max={100} value={percent} aria-label={t('progressLabel')} />
                    <p className="text-xs text-content-muted">{t('tally', { passed: w.counts.passed, failed: w.counts.failed, notApplicable: w.counts.notApplicable })}</p>
                </div>

                {w.sections.map((section, si) => {
                    const done = section.checks.filter((c) => c.result).length;
                    const readOnly = !started || !w.viewer.record || section.state !== 'open';
                    return (
                        <section key={section.id} id={`section-${section.id}`} aria-labelledby={`section-title-${section.id}`} className="space-y-default scroll-mt-4" data-testid="record-section" data-section-state={section.state}>
                            <div className="flex flex-wrap items-baseline justify-between gap-tight border-b border-border-subtle pb-1">
                                <h2 id={`section-title-${section.id}`} className="text-lg font-semibold text-content-emphasis">
                                    {t('sectionTitle', { position: si + 1, title: section.title })}
                                </h2>
                                <p className="text-sm text-content-muted">{t('sectionCount', { done, count: section.checks.length })}</p>
                            </div>
                            {section.state === 'waiting' && section.waitsFor && (
                                <p className="text-sm text-content-muted" data-testid="section-locked">
                                    {section.waitsFor.signerUserId
                                        ? t('opensAfter', { name: nameOf(section.waitsFor.signerUserId), section: section.waitsFor.title })
                                        : t('opensAfterNobody', { section: section.waitsFor.title })}
                                </p>
                            )}
                            {section.state === 'signed' && started && <p className="text-sm text-content-muted">{t('sectionSigned')}</p>}
                            <h3 className="sr-only">{t('checksOf', { section: section.title })}</h3>
                            <ul className="space-y-default">
                                {section.checks.map((check) => (
                                    <div key={check.id} id={`check-${check.id}`} className="scroll-mt-4" role="presentation">
                                        <CheckCard
                                            recordId={w.id}
                                            check={check}
                                            readOnly={readOnly}
                                            saving={results.state.saving.has(check.id)}
                                            retrying={results.state.retrying.has(check.id)}
                                            conflict={results.state.conflicts.get(check.id) ?? null}
                                            nameOf={nameOf}
                                            onSave={(body: ResultBody) => void results.save(check.id, body)}
                                            onFailureItem={(remark) => setFailing({ check, remark })}
                                            onKeepTheirs={() => results.keepTheirs(check.id)}
                                        />
                                    </div>
                                ))}
                            </ul>
                            <SignOffBlock record={w} section={section} position={si + 1} nameOf={nameOf} />
                        </section>
                    );
                })}

                {w.removed.length > 0 && (
                    <section aria-labelledby="removed-results" className="space-y-default" data-testid="removed-results">
                        <h2 id="removed-results" className="text-lg font-semibold text-content-emphasis">
                            {t('removedHeading')}
                        </h2>
                        <p className="text-sm text-content-muted">{t('removedHint')}</p>
                        <ul className="space-y-tight">
                            {w.removed.map((r) => (
                                <li key={r.id} className="rounded-md border border-border-subtle p-default text-sm text-content-default">
                                    <p className="font-medium text-content-emphasis">{r.checkTitle}</p>
                                    <p>{t('removedLine', { section: r.sectionTitle, value: t(`value.${r.value}`), number: r.removedInVersionNumber, name: nameOf(r.recordedByUserId) })}</p>
                                    {r.remark && <p className="whitespace-pre-wrap">{r.remark}</p>}
                                </li>
                            ))}
                        </ul>
                    </section>
                )}

                <p className="text-xs text-content-muted">
                    <a className="underline" href={tenantHref(checklistEditorPage({ id: w.checklistId }))}>
                        {t('openChecklist')}
                    </a>
                </p>
            </div>

            {started && (
                <div className="sticky bottom-0 z-10 -mx-4 border-t border-border-default bg-bg-default px-4 py-3" data-testid="record-footer">
                    <div className="mx-auto flex w-full max-w-3xl flex-col gap-tight">
                        <p className="text-sm text-content-default" role="status" aria-live="polite" data-testid="save-state">
                            {waiting > 0 ? t('notSaved', { count: waiting }) : results.state.saving.size > 0 ? t('saving') : t('allSaved')}
                        </p>
                        {w.missing.length === 0 ? (
                            w.viewer.complete && <Button variant="primary" className="min-h-11 w-full sm:w-auto sm:self-end" text={t('complete')} disabled={inFlight > 0} onClick={() => setCompleteOpen(true)} />
                        ) : (
                            <details>
                                <summary className="min-h-11 cursor-pointer py-2 text-sm text-content-emphasis">{t('missingSummary', { count: w.missing.reduce((n, m) => n + m.count, 0) })}</summary>
                                <ul className="space-y-tight pb-1 text-sm" data-testid="missing-list">
                                    {w.missing.map((m) => (
                                        <li key={m.reason}>
                                            <a className="underline" href={anchorOf(m, w)}>
                                                {t(`missing.${m.reason}`, { count: m.count })}
                                            </a>
                                        </li>
                                    ))}
                                </ul>
                            </details>
                        )}
                    </div>
                </div>
            )}

            {failing && hasWorkConfig && (
                <FailureItemDialog
                    key={failing.check.id}
                    open
                    onOpenChange={(open) => !open && setFailing(null)}
                    projectId={w.projectId}
                    check={failing.check}
                    remark={failing.remark}
                    mayOpen={w.viewer.openWorkItem}
                    onSubmit={async (body) => {
                        try {
                            const saved = await writes.recordWithItem(w.id, failing.check, body);
                            if (saved.createdWorkItemId) toast.success(t('itemOpened'));
                            return null;
                        } catch (err) {
                            return recordRefusal(err, t('saveFailed'));
                        }
                    }}
                />
            )}
            {/* Mounted while open, so each opening works its preview out afresh. */}
            {moveOpen && <MoveDialog record={w} open onOpenChange={setMoveOpen} />}
            <ConfirmDialog
                showModal={completeOpen}
                setShowModal={setCompleteOpen}
                tone="warning"
                title={t('completeTitle')}
                description={t('completeBody')}
                confirmLabel={t('completeConfirm')}
                onConfirm={complete}
            />
            <SettingsFormModal
                open={cancelOpen}
                onOpenChange={setCancelOpen}
                title={t('cancelTitle')}
                description={t('cancelBody')}
                submitLabel={t('cancelConfirm')}
                onSubmit={async () => {
                    try {
                        await writes.cancel(w, cancelReason.trim() || null);
                        return null;
                    } catch (err) {
                        return recordRefusal(err, t('cancelFailed'));
                    }
                }}
            >
                <FormField label={t('cancelReason')}>
                    <Textarea id="record-cancel-reason" value={cancelReason} maxLength={RECORD_CANCEL_REASON_MAX} onChange={(e) => setCancelReason(e.target.value)} />
                </FormField>
            </SettingsFormModal>
        </DashboardLayout>
    );
}
