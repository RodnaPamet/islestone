'use client';

/**
 * A held file's two requests (sub-phase 4.4c; docs/porting/maps/4.4.md,
 * "Rules no decision names (4.4c, as built)"; decisions 462 and 520), in the
 * work-item data folder so the shared-query guard holds them. A module of its
 * own, reached only through `HeldFileActions`' on-demand chunk.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useMemo } from 'react';

import { useToast } from '@/components/ui/hooks';
import { apiSend, ApiClientError } from '@/lib/data/api-client';
import type { AttachmentData } from '@/lib/files/attachments';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { useFilePaths } from './file-paths';

/**
 * A held file's two acts (4.4c; decisions 462 and 520): "Allow this file",
 * an Owner's, with a reason, and "Check again", which queues one more malware
 * check. Offered only where the server said so (`allowable`, `recheckable`);
 * the routes are the parent's own (`useFilePaths`). Neither is a removal, so
 * neither goes through the undo toast: each is confirmed where it is asked.
 */
export function useHeldFileActions(onChanged?: () => void) {
    const tHeld = useTranslations('workItems.attachments');
    const apiUrl = useTenantApiUrl();
    const toast = useToast();
    const paths = useFilePaths();

    /** Returns a refusal's sentence, or `null` when the file is allowed. */
    const allow = useCallback(
        async (attachment: AttachmentData, reason: string): Promise<string | null> => {
            try {
                await apiSend('POST', apiUrl(`${paths.base(attachment.id)}/allow`), { reason });
                toast.success(tHeld('allowedDone', { name: attachment.fileName }));
                onChanged?.();
                return null;
            } catch (err) {
                return err instanceof ApiClientError && err.message ? err.message : tHeld('allowFailed');
            }
        },
        [apiUrl, paths, toast, tHeld, onChanged],
    );

    const recheck = useCallback(
        async (attachment: AttachmentData): Promise<void> => {
            try {
                await apiSend('POST', apiUrl(`${paths.base(attachment.id)}/recheck`), {});
                toast.success(tHeld('recheckQueued', { name: attachment.fileName }));
                onChanged?.();
            } catch (err) {
                toast.error(err instanceof ApiClientError && err.message ? err.message : tHeld('recheckFailed'));
            }
        },
        [apiUrl, paths, toast, tHeld, onChanged],
    );

    return useMemo(() => ({ allow, recheck }), [allow, recheck]);
}
