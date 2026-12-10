'use client';

/**
 * A work item's records (sub-phase 4.5b; decisions 466 and 479): the
 * records carried out against it, "Start a record", and, for an
 * item a failed check opened, "Opened from" with its record. A viewer
 * who may not read checklists sees only how many there are. Shown only when
 * there is something to show or to start.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { lazy, Suspense, useId, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { recordPage } from '@/lib/checklists/record-types';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { useWorkItemChecklistRecords } from '../data/use-checklist-record';

// The start dialog (its pickers and the checklist reads) is loaded when it is first opened: the section itself
// is on every item's detail, and most items never start a record.
const StartChecklistRecordDialog = lazy(() => import('./StartChecklistRecordDialog').then((m) => ({ default: m.StartChecklistRecordDialog })));

export function WorkItemChecklistRecords({ workItemId, project }: { workItemId: string; project: { id: string; name: string; keyPrefix: string } | null }) {
    const t = useTranslations('workItems.detail');
    const tStatus = useTranslations('checklists.record');
    const tenantHref = useTenantHref();
    const headingId = useId();
    const [starting, setStarting] = useState(false);
    const { data } = useWorkItemChecklistRecords(workItemId);
    if (!data) return null;
    const mayStart = data.viewer.start && project !== null;
    if (data.records.length === 0 && data.hidden === 0 && !data.openedFrom && !mayStart) return null;
    return (
        <section aria-labelledby={headingId} className="space-y-tight" data-testid="item-records">
            <div className="flex flex-wrap items-center justify-between gap-tight">
                <h2 id={headingId} className="text-sm font-semibold text-content-emphasis">
                    {t('records')}
                </h2>
                {mayStart && <Button variant="secondary" size="sm" text={t('recordsStart')} onClick={() => setStarting(true)} />}
            </div>
            {data.openedFrom && (
                <p className="text-sm text-content-default" data-testid="item-opened-from">
                    {t('recordsOpenedFrom')}{' '}
                    <a className="text-content-emphasis underline" href={tenantHref(recordPage(data.openedFrom.recordId))}>
                        {t('recordsOpenedFromLine', { check: data.openedFrom.checkTitle, checklist: data.openedFrom.checklistName })}
                    </a>
                </p>
            )}
            {data.records.length > 0 && (
                <ul className="space-y-tight">
                    {data.records.map((w) => (
                        <li key={w.id} className="text-sm text-content-default">
                            <a className="text-content-emphasis underline" href={tenantHref(recordPage(w.id))}>
                                {w.name ? `${w.checklistName}: ${w.name}` : w.checklistName}
                            </a>{' '}
                            {t('recordsLine', { status: tStatus(`status.${w.status}`), recorded: w.counts.recorded, checks: w.counts.checks, when: formatDateTime(w.startedAt) })}
                        </li>
                    ))}
                </ul>
            )}
            {data.records.length === 0 && data.hidden === 0 && !data.openedFrom && <p className="text-sm text-content-muted">{t('recordsNone')}</p>}
            {data.hidden > 0 && <p className="text-sm text-content-muted">{t('recordsHidden', { count: data.hidden })}</p>}
            {starting && project && (
                <Suspense fallback={null}>
                    <StartChecklistRecordDialog open onOpenChange={setStarting} projects={[project]} projectId={project.id} workItemId={workItemId} />
                </Suspense>
            )}
        </section>
    );
}
