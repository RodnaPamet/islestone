'use client';

/**
 * One check result's evidence (sub-phase 4.5b; `docs/porting/maps/4.5.md`,
 * "The UI"): the files with their check state, "Add evidence" where the
 * server says the viewer may attach, and removal through the undo toast. The
 * picker is the phone's camera or files (`capture="environment"`; no in-page
 * camera), and the bytes go through 4.4's resumable upload naming the result.
 * The list is read only once the block is shown, so a long record does
 * not ask for every check's files. A held file offers "Check again" and,
 * to an Owner, "Allow this file" (4.5c, decision 551), as the server says
 * (`recheckable`, `allowable`), through the on-demand chunk items and pages
 * use (`attachments/HeldFileActions.tsx`) on 4.4c's routes.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useId, useRef } from 'react';
import { useSWRConfig } from 'swr';

import { Button } from '@inflect/ui/components/ui/button';
import { AttachmentList, UploadingRows } from '@/components/work-items/attachments/AttachmentList';
import { useMemberNameOf } from '@/components/work-items/attachments/AttachmentsPanel';
import { useUploads } from '@/components/work-items/data/use-uploads';
import { recordApiPath } from '@/lib/checklists/record-types';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { useCheckResultEvidence, useEvidenceRemoval } from '../data/use-checklist-record';

/** What the evidence picker offers: photos and the documents a site hands over. */
export const EVIDENCE_ACCEPT = 'image/*,application/pdf';

export function EvidenceBlock({ recordId, checkId, checkResultId, checkTitle }: { recordId: string; checkId: string; checkResultId: string; checkTitle: string }) {
    const t = useTranslations('checklists.record');
    const inputId = useId();
    const input = useRef<HTMLInputElement>(null);
    const apiUrl = useTenantApiUrl();
    const { mutate: mutateAll } = useSWRConfig();
    const { data, error, mutate } = useCheckResultEvidence(recordId, checkId);
    const remove = useEvidenceRemoval(recordId, checkId);
    const nameOf = useMemberNameOf();
    const uploads = useUploads({
        parent: 'CHECK_RESULT',
        checkResultId,
        // The file is bound by now: read the list and the record's counts again, then forget the finished row.
        onUploaded: () => {
            void mutate().then(() => uploads.clearDone());
            void mutateAll(apiUrl(recordApiPath(recordId)));
        },
    });
    const mayAttach = data?.viewer.attach === true;
    const attachments = data?.attachments ?? [];

    return (
        <div className="space-y-tight" data-testid="check-evidence">
            {error && <p className="text-sm text-content-error">{t('evidenceLoadFailed')}</p>}
            <UploadingRows files={uploads.files} onDismiss={uploads.dismiss} />
            <AttachmentList
                attachments={attachments}
                nameOf={nameOf}
                onRemove={mayAttach ? remove : undefined}
                // A held file allowed or queued for another check (4.5c, decision 551): its state and the record's counts change.
                onChanged={() => {
                    void mutate();
                    void mutateAll(apiUrl(recordApiPath(recordId)));
                }}
                label={t('evidenceOf', { check: checkTitle })}
            />
            {data && attachments.length === 0 && uploads.files.length === 0 && <p className="text-sm text-content-muted">{t('noEvidence')}</p>}
            {mayAttach && (
                <>
                    <input
                        ref={input}
                        id={inputId}
                        type="file"
                        multiple
                        accept={EVIDENCE_ACCEPT}
                        capture="environment"
                        className="sr-only"
                        aria-label={t('addEvidenceTo', { check: checkTitle })}
                        onChange={(e) => {
                            void uploads.add(Array.from(e.target.files ?? []));
                            e.target.value = '';
                        }}
                    />
                    <Button variant="secondary" className="min-h-11" text={t('addEvidence')} aria-label={t('addEvidenceTo', { check: checkTitle })} onClick={() => input.current?.click()} />
                </>
            )}
        </div>
    );
}
