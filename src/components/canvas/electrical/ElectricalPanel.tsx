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
 *   - Since 4.6d (decisions 408 and 409): "Title block" in the palette (one
 *     a drawing; the button selects the one there), the title block's own
 *     fields in the inspector, a symbol's "Work item" (linked, "Link…",
 *     "Unlink", "Create work item"), and the Tables view
 *     (`ElectricalTables.tsx`: the string table, the bill of materials,
 *     their CSV, the print view and "Create work items").
 *
 * No tldraw here: `CanvasEditor.tsx` hands the selection in and takes the
 * changes out. English only; SI units (decision 403). Written fresh for
 * Islestone.
 */
import { useTranslations } from 'next-intl';
import { useId, useMemo, useState, type KeyboardEvent } from 'react';

import { ToggleGroup } from '@/components/ui/toggle-group';
import { DatePicker } from '@/components/ui/date-picker/date-picker';
import { parseYMD, toYMD } from '@/components/ui/date-picker/date-utils';
import type { ElectricalChecksReport } from '@/lib/electrical/checks/run';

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
    type BillOfMaterialsSettings,
    type DesignBasis,
    type DesignBasisFieldName,
    TERMINAL_SYSTEMS,
    TITLE_BLOCK_FIELDS,
    type TitleBlockShapeProps,
    type ConductorShapeProps,
    type ElectricalFieldSpec,
    type ElectricalShapeProps,
    type ElectricalSymbolId,
} from '@/lib/electrical/spec';

import { optionKey, parseFieldNumber } from '@/lib/electrical/equipment';

import type { ElectricalTables as Tables } from '@/lib/electrical/tables';

import { ElectricalChecks } from './ElectricalChecks';
import { ElectricalTables, type ElectricalItemRow } from './ElectricalTables';
import { LinkedItemSection } from './LinkedItem';
import { NumberValue } from './ElectricalFields';
import { EquipmentSection } from './EquipmentSection';
import { ElectricalSymbolIcon } from './symbols';

/** The one selected electrical shape, as the inspector reads it. */
export type ElectricalSelection =
    | { kind: 'symbol'; id: string; props: ElectricalShapeProps }
    | { kind: 'conductor'; id: string; props: ConductorShapeProps }
    | { kind: 'titleBlock'; id: string; props: TitleBlockShapeProps };

/** A change to a selected shape's props: a value set, or (`undefined`) taken off. */
export type ElectricalPropsChange = Record<string, string | number | undefined>;

/** An option value as a message key (`lead-acid` → `leadAcid`, `1+2` → `v1Plus2`); shared with Settings → Equipment library. */
export { optionKey };

/** Parse a typed number against its field (the equipment library's parser, shared with its CSV import). */
export { parseFieldNumber };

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
    /**
     * Offer the equipment library (4.6b, decision 413): a symbol a library
     * kind is picked onto shows its section, read in the workspace's context.
     */
    library?: boolean;
    /** The checks over the drawing (4.6c), computed by the editor; `null` before the first run. */
    checks?: ElectricalChecksReport | null;
    /** The drawing's design basis (4.6c), from its document record. */
    designBasis?: DesignBasis;
    onDesignBasisChange?: (name: DesignBasisFieldName, value: number | undefined) => void;
    /** Select and show these shapes on the canvas (a check's "Show on the canvas"). */
    onShowShapes?: (ids: string[]) => void;
    /** Place the drawing's title block, or select the one it has (4.6d). */
    onPlaceTitleBlock?: () => void;
    /** The string table, the bill of materials and the title block (4.6d), computed by the editor. */
    tables?: Tables | null;
    billSettings?: BillOfMaterialsSettings;
    onMarginChange?: (value: number | undefined) => void;
    /** What the canvas offers with work items (4.6d, decision 409; the server's affordances). */
    items?: {
        mayLink: boolean;
        mayCreate: boolean;
        /** How many more work items the canvas takes (item shapes and linked symbols). */
        room: number;
        onLink: (shapeId: string) => void;
        onUnlink: (shapeId: string) => void;
        onCreate: (rows: ElectricalItemRow[]) => void;
    } | null;
    /** The canvas's title (the CSV files' names) and its print view's address. */
    title?: string;
    printHref?: string | null;
}

type PanelView = 'symbols' | 'checks' | 'tables';

export function ElectricalPanel(props: ElectricalPanelProps) {
    const tPanel = useTranslations('electrical.panel');
    const [view, setView] = useState<PanelView>('symbols');
    const warnings = props.checks?.counts.warning ?? 0;
    return (
        <aside aria-label={tPanel('label')} className="flex w-72 shrink-0 flex-col overflow-y-auto border-l border-border-subtle" data-testid="electrical-panel">
            <div className="border-b border-border-subtle p-2">
                <ToggleGroup
                    ariaLabel={tPanel('view')}
                    size="sm"
                    options={[
                        { value: 'symbols', label: tPanel('viewSymbols') },
                        { value: 'checks', label: tPanel('viewChecks'), badge: warnings > 0 ? <span className="rounded bg-bg-warning px-1 text-xs text-content-warning" data-testid="electrical-checks-badge">{warnings}</span> : undefined },
                        { value: 'tables', label: tPanel('viewTables') },
                    ]}
                    selected={view}
                    selectAction={(v) => setView(v as PanelView)}
                />
            </div>
            {view === 'symbols' ? (
                <>
                    {props.editable && (
                        <ElectricalPalette
                            onPlace={props.onPlace}
                            onConductorTool={props.onConductorTool}
                            conductorToolActive={props.conductorToolActive}
                            onPlaceTitleBlock={props.onPlaceTitleBlock}
                        />
                    )}
                    <ElectricalInspector
                        selection={props.selection}
                        selectedCount={props.selectedCount}
                        editable={props.editable}
                        onChange={props.onChange}
                        onTurn={props.onTurn}
                        library={props.library === true}
                        items={props.items ?? null}
                    />
                </>
            ) : view === 'tables' ? (
                <ElectricalTables
                    tables={props.tables ?? null}
                    billSettings={props.billSettings ?? {}}
                    editable={props.editable}
                    mayCreate={props.items?.mayCreate === true}
                    room={props.items?.room ?? 0}
                    title={props.title ?? ''}
                    printHref={props.printHref ?? null}
                    onMarginChange={(value) => props.onMarginChange?.(value)}
                    onCreate={(rows) => props.items?.onCreate(rows)}
                    onShow={(ids) => props.onShowShapes?.(ids)}
                />
            ) : (
                <ElectricalChecks
                    report={props.checks ?? null}
                    basis={props.designBasis ?? {}}
                    editable={props.editable}
                    onBasisChange={(name, value) => props.onDesignBasisChange?.(name, value)}
                    onShow={(ids) => props.onShowShapes?.(ids)}
                />
            )}
        </aside>
    );
}

function ElectricalPalette({ onPlace, onConductorTool, conductorToolActive, onPlaceTitleBlock }: Pick<ElectricalPanelProps, 'onPlace' | 'onConductorTool' | 'conductorToolActive' | 'onPlaceTitleBlock'>) {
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
            {onPlaceTitleBlock && <Button variant="secondary" size="sm" text={tPalette('titleBlock')} onClick={onPlaceTitleBlock} data-testid="electrical-place-title-block" />}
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
    library,
    items,
}: Pick<ElectricalPanelProps, 'selection' | 'selectedCount' | 'editable' | 'onChange' | 'onTurn'> & { library: boolean; items: NonNullable<ElectricalPanelProps['items']> | null }) {
    const tInspector = useTranslations('electrical.inspector');
    const tSymbolName = useTranslations('electrical.symbols');
    const headingId = useId();
    const fields = useMemo(() => {
        if (!selection || selection.kind === 'titleBlock') return [];
        if (selection.kind === 'symbol') return symbolFields(selection.props.symbol).map((f) => ({ name: f.name as string, spec: ELECTRICAL_FIELDS[f.name] as ElectricalFieldSpec, needed: f.neededForChecks === true }));
        return Object.entries(CONDUCTOR_FIELDS).map(([name, spec]) => ({ name, spec: spec as ElectricalFieldSpec, needed: CONDUCTOR_FIELDS_FOR_CHECKS.has(name as keyof typeof CONDUCTOR_FIELDS) }));
    }, [selection]);
    const values = (selection?.props ?? {}) as Record<string, unknown>;
    const missing = fields.filter((f) => f.needed && values[f.name] === undefined).length;

    return (
        <section aria-labelledby={headingId} className="space-y-default p-3" data-testid="electrical-inspector">
            <h3 id={headingId} className="text-sm font-semibold text-content-emphasis">
                {selection
                    ? selection.kind === 'symbol'
                        ? tSymbolName(selection.props.symbol)
                        : selection.kind === 'titleBlock'
                          ? tInspector('titleBlock')
                          : tInspector('conductor')
                    : tInspector('heading')}
            </h3>
            {!selection ? (
                <p className="text-xs text-content-muted">{selectedCount > 1 ? tInspector('selectOne') : tInspector('nothingSelected')}</p>
            ) : selection.kind === 'titleBlock' ? (
                <TitleBlockFields id={selection.id} props={selection.props} editable={editable} onChange={(change) => onChange(selection.id, change)} />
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
                    {selection.kind === 'symbol' && items && (
                        <LinkedItemSection
                            workItemId={selection.props.workItemId}
                            editable={editable}
                            mayLink={items.mayLink}
                            mayCreate={items.mayCreate}
                            room={items.room}
                            onLink={() => items.onLink(selection.id)}
                            onUnlink={() => items.onUnlink(selection.id)}
                            onCreate={() => items.onCreate([{ shapeId: selection.id, title: '' }])}
                        />
                    )}
                    {selection.kind === 'symbol' && library && <EquipmentSection shapeId={selection.id} props={selection.props} editable={editable} onChange={onChange} />}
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

/** The title block's fields (4.6d): four texts and a date, each kept as typed (an emptied field is blank, never absent). */
function TitleBlockFields({ id, props, editable, onChange }: { id: string; props: TitleBlockShapeProps; editable: boolean; onChange: (change: ElectricalPropsChange) => void }) {
    const tBlock = useTranslations('electrical.titleBlock');
    return (
        <div className="space-y-default" key={id} data-testid="electrical-title-block-fields" data-shape-id={id}>
            <p className="text-xs text-content-muted">{tBlock('hint')}</p>
            {TITLE_BLOCK_FIELDS.filter((f) => f !== 'date').map((field) => (
                <TextValue
                    key={field}
                    id={`${id}-${field}`}
                    label={tBlock(field)}
                    value={props[field]}
                    max={ELECTRICAL_TEXT_MAX}
                    editable={editable}
                    onCommit={(value) => onChange({ [field]: value ?? '' })}
                />
            ))}
            <FormField label={tBlock('date')}>
                <DatePicker
                    id={`${id}-date`}
                    value={parseYMD(props.date || null)}
                    onChange={(d) => onChange({ date: toYMD(d) ?? '' })}
                    disabled={!editable}
                    clearable
                />
            </FormField>
        </div>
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
