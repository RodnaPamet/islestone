'use client';

/**
 * The builder's "When" (sub-phase 5.1b): the trigger, one of 5.1a's emitted
 * events (a reserved name is never offered), and its filter, conditions on
 * the event's own fields (`AUTOMATION_EVENT_FIELDS`; an unknown field is
 * refused at save, Paca's rule) joined by AND. A saved filter the form cannot
 * show as one AND group is kept unchanged and said so.
 *
 * Since 5.1d a date trigger takes its days before, on or after the entity's
 * date, and a recurring rule its schedule (decision 620): every day, every
 * working day, some weekdays or one day a month, at a quarter hour.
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
import type { FilterRow, RuleDraft, ScheduleDraft } from '@/lib/automation/rule-draft';
import { DATE_OFFSET_MAX_DAYS, RECURRING_FREQUENCIES, scheduleKindFor } from '@/lib/automation/schedule';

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

/** Every quarter hour of the day, 00:00 to 23:45 (decision 632). */
const QUARTER_HOURS: readonly string[] = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`);
const DAYS_OF_MONTH: readonly string[] = [...Array.from({ length: 28 }, (_, i) => String(i + 1)), 'LAST'];

function ScheduleFields({ draft, setDraft }: { draft: RuleDraft; setDraft: (next: RuleDraft) => void }) {
    const tSchedule = useTranslations('automations');
    const kind = draft.triggerEvent ? scheduleKindFor(draft.triggerEvent) : null;
    const s = draft.schedule;
    const set = (patch: Partial<ScheduleDraft>) => setDraft({ ...draft, schedule: { ...s, ...patch } });
    const whenOptions = useMemo<Option[]>(() => (['before', 'on', 'after'] as const).map((w) => ({ value: w, label: tSchedule(`schedule.when.${w}`) })), [tSchedule]);
    const frequencies = useMemo<Option[]>(() => RECURRING_FREQUENCIES.map((f) => ({ value: f, label: tSchedule(`schedule.frequency.${f}`) })), [tSchedule]);
    const times = useMemo<Option[]>(() => QUARTER_HOURS.map((q) => ({ value: q, label: q })), []);
    const weekdays = useMemo<Option[]>(() => [1, 2, 3, 4, 5, 6, 7].map((d) => ({ value: String(d), label: tSchedule(`schedule.weekdays.${d}`) })), [tSchedule]);
    const monthDays = useMemo<Option[]>(() => DAYS_OF_MONTH.map((d) => ({ value: d, label: d === 'LAST' ? tSchedule('schedule.lastDay') : d })), [tSchedule]);
    if (kind === null) return null;
    if (kind === 'DATE') {
        return (
            <fieldset className="space-y-tight" data-testid="builder-schedule">
                <legend className="text-sm font-medium text-content-emphasis">{tSchedule('schedule.dateLegend')}</legend>
                <p className="text-xs text-content-muted">{tSchedule('schedule.dateHint')}</p>
                <div className="flex flex-wrap items-end gap-tight">
                    <div className="w-48">
                        <FormField label={tSchedule('schedule.whenLabel')}>
                            <Choose id="builder-schedule-when" value={s.when} options={whenOptions} placeholder={tSchedule('schedule.whenLabel')} onChange={(v) => set({ when: (v || 'on') as ScheduleDraft['when'] })} />
                        </FormField>
                    </div>
                    {s.when !== 'on' && (
                        <div className="w-32">
                            <FormField label={tSchedule('schedule.days')}>
                                <Input id="builder-schedule-days" inputMode="numeric" value={s.days} maxLength={3} onChange={(e) => set({ days: e.target.value.replace(/\D/g, '') })} aria-describedby="builder-schedule-days-hint" />
                            </FormField>
                            <p id="builder-schedule-days-hint" className="text-xs text-content-muted">{tSchedule('schedule.daysHint', { max: DATE_OFFSET_MAX_DAYS })}</p>
                        </div>
                    )}
                </div>
            </fieldset>
        );
    }
    return (
        <fieldset className="space-y-tight" data-testid="builder-schedule">
            <legend className="text-sm font-medium text-content-emphasis">{tSchedule('schedule.recurringLegend')}</legend>
            <p className="text-xs text-content-muted">{tSchedule('schedule.recurringHint')}</p>
            <div className="flex flex-wrap items-end gap-tight">
                <div className="w-56">
                    <FormField label={tSchedule('schedule.frequencyLabel')}>
                        <Choose id="builder-schedule-frequency" value={s.frequency} options={frequencies} placeholder={tSchedule('schedule.frequencyLabel')} onChange={(v) => set({ frequency: (v || 'DAILY') as ScheduleDraft['frequency'] })} />
                    </FormField>
                </div>
                <div className="w-32">
                    <FormField label={tSchedule('schedule.time')}>
                        <Choose id="builder-schedule-time" value={s.time} options={times} placeholder={tSchedule('schedule.time')} onChange={(v) => set({ time: v || '09:00' })} />
                    </FormField>
                </div>
                {s.frequency === 'WEEKLY' && (
                    <div className="min-w-56 flex-1">
                        <FormField label={tSchedule('schedule.weekdaysLabel')}>
                            <ChooseMany id="builder-schedule-weekdays" values={s.weekdays.map(String)} options={weekdays} placeholder={tSchedule('schedule.weekdaysLabel')} onChange={(v) => set({ weekdays: v.map(Number) })} />
                        </FormField>
                    </div>
                )}
                {s.frequency === 'MONTHLY' && (
                    <div className="w-40">
                        <FormField label={tSchedule('schedule.dayOfMonth')}>
                            <Choose id="builder-schedule-day-of-month" value={s.dayOfMonth} options={monthDays} placeholder={tSchedule('schedule.dayOfMonth')} onChange={(v) => set({ dayOfMonth: v || '1' })} />
                        </FormField>
                    </div>
                )}
            </div>
            <p className="text-xs text-content-muted">{tSchedule('schedule.zoneHint')}</p>
        </fieldset>
    );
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
            <ScheduleFields draft={draft} setDraft={setDraft} />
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
