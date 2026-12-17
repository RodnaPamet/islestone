'use client';

/**
 * Where an import's items go (sub-phase 5.5a; docs/imports.md): a new
 * project of a team, which may keep the source's key prefix, or an existing
 * project. Shared by the CSV and the Jira (5.5b) mapping editors.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';

import { useProjects, useTeams } from '@/components/settings/settings-data';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { ToggleGroup } from '@/components/ui/toggle-group';
import type { CsvMapping } from '@/lib/import/csv-mapping';

export function TargetPicker({ value, onChange, disabled }: { value: CsvMapping['target'] | null; onChange: (t: CsvMapping['target']) => void; disabled: boolean }) {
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
