'use client';

/**
 * The builder's "When" (sub-phase 5.1b): the trigger, one of 5.1a's emitted
 * events (a reserved name is never offered), and its filter, conditions on
 * the event's own fields (`AUTOMATION_EVENT_FIELDS`; an unknown field is
 * refused at save, Paca's rule) joined by AND. A saved filter the form cannot
 * show as one AND group is kept unchanged and said so.
 *
 * Written fresh for Islestone; the source's `RuleBuilderModal` trigger and
 * condition rows are its pattern (PROVENANCE.md).
 */
import { useTranslations } from 'next-intl';
import { useMemo } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { AUTOMATION_EVENT_FIELDS } from '@/app-layer/automation/event-fields';
import { AUTOMATION_EVENT_NAMES, type AutomationEventName } from '@/app-layer/automation/events';
import { FILTER_OPERATORS, type FilterOperator } from '@/app-layer/automation/filters';
import type { FilterRow, RuleDraft } from '@/lib/automation/rule-draft';

import { Choose, ChooseMany, type BuilderOptions, type Option } from './pickers';

const CATEGORY_FIELDS = new Set(['stateCategory', 'fromCategory', 'toCategory']);
const PROJECT_FIELDS = new Set(['projectId', 'fromProjectId', 'toProjectId']);
const STATE_FIELDS = new Set(['stateId', 'fromStateId', 'toStateId']);
const PERSON_FIELDS = new Set(['assigneeId', 'fromAssigneeId', 'toAssigneeId', 'fromUserId', 'toUserId', 'authorUserId', 'signerUserId', 'editorUserId']);
const FIXED: Record<string, readonly string[]> = {
    result: ['PASSED', 'FAILED', 'NOT_APPLICABLE'],
    kind: ['TEXT', 'CANVAS'],
    relationType: ['BLOCKS', 'RELATES', 'DUPLICATES'],
    unit: ['POINTS', 'HOURS'],
    channel: ['INTERNAL_FORM', 'PUBLIC_FORM', 'EMAIL'],
    status: ['PENDING', 'ACCEPTED', 'DECLINED', 'MERGED'],
};

/** The values a field's filter may pick from, when the builder knows them; none for a free value. */
export function valueOptionsFor(field: string, opts: BuilderOptions): readonly Option[] | null {
    if (CATEGORY_FIELDS.has(field)) return opts.categories;
    if (field === 'priority') return opts.priorities;
    if (PROJECT_FIELDS.has(field)) return opts.projects;
    if (field === 'teamId') return opts.teams;
    if (field === 'typeId') return opts.types;
    if (STATE_FIELDS.has(field)) return opts.states;
    if (PERSON_FIELDS.has(field)) return opts.members;
    if (field === 'fromCycleId' || field === 'toCycleId') return opts.cycles;
    if (field === 'fromMilestoneId' || field === 'toMilestoneId') return opts.milestones(null);
    if (field === 'fromGoalId' || field === 'toGoalId') return opts.goals;
    const fixed = FIXED[field];
    return fixed ? fixed.map((v) => ({ value: v, label: v })) : null;
}

export function TriggerFields({ draft, setDraft, opts }: { draft: RuleDraft; setDraft: (next: RuleDraft) => void; opts: BuilderOptions }) {
    const tTrigger = useTranslations('automations');
    const events = useMemo<Option[]>(() => AUTOMATION_EVENT_NAMES.map((e) => ({ value: e, label: tTrigger(`events.${e}`) })), [tTrigger]);
    const fields = useMemo<readonly string[]>(() => (draft.triggerEvent ? AUTOMATION_EVENT_FIELDS[draft.triggerEvent] : []), [draft.triggerEvent]);
    const fieldOptions = useMemo<Option[]>(() => fields.map((f) => ({ value: f, label: tTrigger(`fields.${f}`) })), [fields, tTrigger]);
    const operatorOptions = useMemo<Option[]>(() => FILTER_OPERATORS.map((o) => ({ value: o, label: tTrigger(`operators.${o}`) })), [tTrigger]);

    const setRow = (index: number, row: FilterRow) => setDraft({ ...draft, filterRows: draft.filterRows.map((r, i) => (i === index ? row : r)) });

    return (
        <section aria-labelledby="builder-when" className="space-y-default">
            <h2 id="builder-when" className="text-base font-semibold text-content-emphasis">
                {tTrigger('builder.when')}
            </h2>
            <FormField label={tTrigger('builder.trigger')} required>
                <Choose
                    id="builder-trigger"
                    value={draft.triggerEvent}
                    options={events}
                    placeholder={tTrigger('builder.pickTrigger')}
                    onChange={(v) => setDraft({ ...draft, triggerEvent: v as AutomationEventName | '', filterRows: [], filterKept: null })}
                />
            </FormField>
            {draft.filterKept !== null ? (
                <div className="space-y-tight text-sm" role="note">
                    <p className="text-content-muted">{tTrigger('builder.filterKept')}</p>
                    <Button variant="secondary" text={tTrigger('builder.filterReplace')} onClick={() => setDraft({ ...draft, filterKept: null, filterRows: [] })} />
                </div>
            ) : (
                draft.triggerEvent && (
                    <fieldset className="space-y-tight">
                        <legend className="text-sm font-medium text-content-emphasis">{tTrigger('builder.filter')}</legend>
                        <p className="text-xs text-content-muted">{tTrigger('builder.filterHint')}</p>
                        {draft.filterRows.map((row, index) => {
                            const values = valueOptionsFor(row.field, opts);
                            const list = row.operator === 'in' || row.operator === 'not_in';
                            return (
                                <div key={index} className="flex flex-wrap items-end gap-tight" data-testid="builder-filter-row">
                                    <div className="min-w-40 flex-1">
                                        <FormField label={tTrigger('builder.field')}>
                                            <Choose id={`builder-filter-field-${index}`} value={row.field} options={fieldOptions} placeholder={tTrigger('builder.pickField')} onChange={(field) => setRow(index, { ...row, field, value: '' })} />
                                        </FormField>
                                    </div>
                                    <div className="w-40">
                                        <FormField label={tTrigger('builder.operator')}>
                                            <Choose id={`builder-filter-operator-${index}`} value={row.operator} options={operatorOptions} placeholder={tTrigger('builder.pickOperator')} onChange={(op) => setRow(index, { ...row, operator: (op || 'eq') as FilterOperator })} />
                                        </FormField>
                                    </div>
                                    <div className="min-w-40 flex-1">
                                        <FormField label={tTrigger('builder.value')}>
                                            {values && list ? (
                                                <ChooseMany
                                                    id={`builder-filter-value-${index}`}
                                                    values={row.value.split(',').map((v) => v.trim()).filter(Boolean)}
                                                    options={values}
                                                    placeholder={tTrigger('builder.pickValue')}
                                                    onChange={(v) => setRow(index, { ...row, value: v.join(',') })}
                                                />
                                            ) : values ? (
                                                <Choose id={`builder-filter-value-${index}`} value={row.value} options={values} placeholder={tTrigger('builder.pickValue')} onChange={(v) => setRow(index, { ...row, value: v })} />
                                            ) : (
                                                <Input id={`builder-filter-value-${index}`} value={row.value} onChange={(e) => setRow(index, { ...row, value: e.target.value })} maxLength={200} />
                                            )}
                                        </FormField>
                                    </div>
                                    <Button
                                        variant="ghost"
                                        text={tTrigger('builder.removeCondition')}
                                        onClick={() => setDraft({ ...draft, filterRows: draft.filterRows.filter((_, i) => i !== index) })}
                                    />
                                </div>
                            );
                        })}
                        {draft.filterRows.length < 50 && (
                            <Button
                                variant="secondary"
                                text={tTrigger('builder.addCondition')}
                                onClick={() => setDraft({ ...draft, filterRows: [...draft.filterRows, { field: fields[0] ?? '', operator: 'eq', value: '' }] })}
                            />
                        )}
                    </fieldset>
                )
            )}
        </section>
    );
}
