'use client';

/**
 * A page's versions (sub-phase 4.1e; docs/pages.md, "Versions"; owner
 * decisions 348 to 350): the list, newest first, with "Current" (the page's
 * stored content) at its head; the chosen version's content as the server
 * wrote it (`PageDocument`); "Save version" with an optional name; "Restore
 * this version" through the undo toast; and "Compare", the copied diff
 * (`PageVersionDiff`), loaded on demand so jsdiff is in no first load. Every
 * write is offered only where the server said so (`affordances`). People are
 * named only for a reader of work items (the server leaves `people` empty
 * otherwise, 4.1c rule 8).
 *
 * A canvas's versions (4.2d, decision 395) are listed, saved and restored
 * the same way; a version is drawn read-only from its records
 * (`CanvasVersionPreview`) and two are compared on the drawing with a list
 * of changes (`CanvasVersionCompare`), both loaded on demand with the
 * editor, so neither tldraw nor the diff is in the page's first load.
 *
 * Written fresh for Islestone.
 */
import dynamic from 'next/dynamic';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Skeleton } from '@inflect/ui/components/ui/skeleton';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { SettingsFormModal } from '@/components/settings/SettingsFormModal';
import { EntityDetailLayout } from '@/components/layout/EntityDetailLayout';
import { FormField } from '@/components/ui/form-field';
import { useToast } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import { canvasKindOf } from '@/lib/canvas/kind';
import { CURRENT_VERSION_ID, PAGE_VERSION_NAME_MAX, type PageVersionData, type PageVersionsData } from '@/lib/pages/versions';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { pageRefusal } from '../use-pages';
import { PageDocument } from './PageDocument';
import { usePageVersionContent, usePageVersions, usePageVersionWrites } from './use-page-versions';

const PageVersionDiff = dynamic(() => import('./PageVersionDiff'), { ssr: false, loading: () => <Skeleton className="h-24 w-full" /> });
const CanvasVersionPreview = dynamic(() => import('@/components/canvas/CanvasVersionView').then((m) => m.CanvasVersionPreview), {
    ssr: false,
    loading: () => <Skeleton className="h-40 w-full" />,
});
const CanvasVersionCompare = dynamic(() => import('@/components/canvas/CanvasVersionView').then((m) => m.CanvasVersionCompare), {
    ssr: false,
    loading: () => <Skeleton className="h-24 w-full" />,
});

function SaveVersionDialog({ open, onClose, onSave }: { open: boolean; onClose: () => void; onSave: (name: string | null) => Promise<void> }) {
    const tSave = useTranslations('pages.versions');
    const [name, setName] = useState('');
    return (
        <SettingsFormModal
            open={open}
            onOpenChange={(o) => {
                if (!o) {
                    setName('');
                    onClose();
                }
            }}
            title={tSave('saveTitle')}
            description={tSave('saveDescription')}
            submitLabel={tSave('save')}
            onSubmit={async () => {
                try {
                    await onSave(name.trim() ? name.trim() : null);
                    setName('');
                    return null;
                } catch (err) {
                    return pageRefusal(err, tSave('saveFailed'));
                }
            }}
        >
            <FormField label={tSave('name')} description={tSave('nameHint')}>
                <Input id="page-version-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={PAGE_VERSION_NAME_MAX} autoFocus />
            </FormField>
        </SettingsFormModal>
    );
}

export function PageVersionsView({ initial }: { initial: PageVersionsData }) {
    const t = useTranslations('pages.versions');
    const tenantHref = useTenantHref();
    const toast = useToast();
    const pageId = initial.page.id;
    const { data } = usePageVersions(pageId, initial);
    const list = data ?? initial;
    const writes = usePageVersionWrites(pageId);
    const hasCurrent = list.currentAt !== null;
    const [selected, setSelected] = useState<string | null>(hasCurrent ? CURRENT_VERSION_ID : (list.versions[0]?.id ?? null));
    const [comparing, setComparing] = useState(false);
    const [compare, setCompare] = useState<{ fromId: string; toId: string } | null>(null);
    const [saving, setSaving] = useState(false);
    const content = usePageVersionContent(pageId, selected);
    const pageHref = tenantHref(`/pages/${encodeURIComponent(pageId)}`);
    const canvas = list.page.kind === 'CANVAS';
    const canvasKind = canvasKindOf(list.page.canvasKind);

    const originLabel = { AUTOMATIC: t('origin.automatic'), SAVED: t('origin.saved'), BEFORE_RESTORE: t('origin.beforeRestore') } as const;
    const labelOf = (v: PageVersionData) => (v.name ? t('namedLabel', { number: v.number, name: v.name }) : t('label', { number: v.number }));
    const named = (ids: readonly string[]) => ids.map((id) => list.people[id]).filter((n): n is string => Boolean(n));
    const personName = (id: string | null) => (id ? (list.people[id] ?? null) : null);
    const chosen = list.versions.find((v) => v.id === selected) ?? null;
    const options = [...(hasCurrent ? [{ id: CURRENT_VERSION_ID, label: t('current') }] : []), ...list.versions.map((v) => ({ id: v.id, label: labelOf(v) }))];

    const openCompare = () => {
        const to = hasCurrent ? CURRENT_VERSION_ID : (list.versions[0]?.id ?? '');
        const from = selected && selected !== to ? selected : (options.find((o) => o.id !== to)?.id ?? to);
        setCompare({ fromId: from, toId: to });
        setComparing(true);
    };

    return (
        <EntityDetailLayout
            back={{ smart: true }}
            breadcrumbs={[{ label: list.page.title, href: pageHref }, { label: t('heading') }]}
            title={t('title', { title: list.page.title })}
            actions={
                <span className="flex flex-wrap gap-tight">
                    {options.length >= 2 && <Button variant="secondary" text={t('compareAction')} onClick={openCompare} data-testid="page-versions-compare" />}
                    {list.affordances.save && <Button variant="primary" text={t('save')} onClick={() => setSaving(true)} data-testid="page-versions-save" />}
                </span>
            }
        >
            {comparing && compare ? (
                <section aria-labelledby="page-versions-compare-heading" className="space-y-default">
                    <div className="flex flex-wrap items-center justify-between gap-tight">
                        <h2 id="page-versions-compare-heading" className="text-lg font-semibold text-content-emphasis">
                            {t('compareHeading')}
                        </h2>
                        <Button variant="secondary" text={t('closeCompare')} onClick={() => setComparing(false)} />
                    </div>
                    {canvas ? (
                        <CanvasVersionCompare pageId={pageId} canvasKind={canvasKind} options={options} fromId={compare.fromId} toId={compare.toId} onChange={setCompare} readsItems={list.readsWorkItems} />
                    ) : (
                        <PageVersionDiff pageId={pageId} options={options} fromId={compare.fromId} toId={compare.toId} onChange={setCompare} />
                    )}
                </section>
            ) : null}
            <div className="grid gap-default md:grid-cols-[minmax(14rem,18rem)_1fr]">
                <section aria-labelledby="page-versions-list-heading" className="space-y-compact">
                    <h2 id="page-versions-list-heading" className="text-lg font-semibold text-content-emphasis">
                        {t('heading')}
                    </h2>
                    {options.length === 0 ? (
                        <p className="text-sm text-content-muted">{t('none')}</p>
                    ) : (
                        <ul className="space-y-tight" data-testid="page-versions-list">
                            {hasCurrent && (
                                <li>
                                    <button
                                        type="button"
                                        className="w-full rounded-md border border-border-subtle px-3 py-2 text-left text-sm hover:bg-bg-muted aria-[current=true]:border-border-emphasis"
                                        aria-current={selected === CURRENT_VERSION_ID}
                                        onClick={() => setSelected(CURRENT_VERSION_ID)}
                                    >
                                        <span className="block font-medium text-content-emphasis">{t('current')}</span>
                                        <span className="block text-xs text-content-muted">{t('storedAt', { when: formatDateTime(list.currentAt!) })}</span>
                                    </button>
                                </li>
                            )}
                            {list.versions.map((v) => {
                                const by = personName(v.createdByUserId);
                                return (
                                    <li key={v.id}>
                                        <button
                                            type="button"
                                            className="w-full rounded-md border border-border-subtle px-3 py-2 text-left text-sm hover:bg-bg-muted aria-[current=true]:border-border-emphasis"
                                            aria-current={selected === v.id}
                                            onClick={() => setSelected(v.id)}
                                            data-testid="page-version-row"
                                        >
                                            <span className="block font-medium text-content-emphasis">{labelOf(v)}</span>
                                            <span className="block text-xs text-content-muted">
                                                {originLabel[v.origin]} · {formatDateTime(v.createdAt)}
                                                {by ? ` · ${t('by', { name: by })}` : ''}
                                            </span>
                                            {v.contributorIds.length > 0 && (
                                                <span className="block text-xs text-content-subtle">
                                                    {named(v.contributorIds).length === v.contributorIds.length
                                                        ? t('contributors', { names: named(v.contributorIds).join(', ') })
                                                        : t('contributorCount', { count: v.contributorIds.length })}
                                                </span>
                                            )}
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                    {list.truncated && <p className="text-xs text-content-muted">{t('truncated')}</p>}
                </section>
                <section aria-labelledby="page-version-content-heading" className="min-w-0 space-y-default">
                    <div className="flex flex-wrap items-center justify-between gap-tight">
                        <h2 id="page-version-content-heading" className="text-lg font-semibold text-content-emphasis">
                            {selected === CURRENT_VERSION_ID ? t('current') : chosen ? labelOf(chosen) : t('noneChosen')}
                        </h2>
                        {chosen && list.affordances.restore && (
                            <Button variant="secondary" text={t('restore')} onClick={() => writes.restore(chosen, () => setSelected(hasCurrent ? CURRENT_VERSION_ID : chosen.id))} data-testid="page-version-restore" />
                        )}
                    </div>
                    {selected === null ? null : content.error ? (
                        <p className="text-sm text-content-error">{pageRefusal(content.error, t('loadFailed'))}</p>
                    ) : !content.data ? (
                        <Skeleton className="h-40 w-full" />
                    ) : canvas && content.data.canvas ? (
                        content.data.canvas.records.some((r) => r.typeName === 'shape') ? (
                            <CanvasVersionPreview
                                pageId={pageId}
                                canvasKind={canvasKind}
                                records={content.data.canvas.records}
                                readsItems={list.readsWorkItems}
                                label={selected === CURRENT_VERSION_ID ? t('current') : chosen ? labelOf(chosen) : t('noneChosen')}
                            />
                        ) : (
                            <p className="text-sm text-content-muted">{t('empty')}</p>
                        )
                    ) : content.data.html.length === 0 ? (
                        <p className="text-sm text-content-muted">{t('empty')}</p>
                    ) : (
                        <PageDocument html={content.data.html} className="rounded-md border border-border-subtle p-4" data-testid="page-version-content" />
                    )}
                </section>
            </div>
            <SaveVersionDialog
                open={saving}
                onClose={() => setSaving(false)}
                onSave={async (name) => {
                    const saved = await writes.save(name);
                    toast.success(saved.version ? t('saved', { number: saved.version.number }) : t('savedPending'));
                    if (saved.version) setSelected(saved.version.id);
                }}
            />
        </EntityDetailLayout>
    );
}
