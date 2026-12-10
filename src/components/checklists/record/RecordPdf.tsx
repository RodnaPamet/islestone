'use client';

/**
 * A completed checklist record's PDF on its page (sub-phase 4.5c;
 * `docs/porting/maps/4.5.md`, "The PDF"; decisions 463 and 474): "Preparing
 * the PDF…" until the worker has filed it (or, once its day has passed with
 * no PDF, that none was made), then its row as any file's
 * (`AttachmentList`): checking, then Preview and Download, or held with "Check
 * again" and, for an Owner, "Allow this file" as the server says. The page
 * reads the record again on its change notice and, while the PDF is being
 * made or checked, every {@link PDF_POLL_MS}.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useEffect } from 'react';

import { AttachmentList } from '@/components/work-items/attachments/AttachmentList';
import type { ChecklistRecordData } from '@/lib/checklists/record-types';

/** Read the record again this often while its PDF is being made or checked. */
export const PDF_POLL_MS = 10_000;

export function RecordPdf({ record, refresh }: { record: Pick<ChecklistRecordData, 'pdf' | 'pdfPreparing'>; refresh: () => void }) {
    const t = useTranslations('checklists.record.pdf');
    // Made by the PDF job, never a person: the row names Islestone as its maker.
    const madeBy = useCallback(() => t('madeBy'), [t]);
    const pending = record.pdf === null ? record.pdfPreparing : record.pdf.state === 'checking';
    useEffect(() => {
        if (!pending) return;
        const timer = setInterval(refresh, PDF_POLL_MS);
        return () => clearInterval(timer);
    }, [pending, refresh]);
    return (
        <section className="space-y-tight" aria-labelledby="record-pdf-title" data-testid="record-pdf">
            <h2 id="record-pdf-title" className="text-sm font-semibold text-content-emphasis">
                {t('title')}
            </h2>
            {record.pdf ? (
                <>
                    <AttachmentList attachments={[record.pdf]} nameOf={madeBy} onChanged={refresh} label={t('label')} />
                    <p className="text-xs text-content-muted">{t('filedNote')}</p>
                </>
            ) : (
                <p className="text-sm text-content-muted" role="status">
                    {record.pdfPreparing ? t('preparing') : t('notMade')}
                </p>
            )}
        </section>
    );
}
