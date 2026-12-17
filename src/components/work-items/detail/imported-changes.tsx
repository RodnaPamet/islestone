'use client';

/**
 * The source's changes an import kept on an item (sub-phase 5.5a, decision
 * 730), under the Activity: loaded on demand through `lazy-page-panels.tsx`,
 * so no work-item route's first load carries it.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { formatDateTime } from '@inflect/ui/lib/format-date';

import { useImportedChanges } from '../data/use-work-item-collab';

/**
 * The source's changes an import kept on the item (5.5a, decision 730):
 * "In CSV: Status from Open to Done · Ana · date", oldest first, a page of
 * 100 at a time, and the source key the item came with. Read-only: they are
 * history from elsewhere, never Islestone's own record.
 */
export function ImportedChanges({ workItemId }: { workItemId: string }) {
    const tImported = useTranslations('workItems.imported');
    const first = useImportedChanges(workItemId, null);
    if (!first.data || (first.data.changes.length === 0 && !first.data.source)) return null;
    const source = first.data.source;
    return (
        <section aria-labelledby={`imported-${workItemId}`} className="space-y-tight" data-testid="imported-changes">
            <h3 id={`imported-${workItemId}`} className="text-sm font-semibold text-content-emphasis">
                {tImported('heading')}
            </h3>
            {source && <p className="text-sm text-content-muted">{source.sourceKey ? tImported('sourceKey', { kind: source.sourceKind, key: source.sourceKey }) : tImported('source', { kind: source.sourceKind })}</p>}
            {first.data.changes.length > 0 && <ImportedChangesPage workItemId={workItemId} after={null} />}
        </section>
    );
}

function ImportedChangesPage({ workItemId, after }: { workItemId: string; after: string | null }) {
    const tImportedPage = useTranslations('workItems.imported');
    const page = useImportedChanges(workItemId, after);
    const [more, setMore] = useState(false);
    if (!page.data) return null;
    return (
        <>
            <ol className="space-y-tight" aria-label={tImportedPage('heading')}>
                {page.data.changes.map((c) => (
                    <li key={c.id} className="text-sm text-content-default">
                        {tImportedPage('change', { kind: c.sourceKind ?? 'CSV', field: c.field, from: c.from ?? tImportedPage('empty'), to: c.to ?? tImportedPage('empty') })}
                        <span className="text-content-muted">
                            {' '}
                            · {c.who ?? tImportedPage('someone')} · {formatDateTime(c.occurredAt)}
                        </span>
                    </li>
                ))}
            </ol>
            {page.data.next && !more && <Button variant="secondary" size="sm" text={tImportedPage('more')} onClick={() => setMore(true)} />}
            {page.data.next && more && <ImportedChangesPage workItemId={workItemId} after={page.data.next} />}
        </>
    );
}
