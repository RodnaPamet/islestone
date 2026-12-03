'use client';

/**
 * An item's two page panels (sub-phase 4.1c; decision 353): "Link a page",
 * a picker over the pages the caller may read, and "Mentioned in pages", the
 * pages whose text names the item. `lazy-page-panels.tsx` loads this module
 * on demand, so the work-item routes' first load does not carry it or the
 * reads it makes (decision 481).
 *
 * Written fresh for Islestone.
 */
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';

import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { pagePath } from '@/lib/pages/paths';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { useWorkItemCollab } from '../data/use-work-item-collab';
import { useMentioningPages, usePageLinkOptions } from '../data/use-work-item-refs';

/** "Link a page" (4.1c, decision 353): a page by title the caller may read. */
export function PageLinkPicker({ workItemId }: { workItemId: string }) {
    const tPageLink = useTranslations('workItems');
    const collab = useWorkItemCollab(workItemId);
    const [search, setSearch] = useState('');
    const { data, isLoading } = usePageLinkOptions(search);
    const options = useMemo<ComboboxOption[]>(() => (data?.pages ?? []).map((p) => ({ value: p.id, label: p.title })), [data]);
    return (
        <Combobox
            id={`links-page-${workItemId}`}
            selected={null}
            setSelected={(o) => o && void collab.addPageLink(o.value)}
            options={search.trim() && !isLoading ? options : undefined}
            onSearchChange={setSearch}
            shouldFilter={false}
            caret
            placeholder={tPageLink('detail.linkPage')}
            searchPlaceholder={tPageLink('detail.searchPages')}
            buttonProps={{ 'aria-label': tPageLink('detail.linkPage') }}
        />
    );
}

/** "Mentioned in pages" (4.1c, decision 353): the pages the reader may read whose text names this item. */
export function MentionedInPagesPanel({ workItemId }: { workItemId: string }) {
    const tMentioned = useTranslations('workItems');
    const tenantHref = useTenantHref();
    const { data } = useMentioningPages(workItemId);
    if (!data || !data.readsPages || data.pages.length === 0) return null;
    return (
        <section aria-labelledby={`mentioned-in-pages-${workItemId}`} className="space-y-tight" data-testid="mentioned-in-pages">
            <h2 id={`mentioned-in-pages-${workItemId}`} className="text-sm font-semibold text-content-emphasis">
                {tMentioned('detail.mentionedInPages')}
            </h2>
            <ul className="space-y-tight" aria-label={tMentioned('detail.mentionedInPages')}>
                {data.pages.map((p) => (
                    <li key={p.id} className="text-sm">
                        <NextLink href={tenantHref(pagePath(p.id))} className="text-content-info underline">
                            {p.title}
                        </NextLink>
                    </li>
                ))}
            </ul>
        </section>
    );
}
