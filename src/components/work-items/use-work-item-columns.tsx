'use client';

/**
 * The work-item list's columns (key, title linking to the item's page, state,
 * priority, assignee, due date), with the repeat and paperclip marks
 * beside the title (2.5d, 4.4b), shared by the list layout and My Work's
 * sections so every list reads the same.
 *
 * Written fresh for Islestone (sub-phase 2.3; shared with My Work by owner
 * decision 54).
 */
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useMemo } from 'react';
import { Paperclip } from 'lucide-react';

import { createColumns } from '@/components/ui/table';
import type { ColumnDef } from '@/components/ui/table/types';
import { useTenantHref } from '@/lib/tenant-context-provider';
import { workItemPath } from '@/lib/work-item-paths';
import type { WorkItemRow } from '@/lib/work-items/types';

import { PriorityBadge, ReviewBadge, StateBadge } from './badges';
import { memberLabel, useMembers, useWorkConfig } from './data/use-work-config';
import { customFieldText } from './fields/custom-field-format';
import { EstimateText } from './fields/EstimateInput';
import { countedEstimate } from '@/lib/work-items/estimate';

/**
 * `extended` (the list with its column gear, 2.4) adds created, updated, type
 * and the page's custom fields; it and `options.review` (My Work, 2.8b) add
 * the review column.
 */
export function useWorkItemColumns(extended = false, options: { review?: boolean } = {}) {
    const withReview = extended || options.review === true;
    const tCols = useTranslations('workItems');
    const config = useWorkConfig();
    const router = useRouter();
    const tenantHref = useTenantHref();
    const { byId: memberById } = useMembers();

    return useMemo(() => {
        const memberName = (id: string | null) => (id ? memberLabel(memberById.get(id)) : null);
        const openPage = (row: WorkItemRow) => router.push(tenantHref(workItemPath(row.key)));
        return createColumns<WorkItemRow>([
            { id: 'key', header: tCols('col.key'), cell: ({ row }) => <span className="font-mono text-xs text-content-muted">{row.original.key}</span> },
            {
                id: 'title',
                header: tCols('col.title'),
                cell: ({ row }) => (
                    <a
                        href={tenantHref(workItemPath(row.original.key))}
                        className="text-content-emphasis hover:underline"
                        onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            openPage(row.original);
                        }}
                    >
                        {row.original.title}
                        {(row.original.repeats || row.original.recurrenceId) && (
                            <span className="ml-2 rounded border border-border-subtle px-1 text-xs text-content-muted">
                                {row.original.repeats ? tCols('repeat.badgeRepeats') : tCols('repeat.badgeOccurrence')}
                            </span>
                        )}
                        {/* Sub-phase 4.4b: the item's own live, listed files, a count and no column or filter; read with the list (owner decision 517). */}
                        {(row.original.attachmentCount ?? 0) > 0 && (
                            <span
                                className="ml-2 inline-flex items-center gap-0.5 text-xs text-content-muted"
                                aria-label={tCols('attachments.paperclip', { count: row.original.attachmentCount ?? 0 })}
                                title={tCols('attachments.paperclip', { count: row.original.attachmentCount ?? 0 })}
                            >
                                <Paperclip className="size-3" aria-hidden />
                                {row.original.attachmentCount}
                            </span>
                        )}
                    </a>
                ),
            },
            {
                id: 'state',
                header: tCols('col.state'),
                cell: ({ row }) => <StateBadge name={config.stateById.get(row.original.stateId)?.name} category={row.original.stateCategory} />,
            },
            { id: 'priority', header: tCols('col.priority'), cell: ({ row }) => <PriorityBadge priority={row.original.priority} /> },
            {
                id: 'assignee',
                header: tCols('col.assignee'),
                cell: ({ row }) => memberName(row.original.assigneeId) ?? <span className="text-content-muted">{tCols('detail.unassigned')}</span>,
            },
            { id: 'due', header: tCols('col.dueDate'), cell: ({ row }) => row.original.dueDate ?? '' },
            // Sub-phase 2.8b: where the item's review stands (the open step and
            // how many it waits on, Signed off, Returned).
            ...(withReview ? [{ id: 'review', header: tCols('col.review'), cell: ({ row }) => <ReviewBadge review={row.original.review} /> } satisfies ColumnDef<WorkItemRow>] : []),
            // Sub-phase 2.4: hidden until the column gear (or a saved view) shows them.
            ...(extended ? extendedColumns() : []),
        ]);
        function extendedColumns(): Array<ColumnDef<WorkItemRow>> {
            return [
            { id: 'created', header: tCols('col.created'), cell: ({ row }) => row.original.createdAt.slice(0, 10) },
            { id: 'updated', header: tCols('col.updated'), cell: ({ row }) => row.original.updatedAt.slice(0, 10) },
            { id: 'type', header: tCols('col.type'), cell: ({ row }) => config.typeById.get(row.original.typeId)?.name ?? '' },
            {
                id: 'cycle',
                header: tCols('col.cycle'),
                cell: ({ row }) => {
                    const cycle = row.original.cycleId ? config.cycleById.get(row.original.cycleId) : undefined;
                    return cycle ? cycle.name?.trim() || tCols('cycle.numbered', { number: cycle.number }) : '';
                },
            },
            {
                id: 'milestone',
                header: tCols('col.milestone'),
                cell: ({ row }) => (row.original.milestoneId ? config.milestoneById.get(row.original.milestoneId)?.name ?? '' : ''),
            },
            // Sub-phase 2.4b: who the item waits on (hidden until the gear shows it).
            { id: 'waitingOn', header: tCols('col.waitingOn'), cell: ({ row }) => memberName(row.original.waitingOnUserId ?? null) ?? '' },
            // Sub-phase 3.4a: the estimate in the item's team's unit; blank for none or for a team that does not estimate.
            {
                id: 'estimate',
                header: tCols('col.estimate'),
                cell: ({ row }) => {
                    const unit = config.estimateUnitOfTeam(row.original.teamId);
                    return <EstimateText unit={unit} value={countedEstimate(unit, row.original)} />;
                },
            },
            ...(config.customFields ?? [])
                .filter((f) => !f.archived)
                .map((field): ColumnDef<WorkItemRow> => ({
                    id: `cf:${field.id}`,
                    header: field.name,
                    cell: ({ row }) => {
                        const value = row.original.customFields?.[field.id];
                        const text = customFieldText(field, value, (id) => memberLabel(memberById.get(id)), tCols('customFields.checked'));
                        if (field.type === 'URL' && typeof value === 'string' && /^https?:\/\//.test(value)) {
                            return (
                                <a href={value} target="_blank" rel="noopener noreferrer nofollow" className="hover:underline" onClick={(e) => e.stopPropagation()}>
                                    {text}
                                </a>
                            );
                        }
                        return text;
                    },
                })),
            ];
        }
    }, [tCols, config, router, tenantHref, memberById, extended, withReview]);
}

/** The column gear's columns for the list: the 2.3 six by default, the rest hidden until chosen. */
export function useWorkItemColumnChoices() {
    const tChoice = useTranslations('workItems');
    const config = useWorkConfig();
    return useMemo(
        () => [
            { id: 'key', label: tChoice('col.key') },
            { id: 'title', label: tChoice('col.title'), alwaysVisible: true },
            { id: 'state', label: tChoice('col.state') },
            { id: 'priority', label: tChoice('col.priority') },
            { id: 'assignee', label: tChoice('col.assignee') },
            { id: 'due', label: tChoice('col.dueDate') },
            { id: 'created', label: tChoice('col.created'), defaultVisible: false },
            { id: 'updated', label: tChoice('col.updated'), defaultVisible: false },
            { id: 'type', label: tChoice('col.type'), defaultVisible: false },
            { id: 'cycle', label: tChoice('col.cycle'), defaultVisible: false },
            { id: 'milestone', label: tChoice('col.milestone'), defaultVisible: false },
            { id: 'estimate', label: tChoice('col.estimate'), defaultVisible: false },
            { id: 'review', label: tChoice('col.review'), defaultVisible: false },
            ...(config.customFields ?? []).filter((f) => !f.archived).map((f) => ({ id: `cf:${f.id}`, label: f.name, defaultVisible: false })),
        ],
        [tChoice, config],
    );
}
