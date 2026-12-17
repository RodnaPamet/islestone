'use client';

/**
 * One import (sub-phase 5.5a; docs/imports.md; owner decisions 725 to 741):
 * the file as read, then the steps in order. Mapping: where the items go (a
 * new project, which may keep the file's key prefix, or an existing one), each
 * column's target, the file's status, type and priority values to the target
 * team's states, the types and Islestone's priorities, and defaults for the
 * fields an open item must hold. People: each person the file names to a
 * member (an exact address match is suggested, never chosen) or to nobody.
 * "Check the file", the dry run (decision 731): what the import will do, by
 * kind and outcome, and the rows it will refuse by code. "Import", "Stop",
 * "Resume", "Cancel", its progress read every five seconds, the outcome with
 * "Download refused rows", "Import again" and "Undo import" (a typed
 * confirmation of the project's key prefix, decision 733).
 *
 * Every button follows the import's `viewer`, asked on the server; a write
 * names the version it read.
 *
 * Written fresh for Islestone.
 */
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useRef, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Card } from '@inflect/ui/components/ui/card';
import { Heading } from '@inflect/ui/components/ui/typography';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { TypedConfirmModal } from '@/components/settings/TypedConfirmModal';
import { useTeam, useTeams, useProjects, useWorkItemTypes } from '@/components/settings/settings-data';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { DatePicker } from '@/components/ui/date-picker/date-picker';
import { parseYMD, toYMD } from '@/components/ui/date-picker/date-utils';
import { FormField } from '@/components/ui/form-field';
import { useToast } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { memberLabel, useMembers } from '@/components/work-items/data/use-work-config';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { IMPORT_ENTITY_KINDS, IMPORT_OUTCOMES, type ImportCounts } from '@/lib/import/counts';
import {
    CSV_COLUMN_TARGETS,
    CsvMappingSchema,
    REPEATABLE_CSV_TARGETS,
    WORK_ITEM_PRIORITIES,
    foldValue,
    type CsvColumnMapping,
    type CsvMapping,
    type ImportPriority,
} from '@/lib/import/csv-mapping';
import type { WorkImportDto } from '@/lib/import/types';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { importRefusal, useCsvUpload, useImportPeople, useImportWrites, useWorkImport, type ImportAct } from './use-imports';

const NONE = '__none__';

/** The column whose target is `target`, by index; -1 when none. */
function columnOf(columns: readonly CsvColumnMapping[], target: string): number {
    return columns.findIndex((c) => c.target === target);
}

function CountsTable({ counts, caption }: { counts: ImportCounts; caption: string }) {
    const tCounts = useTranslations('settings.import');
    const kinds = IMPORT_ENTITY_KINDS.filter((k) => counts[k] && Object.values(counts[k]!).some((n) => n));
    const outcomes = IMPORT_OUTCOMES.filter((o) => kinds.some((k) => counts[k]?.[o]));
    if (kinds.length === 0) return <p className="text-sm text-content-muted">{tCounts('nothingCounted')}</p>;
    return (
        <table className="data-table w-full text-sm" data-testid="import-counts">
            <caption className="sr-only">{caption}</caption>
            <thead>
                <tr>
                    <th scope="col" className="text-left">
                        {tCounts('kindColumn')}
                    </th>
                    {outcomes.map((o) => (
                        <th scope="col" key={o} className="text-right">
                            {tCounts(`outcome.${o}`)}
                        </th>
                    ))}
                </tr>
            </thead>
            <tbody>
                {kinds.map((k) => (
                    <tr key={k}>
                        <th scope="row" className="text-left font-normal">
                            {tCounts(`kind.${k}`)}
                        </th>
                        {outcomes.map((o) => (
                            <td key={o} className="text-right tabular-nums" data-testid={`count-${k}-${o}`}>
                                {counts[k]?.[o] ?? 0}
                            </td>
                        ))}
                    </tr>
                ))}
            </tbody>
        </table>
    );
}

function CodeList({ codes, label }: { codes: Record<string, number>; label: string }) {
    const tCodes = useTranslations('settings.import');
    const entries = Object.entries(codes).filter(([, n]) => n > 0);
    if (entries.length === 0) return null;
    return (
        <div>
            <p className="text-sm font-medium">{label}</p>
            <ul className="list-disc pl-6 text-sm">
                {entries.map(([code, n]) => (
                    <li key={code}>{tCodes('codeLine', { code: tCodes.has(`code.${code}`) ? tCodes(`code.${code}`) : code, count: n })}</li>
                ))}
            </ul>
        </div>
    );
}

function TargetPicker({ value, onChange, disabled }: { value: CsvMapping['target'] | null; onChange: (t: CsvMapping['target']) => void; disabled: boolean }) {
    const tTarget = useTranslations('settings.import');
    const teams = useTeams();
    const projects = useProjects();
    const kind = value?.kind ?? 'new';
    const teamOptions: ComboboxOption[] = (teams.data ?? []).map((x) => ({ value: x.id, label: x.name }));
    const projectOptions: ComboboxOption[] = (projects.data ?? []).filter((p) => !p.archivedAt).map((p) => ({ value: p.id, label: `${p.keyPrefix} · ${p.name}` }));
    const asNew = value?.kind === 'new' ? value : { kind: 'new' as const, teamId: '', name: '', keyPrefix: '' };
    return (
        <fieldset className="space-y-tight" disabled={disabled}>
            <legend className="text-sm font-medium">{tTarget('target')}</legend>
            <ToggleGroup
                ariaLabel={tTarget('target')}
                options={[
                    { value: 'new', label: tTarget('targetNew'), id: 'import-target-new' },
                    { value: 'existing', label: tTarget('targetExisting'), id: 'import-target-existing' },
                ]}
                selected={kind}
                selectAction={(v) => onChange(v === 'new' ? asNew : { kind: 'existing', projectId: projectOptions[0]?.value ?? '' })}
            />
            {kind === 'new' ? (
                <div className="grid grid-cols-1 gap-default md:grid-cols-3">
                    <FormField label={tTarget('team')} required>
                        <Combobox
                            id="import-target-team"
                            selected={teamOptions.find((o) => o.value === asNew.teamId) ?? null}
                            setSelected={(o) => o && onChange({ ...asNew, teamId: o.value })}
                            options={teamOptions}
                            caret
                        />
                    </FormField>
                    <FormField label={tTarget('projectName')} required>
                        <Input id="import-target-name" value={asNew.name} maxLength={100} onChange={(e) => onChange({ ...asNew, name: e.target.value })} />
                    </FormField>
                    <FormField label={tTarget('keyPrefix')} description={tTarget('keyPrefixHint')} required>
                        <Input id="import-target-prefix" value={asNew.keyPrefix} maxLength={10} onChange={(e) => onChange({ ...asNew, keyPrefix: e.target.value.toUpperCase() })} />
                    </FormField>
                </div>
            ) : (
                <FormField label={tTarget('project')} description={tTarget('existingHint')} required>
                    <Combobox
                        id="import-target-project"
                        selected={projectOptions.find((o) => o.value === (value?.kind === 'existing' ? value.projectId : '')) ?? null}
                        setSelected={(o) => o && onChange({ kind: 'existing', projectId: o.value })}
                        options={projectOptions}
                        caret
                    />
                </FormField>
            )}
        </fieldset>
    );
}

/** The mapping's editor: target, columns, values and defaults. */
function MappingEditor({ imp, onSaved }: { imp: WorkImportDto; onSaved: () => void }) {
    const tMap = useTranslations('settings.import');
    const toast = useToast();
    const writes = useImportWrites(imp.id);
    const projects = useProjects();
    const types = useWorkItemTypes();
    const headers = imp.file?.headers ?? [];
    const editable = imp.viewer.setMapping;

    const initial: CsvMapping = imp.mapping ?? {
        version: 1,
        target: { kind: 'new', teamId: '', name: '', keyPrefix: '' },
        columns: imp.suggested.length === headers.length ? imp.suggested : headers.map(() => ({ target: 'ignore' as const })),
        statuses: {},
        types: {},
        defaultTypeId: '',
        priorities: {},
        defaults: {},
    };
    const [draft, setDraft] = useState<CsvMapping>(initial);
    const [busy, setBusy] = useState(false);

    const teamId = draft.target.kind === 'new' ? draft.target.teamId : (projects.data?.find((p) => p.id === (draft.target.kind === 'existing' ? draft.target.projectId : ''))?.teamId ?? '');
    const team = useTeam(teamId || '__none');
    const existingProjectId = draft.target.kind === 'existing' ? draft.target.projectId : null;
    const customFields = useTenantSWR<Array<{ id: string; name: string; archivedAt?: string | null }>>(existingProjectId ? `/projects/${encodeURIComponent(existingProjectId)}/custom-fields` : null);

    const liveTypes = (types.data ?? []).filter((x) => !x.archivedAt);
    const typeOptions: ComboboxOption[] = liveTypes.map((x) => ({ value: x.id, label: x.name }));
    const stateOptions: ComboboxOption[] = (teamId ? (team.data?.workflowStates ?? []) : []).filter((s) => !s.archivedAt).map((s) => ({ value: s.id, label: s.name }));
    const targetOptions: ComboboxOption[] = [
        ...CSV_COLUMN_TARGETS.map((target) => ({ value: target, label: tMap(`column.${target}`) })),
        ...(customFields.data ?? []).filter((f) => !f.archivedAt).map((f) => ({ value: `customField:${f.id}`, label: tMap('customFieldTarget', { name: f.name }) })),
    ];
    const priorityOptions: ComboboxOption[] = WORK_ITEM_PRIORITIES.map((p) => ({ value: p, label: tMap(`priority.${p}`) }));

    const valuesOf = (target: string): string[] => {
        const index = columnOf(draft.columns, target);
        return index < 0 ? [] : (imp.columnValues[headers[index]!] ?? []);
    };

    const save = async () => {
        const parsed = CsvMappingSchema.safeParse(draft);
        if (!parsed.success) {
            toast.error(parsed.error.issues[0]?.message ?? tMap('mappingInvalid'));
            return;
        }
        setBusy(true);
        try {
            await writes.setMapping(parsed.data, imp.version);
            toast.success(tMap('mappingSaved'));
            onSaved();
        } catch (err) {
            toast.error(importRefusal(err, tMap('mappingFailed')));
        } finally {
            setBusy(false);
        }
    };

    const valueMap = (target: 'status' | 'type' | 'priority') => {
        const values = valuesOf(target);
        if (values.length === 0) return null;
        const key = target === 'status' ? 'statuses' : target === 'type' ? 'types' : 'priorities';
        const options = target === 'status' ? stateOptions : target === 'type' ? typeOptions : priorityOptions;
        const map = draft[key] as Record<string, string>;
        return (
            <fieldset className="space-y-tight" disabled={!editable}>
                <legend className="text-sm font-medium">{tMap(`valuesOf.${target}`)}</legend>
                {values.map((value, i) => {
                    const folded = foldValue(value);
                    return (
                        <div key={folded} className="grid grid-cols-1 items-center gap-tight md:grid-cols-2">
                            <span className="text-sm">{value}</span>
                            <Combobox
                                id={`import-${target}-${i}`}
                                selected={options.find((o) => o.value === map[folded]) ?? null}
                                setSelected={(o) => {
                                    const next = { ...map };
                                    if (o) next[folded] = o.value;
                                    else delete next[folded];
                                    setDraft((d) => ({ ...d, [key]: next }));
                                }}
                                options={options}
                                placeholder={tMap(`unmapped.${target}`)}
                                caret
                            />
                        </div>
                    );
                })}
            </fieldset>
        );
    };

    return (
        <Card as="section" aria-labelledby="import-mapping-heading" className="space-y-default">
            <Heading level={2} id="import-mapping-heading">
                {tMap('mappingHeading')}
            </Heading>
            <TargetPicker value={draft.target} disabled={!editable} onChange={(target) => setDraft((d) => ({ ...d, target, columns: target.kind === 'new' ? d.columns.map((c) => (c.target === 'customField' ? { target: 'ignore' as const } : c)) : d.columns }))} />
            <fieldset className="space-y-tight" disabled={!editable}>
                <legend className="text-sm font-medium">{tMap('columns')}</legend>
                {headers.map((header, i) => {
                    const col = draft.columns[i] ?? { target: 'ignore' as const };
                    const value = col.target === 'customField' ? `customField:${col.customFieldId}` : col.target;
                    const sample = imp.sample.find((row) => (row[i] ?? '').trim() !== '')?.[i] ?? '';
                    return (
                        <div key={`${header}-${i}`} className="grid grid-cols-1 items-center gap-tight md:grid-cols-3" data-testid="import-column">
                            <span className="text-sm font-medium">{header || tMap('untitledColumn', { n: i + 1 })}</span>
                            <span className="truncate text-sm text-content-muted">{sample}</span>
                            <Combobox
                                id={`import-column-${i}`}
                                selected={targetOptions.find((o) => o.value === value) ?? null}
                                setSelected={(o) => {
                                    if (!o) return;
                                    const next: CsvColumnMapping = o.value.startsWith('customField:') ? { target: 'customField', customFieldId: o.value.slice('customField:'.length) } : { target: o.value as CsvColumnMapping['target'] } as CsvColumnMapping;
                                    setDraft((d) => {
                                        const columns = d.columns.slice();
                                        // A target that is not repeatable leaves the column that held it.
                                        if (next.target !== 'customField' && !REPEATABLE_CSV_TARGETS.has(next.target)) {
                                            columns.forEach((c, j) => {
                                                if (j !== i && c.target === next.target) columns[j] = { target: 'ignore' };
                                            });
                                        }
                                        columns[i] = next;
                                        return { ...d, columns };
                                    });
                                }}
                                options={targetOptions}
                                caret
                                buttonProps={{ 'aria-label': tMap('columnTargetOf', { column: header || String(i + 1) }) }}
                            />
                        </div>
                    );
                })}
            </fieldset>
            <FormField label={tMap('defaultType')} description={tMap('defaultTypeHint')} required>
                <Combobox
                    id="import-default-type"
                    selected={typeOptions.find((o) => o.value === draft.defaultTypeId) ?? null}
                    setSelected={(o) => o && setDraft((d) => ({ ...d, defaultTypeId: o.value }))}
                    options={typeOptions}
                    caret
                />
            </FormField>
            {valueMap('status')}
            {valueMap('type')}
            {valueMap('priority')}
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

function PeopleEditor({ imp }: { imp: WorkImportDto }) {
    const tPeople = useTranslations('settings.import');
    const toast = useToast();
    const writes = useImportWrites(imp.id);
    const people = useImportPeople(imp.id, true);
    const { members } = useMembers(imp.viewer.setPeople);
    const [choices, setChoices] = useState<Record<string, string>>({});
    const [busy, setBusy] = useState(false);
    const list = people.data?.people ?? [];
    if (people.data && list.length === 0) return null;
    const options: ComboboxOption[] = [{ value: NONE, label: tPeople('nobody') }, ...members.map((m) => ({ value: m.id, label: memberLabel(m) ?? m.id }))];
    const chosen = (sourceUserId: string, fallback: string | null) => choices[sourceUserId] ?? fallback ?? NONE;

    const save = async () => {
        setBusy(true);
        try {
            await writes.setPeople(
                list.map((p) => {
                    const v = chosen(p.sourceUserId, p.decided ? p.matchedUserId : p.suggestedUserId);
                    return { sourceUserId: p.sourceUserId, userId: v === NONE ? null : v };
                }),
                imp.version,
            );
            setChoices({});
            toast.success(tPeople('peopleSaved'));
        } catch (err) {
            toast.error(importRefusal(err, tPeople('peopleFailed')));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Card as="section" aria-labelledby="import-people-heading" className="space-y-default">
            <Heading level={2} id="import-people-heading">
                {tPeople('peopleHeading')}
            </Heading>
            <p className="text-sm text-content-muted">{tPeople('peopleHint')}</p>
            <fieldset className="space-y-tight" disabled={!imp.viewer.setPeople}>
                <legend className="sr-only">{tPeople('peopleHeading')}</legend>
                {list.map((p, i) => (
                    <div key={p.sourceUserId} className="grid grid-cols-1 items-center gap-tight md:grid-cols-3" data-testid="import-person">
                        <span className="text-sm">{p.name}</span>
                        <span className="text-xs text-content-muted">{p.decided ? tPeople(`basis.${p.basis}`) : p.suggestedUserId ? tPeople('suggested') : tPeople('undecided')}</span>
                        <Combobox
                            id={`import-person-${i}`}
                            selected={options.find((o) => o.value === chosen(p.sourceUserId, p.decided ? p.matchedUserId : p.suggestedUserId)) ?? null}
                            setSelected={(o) => o && setChoices((c) => ({ ...c, [p.sourceUserId]: o.value }))}
                            options={options}
                            caret
                            buttonProps={{ 'aria-label': tPeople('personFor', { name: p.name }) }}
                        />
                    </div>
                ))}
            </fieldset>
            {imp.viewer.setPeople && <Button variant="primary" text={tPeople('savePeople')} disabled={busy} loading={busy} onClick={() => void save()} />}
        </Card>
    );
}

export function ImportView({ importId }: { importId: string }) {
    const t = useTranslations('settings.import');
    const toast = useToast();
    const router = useRouter();
    const tenantHref = useTenantHref();
    const read = useWorkImport(importId);
    const writes = useImportWrites(importId);
    const upload = useCsvUpload();
    const input = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [undoOpen, setUndoOpen] = useState(false);
    const imp = read.data;
    const status = imp?.status;

    const run = async (which: ImportAct) => {
        if (!imp) return;
        setBusy(which);
        try {
            await writes.act(which, imp.version);
        } catch (err) {
            toast.error(importRefusal(err, t('actFailed')));
        } finally {
            setBusy(null);
        }
    };

    const again = async (file: File | undefined) => {
        if (!file || !imp) return;
        setBusy('again');
        try {
            const created = await upload(file, imp.id);
            router.push(tenantHref(`/settings/import/${created.id}`));
        } catch (err) {
            toast.error(importRefusal(err, t('uploadFailed')));
        } finally {
            setBusy(null);
        }
    };

    const progress = imp?.progress ? Math.min(100, Math.round((imp.progress.done / Math.max(1, imp.progress.total)) * 100)) : null;
    const title = imp?.file?.fileName ?? t('title');

    return (
        <DashboardLayout header={{ title, description: status ? t(`status.${status}`) : undefined, back: { smart: true } }} data-testid="import-page">
            {read.error && <p role="alert">{importRefusal(read.error, t('loadFailed'))}</p>}
            {imp && (
                <>
                    <Card as="section" aria-labelledby="import-file-heading" className="space-y-tight">
                        <Heading level={2} id="import-file-heading">
                            {t('fileHeading')}
                        </Heading>
                        {imp.file && (
                            <p className="text-sm" data-testid="import-file-line">
                                {t('fileLine', { rows: imp.file.rowCount, columns: imp.file.headers.length, encoding: imp.file.encoding, delimiter: imp.file.delimiter === '\t' ? t('tab') : imp.file.delimiter })}
                            </p>
                        )}
                        {imp.file && !imp.file.encodingCertain && <p className="text-sm text-content-muted">{t('encodingGuessed')}</p>}
                        {imp.previousImportId && (
                            <p className="text-sm">
                                <Link className="underline" href={tenantHref(`/settings/import/${imp.previousImportId}`)}>
                                    {t('previousImport')}
                                </Link>
                            </p>
                        )}
                        {imp.failureCode && (
                            <p role="alert" className="text-sm">
                                {t('failed', { code: t.has(`code.${imp.failureCode}`) ? t(`code.${imp.failureCode}`) : imp.failureCode })}
                            </p>
                        )}
                        {imp.project && <p className="text-sm">{t('projectLine', { prefix: imp.project.keyPrefix, name: imp.project.name })}</p>}
                    </Card>

                    {(imp.viewer.setMapping || imp.mapping) && <MappingEditor key={imp.version} imp={imp} onSaved={() => undefined} />}
                    {imp.dryRun && (imp.viewer.setPeople || status !== 'MAPPING') && <PeopleEditor imp={imp} />}

                    <Card as="section" aria-labelledby="import-check-heading" className="space-y-default">
                        <Heading level={2} id="import-check-heading">
                            {t('checkHeading')}
                        </Heading>
                        {status === 'CHECKING' && <p className="text-sm" role="status">{t('checking')}</p>}
                        {imp.dryRun ? (
                            <div className="space-y-default" data-testid="import-dry-run">
                                <p className="text-sm">{t('dryRunLine', { rows: imp.dryRun.rows, kept: imp.dryRun.keys.kept, renumbered: imp.dryRun.keys.renumbered })}</p>
                                <CountsTable counts={imp.dryRun.counts} caption={t('willDo')} />
                                <CodeList codes={imp.dryRun.refused} label={t('willRefuse')} />
                                <CodeList codes={imp.dryRun.notes} label={t('notes')} />
                                {imp.dryRun.blocking > 0 && (
                                    <p role="alert" className="text-sm">
                                        {t('blocking', { count: imp.dryRun.blocking })}
                                    </p>
                                )}
                            </div>
                        ) : (
                            status !== 'CHECKING' && <p className="text-sm text-content-muted">{t('notChecked')}</p>
                        )}
                        <div className="flex flex-wrap gap-tight">
                            {imp.viewer.dryRun && <Button variant={imp.dryRun ? 'secondary' : 'primary'} text={t('checkFile')} disabled={busy !== null} loading={busy === 'dry-run'} onClick={() => void run('dry-run')} />}
                            {imp.viewer.import && <Button variant="primary" text={t('import')} disabled={busy !== null} loading={busy === 'import'} onClick={() => void run('import')} />}
                            {imp.viewer.stop && <Button variant="secondary" text={t('stop')} disabled={busy !== null} loading={busy === 'stop'} onClick={() => void run('stop')} />}
                            {imp.viewer.resume && <Button variant="primary" text={t('resume')} disabled={busy !== null} loading={busy === 'resume'} onClick={() => void run('resume')} />}
                            {imp.viewer.cancel && <Button variant="secondary" text={t('cancel')} disabled={busy !== null} loading={busy === 'cancel'} onClick={() => void run('cancel')} />}
                        </div>
                    </Card>

                    {(status === 'IMPORTING' || status === 'UNDOING' || status === 'STOPPED') && progress !== null && (
                        <Card as="section" aria-labelledby="import-progress-heading" className="space-y-tight">
                            <Heading level={2} id="import-progress-heading">
                                {t('progressHeading')}
                            </Heading>
                            <p className="text-sm" role="status" data-testid="import-progress">
                                {t('progressLine', { done: imp.progress!.done, total: imp.progress!.total, percent: progress })}
                            </p>
                        </Card>
                    )}

                    {imp.outcome && (
                        <Card as="section" aria-labelledby="import-outcome-heading" className="space-y-default" data-testid="import-outcome">
                            <Heading level={2} id="import-outcome-heading">
                                {t('outcomeHeading')}
                            </Heading>
                            {imp.completedAt && <p className="text-sm">{t('completedAt', { at: formatDateTime(imp.completedAt) })}</p>}
                            <CountsTable counts={imp.outcome.counts} caption={t('didDo')} />
                            <CodeList codes={imp.outcome.refused} label={t('refused')} />
                            {imp.outcome.peopleGone > 0 && <p className="text-sm">{t('peopleGone', { count: imp.outcome.peopleGone })}</p>}
                            <div className="flex flex-wrap gap-tight">
                                {Object.values(imp.outcome.refused).some((n) => n > 0) && (
                                    <Button variant="secondary" text={t('downloadRefused')} onClick={() => void writes.refusedRows().catch((err: unknown) => toast.error(importRefusal(err, t('downloadFailed'))))} />
                                )}
                                {imp.viewer.importAgain && (
                                    <>
                                        <input
                                            ref={input}
                                            id="import-again-file"
                                            type="file"
                                            accept=".csv,text/csv"
                                            className="sr-only"
                                            aria-label={t('importAgainFile')}
                                            onChange={(e) => {
                                                void again(e.target.files?.[0]);
                                                e.target.value = '';
                                            }}
                                        />
                                        <Button variant="secondary" text={t('importAgain')} disabled={busy !== null} loading={busy === 'again'} onClick={() => input.current?.click()} />
                                    </>
                                )}
                                {imp.viewer.undo && imp.undoConfirmation && <Button variant="destructive" text={t('undo')} disabled={busy !== null} onClick={() => setUndoOpen(true)} />}
                            </div>
                            {imp.undoUntil && imp.viewer.undo && <p className="text-xs text-content-muted">{t('undoUntil', { on: imp.undoUntil })}</p>}
                        </Card>
                    )}

                    {imp.undoConfirmation && (
                        <TypedConfirmModal
                            open={undoOpen}
                            onOpenChange={setUndoOpen}
                            title={t('undoTitle')}
                            body={t('undoBody', { prefix: imp.undoConfirmation })}
                            word={imp.undoConfirmation}
                            fieldLabel={t('undoField', { prefix: imp.undoConfirmation })}
                            confirmLabel={t('undoConfirm')}
                            onConfirm={async () => {
                                try {
                                    await writes.undo(imp.undoConfirmation!, imp.version);
                                    return null;
                                } catch (err) {
                                    return importRefusal(err, t('actFailed'));
                                }
                            }}
                        />
                    )}
                </>
            )}
        </DashboardLayout>
    );
}
