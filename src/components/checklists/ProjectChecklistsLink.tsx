'use client';

/**
 * The project page's link to its checklists (sub-phase 4.5a; decision 479),
 * in the page header's actions, shown to a reader of checklists (asked on the
 * server).
 *
 * Written fresh for Islestone.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { projectChecklistsPage } from '@/lib/checklists/types';
import { useTenantHref } from '@/lib/tenant-context-provider';

export function ProjectChecklistsLink({ keyPrefix }: { keyPrefix: string }) {
    const tLink = useTranslations('checklists');
    const tenantHref = useTenantHref();
    return (
        <Link
            href={tenantHref(projectChecklistsPage(keyPrefix))}
            className="rounded-md border border-border-default px-3 py-1.5 text-sm text-content-default hover:bg-bg-muted"
        >
            {tLink('open')}
        </Link>
    );
}
