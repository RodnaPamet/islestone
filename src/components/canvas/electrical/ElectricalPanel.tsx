'use client';

/**
 * An electrical design canvas's side panel (sub-phase 4.6a; owner decisions
 * 401, 403, 411 and 413; `docs/electrical.md`, "The palette and the
 * inspector"), beside the canvas and never over it (tldraw's watermark,
 * bottom right of the canvas, stays clear):
 *
 *   - The palette: the symbols by where they sit in a system, each placed at
 *     the middle of the view, and the conductor tool. Offered only while the
 *     person may edit the canvas.
 *   - The inspector: the one selected symbol's or conductor's designation and
 *     typed values, each with its unit and bounds, as the spec says
 *     (`src/lib/electrical/spec.ts`). Values are on the shape (decision 413)
 *     and none is required to draw; a value one of 4.6c's checks reads is
 *     marked "Needed for checks", and how many such values are missing is
 *     said above the fields (the field-set style, never a refusal). Read
 *     only for a reader. A value is kept only when it is within its bounds;
 *     an emptied field takes the value off the shape.
 *
 * No tldraw here: `CanvasEditor.tsx` hands the selection in and takes the
 * changes out. English only; SI units (decision 403). Written fresh for
 * Islestone.
 */
import { useTranslations } from 'next-intl';
import { useId, useMemo, useState, type KeyboardEvent } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import {
    CONDUCTOR_FIELDS,
    CONDUCTOR_FIELDS_FOR_CHECKS,
    CONDUCTOR_ROUTES,
    ELECTRICAL_FIELDS,
    ELECTRICAL_SYMBOL_GROUPS,
    ELECTRICAL_SYMBOL_IDS,
    ELECTRICAL_SYMBOLS,
    ELECTRICAL_TEXT_MAX,
    symbolFields,
    TERMINAL_SYSTEMS,
    type ConductorShapeProps,
    type ElectricalFieldSpec,
    type ElectricalShapeProps,
    type ElectricalSymbolId,
} from '@/lib/electrical/spec';

import { ElectricalSymbolIcon } from './symbols';

/** The one selected electrical shape, as the inspector reads it. */
export type ElectricalSelection =
    | { kind: 'symbol'; id: string; props: ElectricalShapeProps }
    | { kind: 'conductor'; id: string; props: ConductorShapeProps };

/** A change to a selected shape's props: a value set, or (`undefined`) taken off. */
export type ElectricalPropsChange = Record<string, string | number | undefined>;

/** An option value as a message key (`lead-acid` → `leadAcid`, `1+2` → `v1Plus2`). */
export function optionKey(value: string): string {
    const word = value.replace(/\+/g, ' plus ').replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ''));
    return /^[0-9]/.test(word) ? `v${word}` : word;
}

/** Parse a typed number against its field: the number, or why it is refused. */
export function parseFieldNumber(text: string, spec: Extract<ElectricalFieldSpec, { kind: 'number' }>): { ok: true; value: number | undefined } | { ok: false; problem: 'number' | 'whole' | 'range' } {
    const trimmed = text.trim().replace(',', '.');
    if (trimmed === '') return { ok: true, value: undefined };
    if (!/^-?(\d+(\.\d*)?|\.\d+)$/.test(trimmed)) return { ok: false, problem: 'number' };
    const value = Number(trimmed);
    if (!Number.isFinite(value)) return { ok: false, problem: 'number' };
    if (spec.integer && !Number.isInteger(value)) return { ok: false, problem: 'whole' };
    if (value < spec.min || value > spec.max) return { ok: false, problem: 'range' };
    return { ok: true, value };
}

export interface ElectricalPanelProps {
    /** May the person change the canvas now (its binding is editing)? */
    editable: boolean;
    selection: ElectricalSelection | null;
    /** How many shapes are selected (the inspector reads one). */
    selectedCount: number;
    conductorToolActive: boolean;
    onPlace: (symbol: ElectricalSymbolId) => void;
    onConductorTool: () => void;
    onChange: (id: string, change: ElectricalPropsChange) => void;
    onTurn: (id: string) => void;
}

export function ElectricalPanel(props: ElectricalPanelProps) {
    const tPanel = useTranslations('electrical.panel');
    return (
        <aside aria-label={tPanel('label')} className="flex w-72 shrink-0 flex-col overflow-y-auto border-l border-border-subtle" data-testid="electrical-panel">
            {props.editable && <ElectricalPalette onPlace={props.onPlace} onConductorTool={props.onConductorTool} conductorToolActive={props.conductorToolActive} />}
            <ElectricalInspector selection={props.selection} selectedCount={props.selectedCount} editable={props.editable} onChange={props.onChange} onTurn={props.onTurn} />
        </aside>
    );
}

function ElectricalPalette({ onPlace, onConductorTool, conductorToolActive }: Pick<ElectricalPanelProps, 'onPlace' | 'onConductorTool' | 'conductorToolActive'>) {
    const tPalette = useTranslations('electrical.panel');
    const tSymbols = useTranslations('electrical.symbols');
    const tGroups = useTranslations('electrical.groups');
    const headingId = useId();
    return (
        <section aria-labelledby={headingId} className="space-y-tight border-b border-border-subtle p-3" data-testid="electrical-palette">
            <h3 id={headingId} className="text-sm font-semibold text-content-emphasis">
                {tPalette('paletteHeading')}
            </h3>
            <Button
                variant={conductorToolActive ? 'primary' : 'secondary'}
                size="sm"
                text={tPalette('conductorTool')}
                aria-pressed={conductorToolActive}
                onClick={onConductorTool}
                data-testid="electrical-conductor-tool"
            />
            <p className="text-xs text-content-muted">{tPalette('conductorHint')}</p>
            {ELECTRICAL_SYMBOL_GROUPS.map((group) => {
                const symbols = ELECTRICAL_SYMBOL_IDS.filter((id) => ELECTRICAL_SYMBOLS[id].group === group);
                if (symbols.length === 0) return null;
                return (
                    <div key={group} className="space-y-1" role="group" aria-label={tGroups(group)}>
                        <p className="text-xs font-medium text-content-muted">{tGroups(group)}</p>
                        <ul className="grid grid-cols-2 gap-1">
                            {symbols.map((symbol) => (
                                <li key={symbol}>
                                    <button
                                        type="button"
                                        className="flex w-full items-center gap-1.5 rounded-md border border-border-subtle px-1.5 py-1 text-left text-xs text-content-default hover:bg-bg-muted focus-visible:outline focus-visible:outline-2"
                                        onClick={() => onPlace(symbol)}
                                        data-testid={`electrical-place-${symbol}`}
                                    >
                                        <ElectricalSymbolIcon symbol={symbol} />
                                        <span className="min-w-0">{tSymbols(symbol)}</span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    </div>
                );
            })}
        </section>
    );
}

function ElectricalInspector({
    selection,
    selectedCount,
    editable,
    onChange,
    onTurn,
}: Pick<ElectricalPanelProps, 'selection' | 'selectedCount' | 'editable' | 'onChange' | 'onTurn'>) {
    const tInspector = useTranslations('electrical.inspector');
    const tSymbolName = useTranslations('electrical.symbols');
    const headingId = useId();
    const fields = useMemo(() => {
        if (!selection) return [];
        if (selection.kind === 'symbol') return symbolFields(selection.props.symbol).map((f) => ({ name: f.name as string, spec: ELECTRICAL_FIELDS[f.name] as ElectricalFieldSpec, needed: f.neededForChecks === true }));
        return Object.entries(CONDUCTOR_FIELDS).map(([name, spec]) => ({ name, spec: spec as ElectricalFieldSpec, needed: CONDUCTOR_FIELDS_FOR_CHECKS.has(name as keyof typeof CONDUCTOR_FIELDS) }));
    }, [selection]);
    const values = (selection?.props ?? {}) as Record<string, unknown>;
    const missing = fields.filter((f) => f.needed && values[f.name] === undefined).length;

    return (
        <section aria-labelledby={headingId} className="space-y-default p-3" data-testid="electrical-inspector">
            <h3 id={headingId} className="text-sm font-semibold text-content-emphasis">
                {selection ? (selection.kind === 'symbol' ? tSymbolName(selection.props.symbol) : tInspector('conductor')) : tInspector('heading')}
            </h3>
            {!selection ? (
                <p className="text-xs text-content-muted">{selectedCount > 1 ? tInspector('selectOne') : tInspector('nothingSelected')}</p>
            ) : (
                <div className="space-y-default" key={selection.id} data-testid="electrical-inspector-fields" data-shape-id={selection.id}>
                    {missing > 0 && (
                        <p role="status" className="text-xs text-content-muted" data-testid="electrical-missing">
                            {tInspector('missingForChecks', { count: missing })}
                        </p>
                    )}
                    <TextValue
                        id={`${selection.id}-designation`}
                        label={tInspector('designation')}
                        description={tInspector('designationHint')}
                        value={typeof values.designation === 'string' ? values.designation : ''}
                        max={ELECTRICAL_TEXT_MAX}
                        editable={editable}
                        onCommit={(value) => onChange(selection.id, { designation: value ?? '' })}
                    />
                    {selection.kind === 'symbol' && editable && (
                        <Button variant="secondary" size="sm" text={tInspector('turn')} onClick={() => onTurn(selection.id)} data-testid="electrical-turn" />
                    )}
                    {selection.kind === 'conductor' && (
                        <>
                            <EnumValue
                                id={`${selection.id}-route`}
                                field="route"
                                label={tInspector('route')}
                                options={CONDUCTOR_ROUTES}
                                value={selection.props.route}
                                editable={editable}
                                clearable={false}
                                onCommit={(value) => value && onChange(selection.id, { route: value })}
                            />
                            <EnumValue
                                id={`${selection.id}-system`}
                                field="system"
                                label={tInspector('system')}
                                options={TERMINAL_SYSTEMS}
                                value={selection.props.system}
                                editable={editable}
                                clearable={false}
                                onCommit={(value) => value && onChange(selection.id, { system: value })}
                            />
                        </>
                    )}
                    {fields.map((f) => (
                        <FieldValue key={f.name} shapeId={selection.id} name={f.name} spec={f.spec} needed={f.needed} value={values[f.name]} editable={editable} onCommit={(value) => onChange(selection.id, { [f.name]: value })} />
                    ))}
                </div>
            )}
        </section>
    );
}

function FieldValue({
    shapeId,
    name,
    spec,
    needed,
    value,
    editable,
    onCommit,
}: {
    shapeId: string;
    name: string;
    spec: ElectricalFieldSpec;
    needed: boolean;
    value: unknown;
    editable: boolean;
    onCommit: (value: string | number | undefined) => void;
}) {
    const tFields = useTranslations('electrical.fields');
    const tField = useTranslations('electrical.inspector');
    const id = `${shapeId}-${name}`;
    const label = tFields(name);
    const description = needed ? tField('neededForChecks') : undefined;
    if (spec.kind === 'enum') {
        return (
            <EnumValue
                id={id}
                field={name}
                label={label}
                description={description}
                options={spec.options}
                value={typeof value === 'string' ? value : null}
                editable={editable}
                clearable
                onCommit={onCommit}
            />
        );
    }
    if (spec.kind === 'text') {
        return <TextValue id={id} label={label} description={description} value={typeof value === 'string' ? value : ''} max={spec.max} editable={editable} onCommit={onCommit} />;
    }
    return <NumberValue id={id} label={label} description={description} spec={spec} value={typeof value === 'number' ? value : undefined} editable={editable} onCommit={onCommit} />;
}

const commitOnEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') e.currentTarget.blur();
};

function NumberValue({
    id,
    label,
    description,
    spec,
    value,
    editable,
    onCommit,
}: {
    id: string;
    label: string;
    description?: string;
    spec: Extract<ElectricalFieldSpec, { kind: 'number' }>;
    value: number | undefined;
    editable: boolean;
    onCommit: (value: number | undefined) => void;
}) {
    const tNumber = useTranslations('electrical.inspector');
    const tUnits = useTranslations('electrical.units');
    const [draft, setDraft] = useState<string | null>(null);
    const [problem, setProblem] = useState<'number' | 'whole' | 'range' | null>(null);
    // A count or a ratio has no unit to show.
    const unit = spec.unit === 'count' || spec.unit === 'ratio' ? '' : tUnits(spec.unit);
    const shown = draft ?? (value === undefined ? '' : String(value));
    const error =
        problem === 'range'
            ? tNumber('outOfRange', { min: spec.min, max: spec.max, unit })
            : problem === 'whole'
              ? tNumber('wholeNumber')
              : problem === 'number'
                ? tNumber('notANumber')
                : undefined;
    return (
        <FormField label={unit ? `${label} (${unit})` : label} description={description} error={error}>
            <Input
                id={id}
                inputMode="decimal"
                value={shown}
                disabled={!editable}
                onChange={(e) => {
                    setDraft(e.target.value);
                    setProblem(null);
                }}
                onKeyDown={commitOnEnter}
                onBlur={() => {
                    if (draft === null) return;
                    const parsed = parseFieldNumber(draft, spec);
                    if (!parsed.ok) {
                        setProblem(parsed.problem);
                        return;
                    }
                    setDraft(null);
                    if (parsed.value !== value) onCommit(parsed.value);
                }}
            />
        </FormField>
    );
}

function TextValue({
    id,
    label,
    description,
    value,
    max,
    editable,
    onCommit,
}: {
    id: string;
    label: string;
    description?: string;
    value: string;
    max: number;
    editable: boolean;
    onCommit: (value: string | undefined) => void;
}) {
    const [draft, setDraft] = useState<string | null>(null);
    return (
        <FormField label={label} description={description}>
            <Input
                id={id}
                value={draft ?? value}
                maxLength={max}
                disabled={!editable}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={commitOnEnter}
                onBlur={() => {
                    if (draft === null) return;
                    const next = draft.trim().slice(0, max);
                    setDraft(null);
                    if (next !== value) onCommit(next === '' ? undefined : next);
                }}
            />
        </FormField>
    );
}

function EnumValue({
    id,
    field,
    label,
    description,
    options,
    value,
    editable,
    clearable,
    onCommit,
}: {
    id: string;
    field: string;
    label: string;
    description?: string;
    options: readonly string[];
    value: string | null;
    editable: boolean;
    clearable: boolean;
    onCommit: (value: string | undefined) => void;
}) {
    const tOptions = useTranslations('electrical.options');
    const tEnum = useTranslations('electrical.inspector');
    const list = useMemo<ComboboxOption[]>(
        () =>
            options.map((option) => {
                const key = `${field}.${optionKey(option)}`;
                return { value: option, label: tOptions.has(key) ? tOptions(key) : option };
            }),
        [field, options, tOptions],
    );
    return (
        <FormField label={label} description={description}>
            <Combobox
                id={id}
                selected={list.find((o) => o.value === value) ?? null}
                setSelected={(o) => {
                    if (!o && !clearable) return;
                    if ((o?.value ?? null) !== value) onCommit(o?.value);
                }}
                options={list}
                disabled={!editable}
                placeholder={tEnum('notSet')}
                hideSearch={list.length <= 8}
                matchTriggerWidth
            />
        </FormField>
    );
}
