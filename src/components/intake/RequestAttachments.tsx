'use client';

/**
 * An intake request's files (sub-phase 4.4d; docs/porting/maps/4.4.md,
 * "Intake (4.4d; decision 455)"): the files a verified sender's email
 * brought, each checked like any upload, and those of requests merged into
 * this one. A triager previews and downloads them through the request's own
 * routes (`/intake/requests/<id>/files/<attachmentId>`, `intake.view`, the
 * request's visibility); nobody uploads, removes, allows or re-checks a file
 * here: accepting the request copies them onto the work item, where those acts
 * live. Loaded with `React.lazy` by the Intake page, so its first load carries
 * no file code.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useMemo } from 'react';

import { AttachmentList } from '@/components/work-items/attachments/AttachmentList';
import { FilePathsContext, type FilePaths } from '@/components/work-items/data/file-paths';
import { memberLabel, useMembers } from '@/components/work-items/data/use-work-config';
import type { FileReadAs } from '@/lib/files/attachments';

import { useIntakeRequestAttachments } from './data/intake-data';

/**
 * The read route's path for an intake request's file, relative to the
 * workspace's API. Kept here rather than in the shared `attachments.ts`, which
 * every page with files loads: only the Intake page reads a request's files.
 */
function intakeFileBase(requestId: string, attachmentId: string): string {
    return `/intake/requests/${encodeURIComponent(requestId)}/files/${encodeURIComponent(attachmentId)}`;
}

export function intakeFileReadPath(requestId: string, attachmentId: string, as: FileReadAs): string {
    return `${intakeFileBase(requestId, attachmentId)}?as=${as}`;
}

export function intakeRequestFilePaths(requestId: string): FilePaths {
    return {
        read: (id, as) => intakeFileReadPath(requestId, id, as),
        base: (id) => intakeFileBase(requestId, id),
    };
}

export default function RequestAttachments({ requestId }: { requestId: string }) {
    const tFiles = useTranslations('intake');
    const { byId } = useMembers();
    const { data, error, isLoading } = useIntakeRequestAttachments(requestId);
    const paths = useMemo(() => intakeRequestFilePaths(requestId), [requestId]);
    if (isLoading && !data) return <p className="text-sm text-content-muted">{tFiles('detail.attachmentsLoading')}</p>;
    if (error && !data) return <p className="text-sm text-content-error">{tFiles('detail.attachmentsFailed')}</p>;
    const attachments = data?.attachments ?? [];
    if (attachments.length === 0) return null;
    // A file the email brought is the workspace's own (`createdBy` null); one a merge copied names the person who merged.
    const nameOf = (userId: string | null) => (userId ? (memberLabel(byId.get(userId)) ?? tFiles('detail.unknownMember')) : tFiles('detail.fromEmail'));
    return (
        <section aria-labelledby="intake-attachments" className="space-y-tight" data-testid="intake-request-attachments">
            <h3 id="intake-attachments" className="text-sm font-semibold text-content-emphasis">
                {tFiles('detail.attachments')}
            </h3>
            <p className="text-xs text-content-muted">{tFiles('detail.attachmentsHint')}</p>
            <FilePathsContext.Provider value={paths}>
                <AttachmentList attachments={attachments} nameOf={nameOf} label={tFiles('detail.attachmentsList')} />
            </FilePathsContext.Provider>
        </section>
    );
}
