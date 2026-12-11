'use client';

/**
 * Settings → Equipment library (sub-phase 4.6b; owner decision 413;
 * `docs/electrical.md`, "The equipment library"): the workspace's equipment,
 * each a kind, a manufacturer, a model and the kind's datasheet values, typed
 * once and copied onto a symbol when a person picks it in an electrical
 * design canvas's inspector. Add, change and delete (the undo toast) an
 * entry, and import one kind's entries from a CSV the person typed (there is
 * no shared catalogue: decision 413).
 *
 * The page reads `GET /electrical-equipment` (no values) and an entry with
 * its values when it is opened; a change names the version read
 * (`If-Match`). The writes are offered only when `manage` is true, asked on
 * the server (`equipmentLibraryAffordances`). A change here changes no
 * drawing: a symbol takes the new values when a person chooses "Update from
 * library" on it.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useMemo, useState, type ChangeEvent } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Plus } from '@inflect/ui/components/ui/icons/nucleo';
import { useEquipmentList, useEquipmentWrites, EQUIPMENT_PATH } from '@/components/canvas/electrical/use-equipment-library';
import { EntityListPage } from '@/components/layout/EntityListPage';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { useToast } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import { createColumns } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { ApiClientError } from '@/lib/data/api-client';
import {
    EQUIPMENT_CSV_MAX_CHARS,
    EQUIPMENT_IMPORT_MAX_ROWS,
    equipmentCsvHeader,
    EQUIPMENT_REMARK_COLUMN,
    EQUIPMENT_REMARK_MAX,
    equipmentFields,
    optionKey,
    parseEquipmentCsv,
    parseFieldValue,
    type CsvProblem,
    type EquipmentSummary,
    type EquipmentValues,
    type ValueProblem,
} from '@/lib/electrical/equipment';
import { ELECTRICAL_FIELDS, ELECTRICAL_TEXT_MAX, EQUIPMENT_KIND_IDS, type ElectricalFieldName, type ElectricalFieldSpec, type EquipmentKind } from '@/lib/electrical/spec';

import { refusalText } from './settings-data';
import { SettingsFormModal } from './SettingsFormModal';
import { useUndoDelete } from './use-undo-delete';

type Editing = { mode: 'create' } | { mode: 'edit'; entry: EquipmentSummary } | null;

/** The form's typed text per field, as the person left it. */
type Drafts = Partial<Record<ElectricalFieldName, string>>;

const withoutEntry = (id: string) => (list: { entries: EquipmentSummary[]; limit: number } | undefined) => (list ? { ...list, entries: list.entries.filter((e) => e.id !== id) } : list);

export function ElectricalEquipmentSettings({ title, manage }: { title: string; manage: boolean }) {
    const t = useTranslations('settings.electricalEquipment');
    const tCommon = useTranslations('settings.common');
    const tKinds = useTranslations('electrical.symbols');
    const toast = useToast();
    const list = useEquipmentList([]);
    const writes = useEquipmentWrites();
    const undoDelete = useUndoDelete();
    const [editing, setEditing] = useState<Editing>(null);
    const [importing, setImporting] = useState(false);
    const [kind, setKind] = useState<EquipmentKind>('pv-module');
    const [manufacturer, setManufacturer] = useState('');
    const [model, setModel] = useState('');
    const [remark, setRemark] = useState('');
    const [drafts, setDrafts] = useState<Drafts>({});
    const [problems, setProblems] = useState<Partial<Record<ElectricalFieldName, ValueProblem>>>({});
    const [version, setVersion] = useState(0);
    const [loadingEntry, setLoadingEntry] = useState(false);

    const kindOptions = useMemo<ComboboxOption[]>(() => EQUIPMENT_KIND_IDS.map((k) => ({ value: k, label: tKinds(k) })), [tKinds]);

    const openCreate = () => {
        setKind('pv-module');
        setManufacturer('');
        setModel('');
        setRemark('');
        setDrafts({});
        setProblems({});
        setEditing({ mode: 'create' });
    };
    const { fetchEntry } = writes;
    const openEdit = useCallback(async (entry: EquipmentSummary) => {
        setLoadingEntry(true);
        try {
            const full = await fetchEntry(entry.id);
            setKind(full.kind);
            setManufacturer(full.manufacturer);
            setModel(full.model);
            setRemark(full.remark ?? '');
            setDrafts(Object.fromEntries(Object.entries(full.values).map(([name, v]) => [name, String(v)])) as Drafts);
            setProblems({});
            setVersion(full.version);
            setEditing({ mode: 'edit', entry });
        } catch (err) {
            toast.error(refusalText(err, t('loadFailed')));
        } finally {
            setLoadingEntry(false);
        }
    }, [fetchEntry, toast, t]);

    const columns = useMemo(
        () =>
            createColumns<EquipmentSummary>([
                { id: 'kind', header: t('col.kind'), cell: ({ row }) => tKinds(row.original.kind) },
                { id: 'manufacturer', header: t('col.manufacturer'), cell: ({ row }) => <span className="text-content-emphasis">{row.original.manufacturer}</span> },
                { id: 'model', header: t('col.model'), cell: ({ row }) => row.original.model },
                ...(manage
                    ? [
                          {
                              id: 'actions',
                              header: tCommon('actions'),
                              cell: ({ row }: { row: { original: EquipmentSummary } }) => {
                                  const entry = row.original;
                                  const name = `${entry.manufacturer} ${entry.model}`;
                                  return (
                                      <div className="flex flex-wrap gap-tight">
                                          <Button variant="ghost" size="sm" text={t('edit')} aria-label={t('editNamed', { name })} disabled={loadingEntry} onClick={() => void openEdit(entry)} />
                                          <Button
                                              variant="ghost"
                                              size="sm"
                                              text={tCommon('delete')}
                                              aria-label={tCommon('deleteNamed', { name })}
                                              onClick={() =>
                                                  undoDelete({
                                                      path: EQUIPMENT_PATH,
                                                      without: withoutEntry(entry.id),
                                                      deletePath: `${EQUIPMENT_PATH}/${encodeURIComponent(entry.id)}`,
                                                      message: t('deleted', { name }),
                                                  })
                                              }
                                          />
                                      </div>
                                  );
                              },
                          },
                      ]
                    : []),
            ]),
        [t, tCommon, tKinds, manage, undoDelete, loadingEntry, openEdit],
    );

    const submit = async (): Promise<string | null> => {
        if (!editing) return null;
        if (!manufacturer.trim() || !model.trim()) return t('namesRequired');
        const values: EquipmentValues = {};
        const found: Partial<Record<ElectricalFieldName, ValueProblem>> = {};
        for (const name of equipmentFields(kind)) {
            const parsed = parseFieldValue(drafts[name] ?? '', ELECTRICAL_FIELDS[name] as ElectricalFieldSpec);
            if (!parsed.ok) found[name] = parsed.problem;
            else if (parsed.value !== undefined) values[name] = parsed.value;
        }
        setProblems(found);
        if (Object.keys(found).length > 0) return t('valuesInvalid');
        try {
            if (editing.mode === 'create') {
                await writes.create({ kind, manufacturer: manufacturer.trim(), model: model.trim(), values, remark: remark.trim() || null });
                toast.success(t('created', { name: `${manufacturer.trim()} ${model.trim()}` }));
            } else {
                await writes.update(editing.entry.id, version, { manufacturer: manufacturer.trim(), model: model.trim(), values, remark: remark.trim() || null });
                toast.success(t('saved'));
            }
            return null;
        } catch (err) {
            if (err instanceof ApiClientError && err.refusalReason === 'VERSION_CONFLICT') {
                await writes.revalidate();
                return t('conflict');
            }
            if (err instanceof ApiClientError && err.refusalReason === 'EQUIPMENT_EXISTS') return t('exists');
            if (err instanceof ApiClientError && err.refusalReason === 'EQUIPMENT_EXISTS_IGNORING_CASE') {
                const existing = (err.details as { existing?: { manufacturer?: string; model?: string } } | undefined)?.existing;
                return t('existsIgnoringCase', { name: existing ? `${existing.manufacturer ?? ''} ${existing.model ?? ''}`.trim() : '' });
            }
            return refusalText(err, tCommon('failed'));
        }
    };

    const entries = list.data?.entries ?? [];
    return (
        <EntityListPage<EquipmentSummary>
            header={{
                title,
                description: t('description'),
                back: { smart: true },
                count: list.data ? entries.length : undefined,
                actions: manage ? (
                    <div className="flex flex-wrap gap-tight">
                        <Button id="import-equipment-btn" variant="secondary" text={t('import')} onClick={() => setImporting(true)} />
                        <Button id="new-equipment-btn" variant="primary" icon={<Plus />} text={t('create')} onClick={openCreate} />
                    </div>
                ) : undefined,
            }}
            table={{
                data: entries,
                columns,
                loading: list.isLoading,
                error: list.error ? t('loadFailed') : undefined,
                getRowId: (r) => r.id,
                selectionEnabled: false,
                emptyState: manage ? t('empty') : t('emptyReadOnly'),
                resourceName: (plural: boolean) => (plural ? t('resourcePlural') : t('resource')),
                'data-testid': 'settings-equipment-table',
            }}
        >
            {!manage && <p className="text-sm text-content-muted">{t('readOnly')}</p>}
            <SettingsFormModal
                open={editing !== null}
                onOpenChange={(v) => !v && setEditing(null)}
                title={editing?.mode === 'edit' ? t('editTitle') : t('createTitle')}
                description={t('formDescription')}
                submitLabel={editing?.mode === 'edit' ? tCommon('save') : t('createSubmit')}
                onSubmit={submit}
            >
                {editing?.mode === 'create' ? (
                    <FormField label={t('kind')} required>
                        <Combobox
                            id="equipment-kind-input"
                            selected={kindOptions.find((o) => o.value === kind) ?? null}
                            setSelected={(o) => {
                                if (!o) return;
                                setKind(o.value as EquipmentKind);
                                setDrafts({});
                                setProblems({});
                            }}
                            options={kindOptions}
                            caret
                        />
                    </FormField>
                ) : (
                    <p className="text-sm text-content-muted">{t('kindFixed', { kind: tKinds(kind) })}</p>
                )}
                <FormField label={t('col.manufacturer')} required>
                    <Input id="equipment-manufacturer-input" value={manufacturer} onChange={(e) => setManufacturer(e.target.value)} maxLength={ELECTRICAL_TEXT_MAX} />
                </FormField>
                <FormField label={t('col.model')} required>
                    <Input id="equipment-model-input" value={model} onChange={(e) => setModel(e.target.value)} maxLength={ELECTRICAL_TEXT_MAX} />
                </FormField>
                {equipmentFields(kind).map((name) => (
                    <ValueField
                        key={`${kind}-${name}`}
                        name={name}
                        value={drafts[name] ?? ''}
                        problem={problems[name]}
                        onChange={(value) => setDrafts((d) => ({ ...d, [name]: value }))}
                    />
                ))}
                <FormField label={t('remark')} hint={t('remarkHint')}>
                    <Textarea id="equipment-remark-input" rows={3} value={remark} onChange={(e) => setRemark(e.target.value)} maxLength={EQUIPMENT_REMARK_MAX} />
                </FormField>
            </SettingsFormModal>
            {importing && <ImportDialog onClose={() => setImporting(false)} />}
        </EntityListPage>
    );
}

/** One value of an entry: a number with its unit, an option, or text, as the spec declares it. */
function ValueField({ name, value, problem, onChange }: { name: ElectricalFieldName; value: string; problem?: ValueProblem; onChange: (value: string) => void }) {
    const tValueFields = useTranslations('electrical.fields');
    const tUnits = useTranslations('electrical.units');
    const tOptions = useTranslations('electrical.options');
    const tProblem = useTranslations('settings.electricalEquipment.problem');
    const tForm = useTranslations('settings.electricalEquipment');
    const spec = ELECTRICAL_FIELDS[name] as ElectricalFieldSpec;
    const id = `equipment-value-${name}`;
    const options = useMemo<ComboboxOption[]>(() => {
        if (spec.kind !== 'enum') return [];
        return spec.options.map((option) => {
            const key = `${name}.${optionKey(option)}`;
            return { value: option, label: tOptions.has(key) ? tOptions(key) : option };
        });
    }, [name, spec, tOptions]);
    if (spec.kind === 'enum') {
        return (
            <FormField label={tValueFields(name)}>
                <Combobox id={id} selected={options.find((o) => o.value === value) ?? null} setSelected={(o) => onChange(o?.value ?? '')} options={options} placeholder={tForm('notSet')} hideSearch={options.length <= 8} caret />
            </FormField>
        );
    }
    const unit = spec.kind === 'number' && spec.unit !== 'count' && spec.unit !== 'ratio' ? tUnits(spec.unit) : '';
    const error = problem
        ? problem === 'range' && spec.kind === 'number'
            ? tProblem('rangeOf', { min: spec.min, max: spec.max, unit })
            : tProblem(problem)
        : undefined;
    return (
        <FormField label={unit ? `${tValueFields(name)} (${unit})` : tValueFields(name)} error={error}>
            <Input
                id={id}
                inputMode={spec.kind === 'number' ? 'decimal' : undefined}
                value={value}
                maxLength={spec.kind === 'text' ? spec.max : 32}
                onChange={(e) => onChange(e.target.value)}
            />
        </FormField>
    );
}

/** One problem of a file as a sentence: the line, the column, why. */
function useProblemText() {
    const tWhy = useTranslations('settings.electricalEquipment.problem');
    const tProblemLine = useTranslations('settings.electricalEquipment.importDialog');
    return (p: CsvProblem) => {
        const why = tWhy(p.problem, { max: EQUIPMENT_IMPORT_MAX_ROWS, chars: p.column === EQUIPMENT_REMARK_COLUMN ? EQUIPMENT_REMARK_MAX : ELECTRICAL_TEXT_MAX });
        return p.column ? tProblemLine('problemAtColumn', { line: p.line, column: p.column, why }) : tProblemLine('problemAtLine', { line: p.line, why });
    };
}

/** "Import CSV": one kind, the file or its text, a preview read by the same parser the server uses, then all or nothing. */
function ImportDialog({ onClose }: { onClose: () => void }) {
    const tImport = useTranslations('settings.electricalEquipment.importDialog');
    const tImportKinds = useTranslations('electrical.symbols');
    const tImportFields = useTranslations('electrical.fields');
    const toast = useToast();
    const writes = useEquipmentWrites();
    const problemText = useProblemText();
    const [kind, setKind] = useState<EquipmentKind>('pv-module');
    const [csv, setCsv] = useState('');
    const [serverProblems, setServerProblems] = useState<CsvProblem[] | null>(null);
    const kindOptions = useMemo<ComboboxOption[]>(() => EQUIPMENT_KIND_IDS.map((k) => ({ value: k, label: tImportKinds(k) })), [tImportKinds]);
    const preview = useMemo(() => (csv.trim() === '' ? null : parseEquipmentCsv(kind, csv)), [kind, csv]);
    const header = equipmentCsvHeader(kind);
    const tooLong = csv.length > EQUIPMENT_CSV_MAX_CHARS;

    const readFile = async (e: ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        setServerProblems(null);
        setCsv(await file.text());
    };

    const submit = async (): Promise<string | null> => {
        if (!preview || preview.problems.length > 0 || tooLong) return tImport('fixFirst');
        try {
            const result = await writes.importCsv(kind, csv);
            toast.success(tImport('done', { created: result.created, updated: result.updated }));
            return null;
        } catch (err) {
            if (err instanceof ApiClientError && err.refusalReason === 'EQUIPMENT_CSV_INVALID') {
                const details = err.details as { problems?: CsvProblem[] } | undefined;
                setServerProblems(details?.problems ?? []);
                return tImport('fixFirst');
            }
            return refusalText(err, tImport('failed'));
        }
    };

    const shown = serverProblems ?? preview?.problems ?? [];
    return (
        <SettingsFormModal open onOpenChange={(v) => !v && onClose()} title={tImport('title')} description={tImport('description')} submitLabel={tImport('submit')} onSubmit={submit}>
            <FormField label={tImport('kind')} required>
                <Combobox
                    id="equipment-import-kind"
                    selected={kindOptions.find((o) => o.value === kind) ?? null}
                    setSelected={(o) => {
                        if (o) setKind(o.value as EquipmentKind);
                        setServerProblems(null);
                    }}
                    options={kindOptions}
                    caret
                />
            </FormField>
            <div className="space-y-tight">
                <p className="text-sm text-content-default">{tImport('header')}</p>
                <code className="block overflow-x-auto rounded-md bg-bg-muted p-2 text-xs" data-testid="equipment-import-header">
                    {header.join(',')}
                </code>
                <details className="text-xs text-content-muted">
                    <summary>{tImport('columns')}</summary>
                    <ul className="mt-1 space-y-1">
                        {header.map((name) => (
                            <li key={name}>
                                <code>{name}</code>: {name === 'manufacturer' || name === 'model' || name === EQUIPMENT_REMARK_COLUMN ? tImport(name) : tImportFields(name)}
                            </li>
                        ))}
                    </ul>
                </details>
                <p className="text-xs text-content-muted">{tImport('format', { max: EQUIPMENT_IMPORT_MAX_ROWS })}</p>
            </div>
            <FormField label={tImport('file')}>
                <input id="equipment-import-file" type="file" accept=".csv,text/csv,text/plain" onChange={(e) => void readFile(e)} className="text-sm" />
            </FormField>
            <FormField label={tImport('text')}>
                <Textarea
                    id="equipment-import-text"
                    rows={6}
                    value={csv}
                    onChange={(e) => {
                        setCsv(e.target.value);
                        setServerProblems(null);
                    }}
                />
            </FormField>
            {tooLong && <p className="text-sm text-content-error">{tImport('tooLong')}</p>}
            {preview && shown.length === 0 && !tooLong && (
                <p role="status" className="text-sm text-content-default" data-testid="equipment-import-ready">
                    {tImport('ready', { count: preview.rows.length })}
                </p>
            )}
            {shown.length > 0 && (
                <div className="space-y-tight" data-testid="equipment-import-problems">
                    <p className="text-sm text-content-error">{tImport('problems', { count: shown.length })}</p>
                    <ul className="max-h-40 list-disc overflow-y-auto pl-5 text-xs text-content-default">
                        {shown.slice(0, 50).map((p, i) => (
                            <li key={`${p.line}-${p.column ?? ''}-${i}`}>{problemText(p)}</li>
                        ))}
                    </ul>
                </div>
            )}
        </SettingsFormModal>
    );
}
