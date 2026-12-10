'use client';

/**
 * A checklist's versions, read-only (sub-phase 4.5a; decision 468): each
 * saved version with its name, counts and when it was saved, newest first. A
 * version never changes, and 4.5 compares none.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useId } from 'react';

import { formatDateTime } from '@inflect/ui/lib/format-date';

import { useChecklistVersions } from './data/use-checklists';

export function ChecklistVersionsList({ checklistId }: { checklistId: string }) {
    const t = useTranslations('checklists.versions');
    const headingId = useId();
    const { data, error, isLoading } = useChecklistVersions(checklistId);
    return (
        <section aria-labelledby={headingId} className="space-y-tight">
            <h2 id={headingId} className="text-lg font-semibold text-content-emphasis">
                {t('heading')}
            </h2>
            <p className="text-sm text-content-muted">{t('description')}</p>
            {error ? (
                <p className="text-sm text-content-error">{t('loadFailed')}</p>
            ) : isLoading && !data ? (
                <p className="text-sm text-content-muted">{t('loading')}</p>
            ) : (
                <ul className="divide-y divide-border-subtle" data-testid="checklist-versions">
                    {(data ?? []).map((v) => (
                        <li key={v.number} className="flex flex-wrap items-baseline justify-between gap-tight py-tight">
                            <span className="text-content-emphasis">{t('line', { number: v.number, name: v.name })}</span>
                            <span className="text-sm text-content-muted">
                                {t('counts', { sections: v.sectionCount, checks: v.checkCount })} · {formatDateTime(v.createdAt)}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}
