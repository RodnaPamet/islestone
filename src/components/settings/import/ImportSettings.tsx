'use client';

/**
 * Settings → Import (sub-phase 5.5a; docs/imports.md; owner decisions 719 to
 * 743): the workspace's imports, newest first, each with its file, status,
 * who started it and what it created, and "CSV import" to choose a file. A
 * file is sent as it is to `POST /imports/csv` (decision 739: a UTF-8,
 * UTF-16 or Windows-1251 CSV, at most the deployment's size); the import
 * opens on its own page, where it is mapped, checked and run.
 *
 * Since 5.5b, while Jira's own switch is open, the connected Jira sites
 * (`JiraSources`) and "Import from Jira", brought in through `React.lazy`
 * so the page's first load does not carry them (or the combobox and dialogs
 * they use) where Jira is closed; a placeholder while the chunk loads and,
 * behind an error boundary, a sentence if it cannot.
 *
 * The page's gate is Settings' own and the import's acts are `admin.manage`
 * and a person (`mayImport`), asked on the server and passed as `mayStart`;
 * nothing here asks a role or a key.
 *
 * Written fresh for Islestone.
 */
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Component, lazy, Suspense, useRef, useState, type ReactNode } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Plus } from '@inflect/ui/components/ui/icons/nucleo';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { useToast } from '@/components/ui/hooks';
import type { WorkImportListItem } from '@/lib/import/types';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { importRefusal, useCsvUpload, useImports } from './use-imports';

const JiraSources = lazy(() => import('./JiraSources').then((m) => ({ default: m.JiraSources })));

class JiraSourcesBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
    override state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    override render() {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

function ImportRow({ item }: { item: WorkImportListItem }) {
    const tRow = useTranslations('settings.import');
    const tenantHref = useTenantHref();
    const headingId = `import-${item.id}`;
    return (
        <section aria-labelledby={headingId} className="space-y-tight rounded-md border border-border-subtle p-default" data-testid="import-row">
            <div className="flex flex-wrap items-center justify-between gap-tight">
                <h2 id={headingId} className="text-base font-semibold text-content-emphasis">
                    <Link href={tenantHref(`/settings/import/${item.id}`)} className="hover:underline">
                        {item.jira ? tRow('jiraTitle', { key: item.jira.projectKey, site: item.jira.site }) : (item.fileName ?? tRow('sourceKind', { kind: item.sourceKind }))}
                    </Link>
                </h2>
                <span className="text-sm text-content-muted">{tRow(`status.${item.status}`)}</span>
            </div>
            <dl className="grid grid-cols-1 gap-x-default gap-y-tight text-sm md:grid-cols-3">
                <div>
                    <dt className="text-content-muted">{tRow('startedBy')}</dt>
                    <dd>{item.startedBy.name ?? tRow('formerMember')}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{tRow('createdAt')}</dt>
                    <dd>{formatDateTime(item.createdAt)}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{tRow('result')}</dt>
                    <dd>{item.completedAt ? tRow('resultLine', { created: item.created, refused: item.refused }) : tRow('notYet')}</dd>
                </div>
            </dl>
        </section>
    );
}

export function ImportSettings({ title, mayStart, jira }: { title: string; mayStart: boolean; jira: boolean }) {
    const t = useTranslations('settings.import');
    const toast = useToast();
    const router = useRouter();
    const tenantHref = useTenantHref();
    const imports = useImports();
    const upload = useCsvUpload();
    const input = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState(false);

    const choose = async (file: File | undefined) => {
        if (!file) return;
        setBusy(true);
        try {
            const created = await upload(file);
            router.push(tenantHref(`/settings/import/${created.id}`));
        } catch (err) {
            toast.error(importRefusal(err, t('uploadFailed')));
        } finally {
            setBusy(false);
        }
    };

    const list = imports.data?.imports ?? [];
    return (
        <DashboardLayout
            header={{
                title,
                description: t('description'),
                back: { smart: true },
                actions: mayStart ? (
                    <>
                        <input
                            ref={input}
                            id="import-csv-file"
                            type="file"
                            accept=".csv,text/csv"
                            className="sr-only"
                            aria-label={t('chooseFile')}
                            onChange={(e) => {
                                void choose(e.target.files?.[0]);
                                e.target.value = '';
                            }}
                        />
                        <Button variant="primary" icon={<Plus />} text={t('csvImport')} disabled={busy} loading={busy} onClick={() => input.current?.click()} />
                    </>
                ) : undefined,
            }}
            data-testid="import-settings-page"
        >
            {!mayStart && <p className="text-sm text-content-muted">{t('readOnly')}</p>}
            <p className="text-sm text-content-muted">{t('fileHint')}</p>
            {mayStart && jira && (
                <JiraSourcesBoundary fallback={<p className="text-sm text-content-muted">{t('sources.chunkFailed')}</p>}>
                    <Suspense fallback={<div aria-hidden="true" className="h-24 animate-pulse rounded-md bg-bg-muted" />}>
                        <JiraSources />
                    </Suspense>
                </JiraSourcesBoundary>
            )}
            {imports.error && <p role="alert">{importRefusal(imports.error, t('loadFailed'))}</p>}
            {imports.data && list.length === 0 && <p className="text-sm text-content-muted">{t('empty')}</p>}
            <div className="space-y-default">
                {list.map((item) => (
                    <ImportRow key={item.id} item={item} />
                ))}
            </div>
        </DashboardLayout>
    );
}
