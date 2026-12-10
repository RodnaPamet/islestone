'use client';

/**
 * The checklists list (sub-phase 4.5a; `docs/porting/maps/4.5.md`, "The
 * UI"): the Checklists page's Checklists tab (the workspace's checklists and
 * every visible project's) and a project's Checklists subpage (its own). Each
 * name opens the editor; the page offers "Checklist" (a new one) only when
 * the server says the viewer may create one in that scope. Since 4.5b the
 * page's second tab lists records (`ChecklistsTabs`).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useMemo } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Plus } from '@inflect/ui/components/ui/icons/nucleo';
import { EntityListPage } from '@/components/layout/EntityListPage';
import { createColumns } from '@/components/ui/table';
import { checklistEditorPage, type ChecklistSummary } from '@/lib/checklists/types';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { useChecklistList, type ChecklistListScope } from './data/use-checklists';
import { ChecklistsTabs } from './record/ChecklistsTabs';

export interface ChecklistsViewProps {
    scope: ChecklistListScope;
    title: string;
    description: string;
    /** The visible projects, for the scope column (the Checklists page). */
    projects?: ReadonlyArray<{ id: string; name: string; keyPrefix: string }>;
    /** Where "Checklist" opens a new one; absent when the viewer may not create one here (asked on the server). */
    newHref?: string;
    /** The tabs' base path (4.5b): `/checklists`, or a project's checklists page. */
    tabsBase: string;
    /** Shown above the table when the scope is read-only (an archived project). */
    readOnlyNote?: string;
}

export function ChecklistsView({ scope, title, description, projects, newHref, readOnlyNote, tabsBase }: ChecklistsViewProps) {
    const t = useTranslations('checklists');
    const tenantHref = useTenantHref();
    const router = useRouter();
    const { data, error, isLoading } = useChecklistList(scope);
    const projectById = useMemo(() => new Map((projects ?? []).map((p) => [p.id, p])), [projects]);
    const rows = useMemo(() => [...(data ?? [])].sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name)), [data]);

    const columns = useMemo(
        () =>
            createColumns<ChecklistSummary>([
                {
                    id: 'name',
                    header: t('col.name'),
                    cell: ({ row }) => (
                        <a href={tenantHref(checklistEditorPage(row.original))} className="text-content-emphasis hover:underline">
                            {row.original.name}
                        </a>
                    ),
                },
                ...(scope.kind === 'all'
                    ? [
                          {
                              id: 'scope',
                              header: t('col.scope'),
                              cell: ({ row }: { row: { original: ChecklistSummary } }) =>
                                  row.original.projectId ? (projectById.get(row.original.projectId)?.name ?? t('scopeProject')) : t('scopeWorkspace'),
                          },
                      ]
                    : []),
                { id: 'version', header: t('col.version'), cell: ({ row }) => t('versionNumber', { number: row.original.currentVersionNumber }) },
                { id: 'status', header: t('col.status'), cell: ({ row }) => (row.original.archived ? t('archived') : t('live')) },
            ]),
        [t, tenantHref, scope.kind, projectById],
    );

    return (
        <EntityListPage<ChecklistSummary>
            header={{
                title,
                description: readOnlyNote ? `${description} ${readOnlyNote}` : description,
                actions: newHref ? <Button variant="primary" icon={<Plus />} text={t('new')} onClick={() => router.push(tenantHref(newHref))} /> : undefined,
            }}
            banner={<ChecklistsTabs base={tabsBase} />}
            table={{
                data: rows,
                columns,
                loading: isLoading,
                error: error ? t('loadFailed') : undefined,
                getRowId: (r) => r.id,
                selectionEnabled: false,
                emptyState: newHref ? t('emptyEditable') : t('empty'),
                resourceName: (plural: boolean) => (plural ? t('resourcePlural') : t('resource')),
                'data-testid': 'checklists-table',
            }}
        />
    );
}
