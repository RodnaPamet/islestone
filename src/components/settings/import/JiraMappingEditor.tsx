'use client';

/**
 * A Jira import's mapping (sub-phase 5.5b; docs/imports.md, "The Jira
 * mapping"; owner decisions 726 (D8) and 727): where the items go, each of
 * the project's statuses to a workflow state of the target team (unmapped:
 * the team's default state), each issue type to a work item type (unmapped:
 * the type for other issues), each priority to Islestone's five, each link
 * type to Blocks, Relates or not imported, and defaults for the fields an
 * open item must hold. "Fill in suggestions" applies the client-safe
 * suggestions (`src/lib/import/jira-mapping.ts`): the same name, else the
 * state of the status's category; nothing is chosen until the person saves.
 *
 * The page offers the editor's writes only as the import's `viewer` says.
 *
 * The module also holds the rest of a Jira import's page that a CSV import
 * never shows (what the dry run found beyond the counts, and "Import again"
 * from the same source and project), so the import page loads all of it as
 * one chunk through `React.lazy`.
 *
 * Written fresh for Islestone.
 */
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Card } from '@inflect/ui/components/ui/card';
import { Heading } from '@inflect/ui/components/ui/typography';
import { useProjects, useTeam, useWorkItemTypes } from '@/components/settings/settings-data';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { DatePicker } from '@/components/ui/date-picker/date-picker';
import { parseYMD, toYMD } from '@/components/ui/date-picker/date-utils';
import { FormField } from '@/components/ui/form-field';
import { useToast } from '@/components/ui/hooks';
import { WORK_ITEM_PRIORITIES, foldValue, type ImportPriority } from '@/lib/import/csv-mapping';
import {
    JIRA_LINK_TARGETS,
    JiraMappingSchema,
    suggestJiraLinks,
    suggestJiraPriorities,
    suggestJiraStatuses,
    suggestJiraTypes,
    type JiraMapping,
} from '@/lib/import/jira-mapping';
import type { WorkImportDto } from '@/lib/import/types';
import { formatBytes } from '@/lib/format-bytes';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { TargetPicker } from './TargetPicker';
import { importRefusal, useImportWrites, useJiraWrites } from './use-imports';

export function JiraMappingEditor({ imp }: { imp: WorkImportDto }) {
    const tJira = useTranslations('settings.import.jira');
    const tMap = useTranslations('settings.import');
    const toast = useToast();
    const writes = useImportWrites(imp.id);
    const projects = useProjects();
    const types = useWorkItemTypes();
    const cat = imp.jira!.catalogue;
    const editable = imp.viewer.setMapping;
    const [draft, setDraft] = useState<JiraMapping>(
        imp.jira!.mapping ?? {
            version: 1,
            kind: 'jira',
            target: { kind: 'new', teamId: '', name: cat.project.name.slice(0, 100), keyPrefix: cat.project.key.slice(0, 10) },
            statuses: {},
            types: {},
            defaultTypeId: '',
            priorities: suggestJiraPriorities(cat.priorities),
            links: suggestJiraLinks(cat.linkTypes),
            defaults: {},
        },
    );
    const [busy, setBusy] = useState(false);

    const teamId = draft.target.kind === 'new' ? draft.target.teamId : (projects.data?.find((p) => p.id === (draft.target.kind === 'existing' ? draft.target.projectId : ''))?.teamId ?? '');
    const team = useTeam(teamId || '__none');
    const states = (teamId ? (team.data?.workflowStates ?? []) : []).filter((s) => !s.archivedAt);
    const stateOptions: ComboboxOption[] = states.map((s) => ({ value: s.id, label: s.name }));
    const liveTypes = (types.data ?? []).filter((x) => !x.archivedAt);
    const typeOptions: ComboboxOption[] = liveTypes.map((x) => ({ value: x.id, label: x.name }));
    const priorityOptions: ComboboxOption[] = WORK_ITEM_PRIORITIES.map((p) => ({ value: p, label: tMap(`priority.${p}`) }));
    const linkOptions: ComboboxOption[] = JIRA_LINK_TARGETS.map((l) => ({ value: l, label: tJira(`link.${l}`) }));

    const suggest = () =>
        setDraft((d) => ({
            ...d,
            statuses: { ...suggestJiraStatuses(cat.statuses, states), ...d.statuses },
            types: { ...suggestJiraTypes(cat.types, liveTypes), ...d.types },
            priorities: { ...suggestJiraPriorities(cat.priorities), ...d.priorities },
            links: { ...suggestJiraLinks(cat.linkTypes), ...d.links },
        }));

    const save = async () => {
        const parsed = JiraMappingSchema.safeParse(draft);
        if (!parsed.success) {
            toast.error(parsed.error.issues[0]?.message ?? tMap('mappingInvalid'));
            return;
        }
        setBusy(true);
        try {
            await writes.setMapping(parsed.data, imp.version);
            toast.success(tMap('mappingSaved'));
        } catch (err) {
            toast.error(importRefusal(err, tMap('mappingFailed')));
        } finally {
            setBusy(false);
        }
    };

    const row = <K extends 'statuses' | 'types' | 'priorities' | 'links'>(key: K, id: string, label: string, options: ComboboxOption[], placeholder: string, index: number) => {
        const map = draft[key] as Record<string, string>;
        return (
            <div key={id} className="grid grid-cols-1 items-center gap-tight md:grid-cols-2" data-testid={`jira-${key}-row`}>
                <span className="text-sm">{label}</span>
                <Combobox
                    id={`jira-${key}-${index}`}
                    selected={options.find((o) => o.value === map[id]) ?? null}
                    setSelected={(o) => {
                        const next = { ...map };
                        if (o) next[id] = o.value;
                        else delete next[id];
                        setDraft((d) => ({ ...d, [key]: next }));
                    }}
                    options={options}
                    placeholder={placeholder}
                    caret
                    buttonProps={{ 'aria-label': tJira('mapOf', { name: label }) }}
                />
            </div>
        );
    };

    return (
        <Card as="section" aria-labelledby="import-mapping-heading" className="space-y-default" data-testid="jira-mapping">
            <div className="flex flex-wrap items-center justify-between gap-tight">
                <Heading level={2} id="import-mapping-heading">
                    {tMap('mappingHeading')}
                </Heading>
                {editable && <Button variant="secondary" text={tJira('suggest')} onClick={suggest} disabled={!teamId} />}
            </div>
            <TargetPicker value={draft.target} disabled={!editable} onChange={(target) => setDraft((d) => ({ ...d, target, statuses: {} }))} />
            <fieldset className="space-y-tight" disabled={!editable}>
                <legend className="text-sm font-medium">{tJira('statuses')}</legend>
                {cat.statuses.map((s, i) => row('statuses', s.id, tJira('statusLabel', { name: s.name, category: tJira(`category.${s.category}`) }), stateOptions, tMap('unmapped.status'), i))}
            </fieldset>
            <FormField label={tJira('defaultType')} description={tMap('defaultTypeHint')} required>
                <Combobox
                    id="import-default-type"
                    selected={typeOptions.find((o) => o.value === draft.defaultTypeId) ?? null}
                    setSelected={(o) => o && setDraft((d) => ({ ...d, defaultTypeId: o.value }))}
                    options={typeOptions}
                    caret
                />
            </FormField>
            <fieldset className="space-y-tight" disabled={!editable}>
                <legend className="text-sm font-medium">{tJira('types')}</legend>
                {cat.types.map((x, i) => row('types', x.id, x.name, typeOptions, tMap('unmapped.type'), i))}
            </fieldset>
            <fieldset className="space-y-tight" disabled={!editable}>
                <legend className="text-sm font-medium">{tJira('priorities')}</legend>
                {cat.priorities.map((p, i) => row('priorities', foldValue(p), p, priorityOptions, tMap('unmapped.priority'), i))}
            </fieldset>
            <fieldset className="space-y-tight" disabled={!editable}>
                <legend className="text-sm font-medium">{tJira('links')}</legend>
                <p className="text-xs text-content-muted">{tJira('linksHint')}</p>
                {cat.linkTypes.map((l, i) => row('links', l.id, tJira('linkLabel', { name: l.name, outward: l.outward }), linkOptions, tJira('link.ignore'), i))}
            </fieldset>
            <fieldset className="space-y-tight" disabled={!editable}>
                <legend className="text-sm font-medium">{tMap('defaults')}</legend>
                <p className="text-xs text-content-muted">{tMap('defaultsHint')}</p>
                <div className="grid grid-cols-1 gap-default md:grid-cols-3">
                    <FormField label={tMap('defaultDue')}>
                        <DatePicker id="import-default-due" value={draft.defaults.dueDate ? parseYMD(draft.defaults.dueDate) : null} onChange={(day) => setDraft((d) => ({ ...d, defaults: { ...d.defaults, dueDate: day ? (toYMD(day) ?? undefined) : undefined } }))} />
                    </FormField>
                    <FormField label={tMap('defaultStart')}>
                        <DatePicker id="import-default-start" value={draft.defaults.startDate ? parseYMD(draft.defaults.startDate) : null} onChange={(day) => setDraft((d) => ({ ...d, defaults: { ...d.defaults, startDate: day ? (toYMD(day) ?? undefined) : undefined } }))} />
                    </FormField>
                    <FormField label={tMap('defaultPriority')}>
                        <Combobox
                            id="import-default-priority"
                            selected={priorityOptions.find((o) => o.value === draft.defaults.priority) ?? null}
                            setSelected={(o) => setDraft((d) => ({ ...d, defaults: { ...d.defaults, priority: (o?.value as ImportPriority | undefined) ?? undefined } }))}
                            options={priorityOptions}
                            caret
                        />
                    </FormField>
                </div>
            </fieldset>
            {editable && <Button variant="primary" text={tMap('saveMapping')} disabled={busy} loading={busy} onClick={() => void save()} />}
        </Card>
    );
}


/** What a Jira dry run found beyond the counts: the changes kept, the attachments' bytes, what is counted and not imported. */
export function JiraDryRunExtras({ dryRun }: { dryRun: NonNullable<WorkImportDto['dryRun']> }) {
    const tExtras = useTranslations('settings.import.jira');
    return (
        <ul className="list-disc pl-6 text-sm" data-testid="import-jira-extras">
            {dryRun.changes !== undefined && <li>{tExtras('changesLine', { count: dryRun.changes })}</li>}
            {dryRun.attachmentBytes !== undefined && dryRun.attachmentBytes > 0 && <li>{tExtras('attachmentBytes', { size: formatBytes(dryRun.attachmentBytes) })}</li>}
            {dryRun.notImported && <li>{tExtras('notImported', dryRun.notImported)}</li>}
        </ul>
    );
}

/** "Import again" for a Jira import: a new import of the same source and project, naming this one (its mapping comes along). */
export function JiraImportAgain({ imp, disabled }: { imp: WorkImportDto; disabled: boolean }) {
    const tAgain = useTranslations('settings.import');
    const toast = useToast();
    const router = useRouter();
    const tenantHref = useTenantHref();
    const jiraWrites = useJiraWrites();
    const [busy, setBusy] = useState(false);
    const again = async () => {
        if (!imp.jira?.sourceId) return;
        setBusy(true);
        try {
            const created = await jiraWrites.createImport({ sourceId: imp.jira.sourceId, projectKey: imp.jira.catalogue.project.key, jql: imp.jira.jql, previousImportId: imp.id });
            router.push(tenantHref(`/settings/import/${created.id}`));
        } catch (err) {
            toast.error(importRefusal(err, tAgain('actFailed')));
        } finally {
            setBusy(false);
        }
    };
    return <Button variant="secondary" text={tAgain('importAgain')} disabled={disabled || busy} loading={busy} onClick={() => void again()} />;
}
