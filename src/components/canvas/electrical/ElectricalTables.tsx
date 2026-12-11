'use client';

/**
 * An electrical design canvas's tables (sub-phase 4.6d; owner decisions 408
 * and 409; `docs/electrical.md`, "Tables, export and print"), the side
 * panel's third view, beside the canvas:
 *
 *   - the string table: each string's inputs, modules, highest open-circuit
 *     voltage, working voltage range, short-circuit current, fuses and
 *     cables, its linked work item's key, and "Show on the canvas";
 *   - the bill of materials: each line's quantity, item and description,
 *     the conductor margin the person sets (the drawing's, on its document
 *     record) and what a line could not count;
 *   - "Download CSV" for each, made here in the browser from the same rows
 *     (3.4d's writer, every text cell neutralised against formula
 *     injection), and the print view's link;
 *   - "Create work items" from the strings and lines ticked, where the
 *     server's canvas affordances say so and the canvas takes edits: a
 *     string's item is linked to its symbol, a line's is placed on the
 *     canvas as an item shape.
 *
 * The rows come from `src/lib/electrical/tables.ts`, computed by the editor
 * on every change and never stored. No tldraw here. Written fresh for
 * Islestone.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useId, useMemo, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { BILL_OF_MATERIALS_FIELDS, type BillOfMaterialsSettings } from '@/lib/electrical/spec';
import { billOfMaterialsExport, stringTableExport, type ElectricalTables as Tables } from '@/lib/electrical/tables';
import { toCsv } from '@/lib/time/export';

import { useCanvasItemRefs } from '../CanvasItems';
import { NumberValue } from './ElectricalFields';
import { ElectricalPackPanel } from './ElectricalPackPanel';
import { billOfMaterialsWords, formatTableNumber, lineItemTitle, stringItemTitle, stringTableWords, type ElectricalTranslator } from './table-words';

/** One row "Create work items" makes: a string's symbol (linked) or a line (placed). */
export type ElectricalItemRow = { shapeId: string; title: string } | { line: string; title: string };

export interface ElectricalTablesProps {
    tables: Tables | null;
    billSettings: BillOfMaterialsSettings;
    /** May the person change the canvas now? */
    editable: boolean;
    /** May the person create work items from the canvas (the server's affordance)? */
    mayCreate: boolean;
    /** How many more work items the canvas takes. */
    room: number;
    /** The canvas's title, for the files' names. */
    title: string;
    /** The print view's address, where the person may print it. */
    printHref?: string | null;
    /** The documentation pack (4.6g): the canvas's page, for its print view and its server PDF; `null` where there is none. */
    pack?: { pageId: string; printHref: string } | null;
    onMarginChange: (value: number | undefined) => void;
    onCreate: (rows: ElectricalItemRow[]) => void;
    onShow: (shapeIds: string[]) => void;
}

/** A file name from the canvas's title and the table's name (letters and digits kept, the rest a dash). */
function csvFilename(title: string, table: string): string {
    const stem =
        `${title} ${table}`
            .normalize('NFC')
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 80) || 'electrical';
    return `${stem}.csv`;
}

/** Download text as a CSV file, made here (a `data:` link: nothing is sent). */
function downloadCsv(csv: string, filename: string): void {
    const a = document.createElement('a');
    a.href = `data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}

export function ElectricalTables({ tables, billSettings, editable, mayCreate, room, title, printHref, pack = null, onMarginChange, onCreate, onShow }: ElectricalTablesProps) {
    const tTables = useTranslations('electrical.tables');
    const t = useTranslations('electrical') as unknown as ElectricalTranslator;
    const refs = useCanvasItemRefs();
    const stringsId = useId();
    const billId = useId();
    const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
    const strings = useMemo(() => tables?.stringTable ?? [], [tables]);
    const lines = useMemo(() => tables?.billOfMaterials.lines ?? [], [tables]);
    const sWords = useMemo(() => stringTableWords(t), [t]);
    const bWords = useMemo(() => billOfMaterialsWords(t), [t]);
    const creating = mayCreate && editable;
    const toggle = (key: string) =>
        setChosen((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    // What is ticked and still on the drawing: a string not yet linked, or a line.
    const rows = useMemo<ElectricalItemRow[]>(
        () => [
            ...strings.filter((r) => !r.workItemId && chosen.has(`s:${r.id}`)).map((r) => ({ shapeId: r.id, title: stringItemTitle(t, r) })),
            ...lines.filter((l) => chosen.has(`l:${l.key}`)).map((l) => ({ line: l.key, title: lineItemTitle(t, l) })),
        ],
        [chosen, lines, strings, t],
    );
    if (!tables) return <p className="p-3 text-xs text-content-muted">{tTables('loading')}</p>;
    return (
        <div className="space-y-default p-3" data-testid="electrical-tables">
            <section aria-labelledby={stringsId} className="space-y-tight" data-testid="electrical-string-table">
                <div className="flex items-center justify-between gap-tight">
                    <h3 id={stringsId} className="text-sm font-semibold text-content-emphasis">
                        {tTables('strings.heading')}
                    </h3>
                    <Button
                        variant="secondary"
                        size="sm"
                        text={tTables('downloadCsv')}
                        disabled={strings.length === 0}
                        onClick={() => downloadCsv(toCsv(stringTableExport(strings, sWords)), csvFilename(title, tTables('strings.heading')))}
                        data-testid="electrical-string-table-csv"
                    />
                </div>
                {strings.length === 0 ? (
                    <p className="text-xs text-content-muted">{tTables('strings.empty')}</p>
                ) : (
                    <ul className="space-y-tight">
                        {strings.map((row) => {
                            const ref = row.workItemId ? refs.get(row.workItemId) : undefined;
                            const name = row.designation || t(`symbols.${row.symbol}`);
                            return (
                                <li key={row.id} className="space-y-1 rounded-md border border-border-subtle p-2 text-xs" data-testid="electrical-string-row" data-shape-id={row.id}>
                                    <div className="flex items-center gap-tight">
                                        {creating && !row.workItemId && (
                                            <input type="checkbox" checked={chosen.has(`s:${row.id}`)} onChange={() => toggle(`s:${row.id}`)} aria-label={tTables('choose', { name })} />
                                        )}
                                        <span className="font-semibold text-content-emphasis">{name}</span>
                                        {ref?.access === 'read' && <span className="font-mono text-content-muted">{ref.key}</span>}
                                        <Button variant="secondary" size="sm" className="ml-auto" text={tTables('show')} aria-label={tTables('showLabel', { name })} onClick={() => onShow([row.id])} />
                                    </div>
                                    <dl className="grid grid-cols-[auto_1fr] gap-x-tight gap-y-0.5 text-content-default">
                                        <dt className="text-content-muted">{sWords.header.inputs}</dt>
                                        <dd>{row.inputs.map(sWords.input).join('; ') || tTables('none')}</dd>
                                        <dt className="text-content-muted">{sWords.header.module}</dt>
                                        <dd>
                                            {[
                                                sWords.module(row),
                                                row.modulesInSeries !== undefined ? tTables('strings.modules', { ns: row.modulesInSeries, np: row.stringsInParallel ?? 1 }) : undefined,
                                            ]
                                                .filter(Boolean)
                                                .join(', ') || tTables('none')}
                                        </dd>
                                        {row.layouts.length > 0 && (
                                            <>
                                                <dt className="text-content-muted">{sWords.header.layouts}</dt>
                                                <dd data-testid="electrical-string-layouts">
                                                    {row.layouts.map(sWords.layout).join('; ')}
                                                    {' · '}
                                                    {row.modulesInSeries !== undefined
                                                        ? tTables('strings.placed', { placed: row.placedModules ?? 0, expected: row.modulesInSeries * (row.stringsInParallel ?? 1) })
                                                        : tTables('strings.placedNoExpected', { placed: row.placedModules ?? 0 })}
                                                </dd>
                                            </>
                                        )}
                                        <dt className="text-content-muted">{sWords.header.vocMaxV}</dt>
                                        <dd>{row.vocMaxV !== undefined ? `${formatTableNumber(row.vocMaxV)} ${t('units.V')}` : tTables('notComputed')}</dd>
                                        <dt className="text-content-muted">{tTables('strings.vmpRange')}</dt>
                                        <dd>
                                            {row.vmpHotV !== undefined && row.vmpColdV !== undefined
                                                ? `${formatTableNumber(row.vmpHotV)} – ${formatTableNumber(row.vmpColdV)} ${t('units.V')}`
                                                : tTables('notComputed')}
                                        </dd>
                                        <dt className="text-content-muted">{sWords.header.fuses}</dt>
                                        <dd>{row.fuses.map(sWords.fuse).join('; ') || tTables('none')}</dd>
                                        <dt className="text-content-muted">{sWords.header.cables}</dt>
                                        <dd>{row.cables.map(sWords.cable).join('; ') || tTables('none')}</dd>
                                    </dl>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </section>

            <section aria-labelledby={billId} className="space-y-tight" data-testid="electrical-bill-of-materials">
                <div className="flex items-center justify-between gap-tight">
                    <h3 id={billId} className="text-sm font-semibold text-content-emphasis">
                        {tTables('bill.heading')}
                    </h3>
                    <Button
                        variant="secondary"
                        size="sm"
                        text={tTables('downloadCsv')}
                        disabled={lines.length === 0}
                        onClick={() => downloadCsv(toCsv(billOfMaterialsExport(tables.billOfMaterials, bWords)), csvFilename(title, tTables('bill.heading')))}
                        data-testid="electrical-bill-csv"
                    />
                </div>
                <NumberValue
                    id="electrical-conductor-margin"
                    label={tTables('bill.margin')}
                    description={tTables('bill.marginHint')}
                    spec={BILL_OF_MATERIALS_FIELDS.conductorMarginPct}
                    value={billSettings.conductorMarginPct}
                    editable={editable}
                    onCommit={onMarginChange}
                />
                {lines.length === 0 ? (
                    <p className="text-xs text-content-muted">{tTables('bill.empty')}</p>
                ) : (
                    <ul className="space-y-1">
                        {lines.map((line) => {
                            const ids = line.kind === 'conductor' ? line.conductorIds : line.symbolIds;
                            const quantity = line.kind === 'conductor' ? `${formatTableNumber(line.orderLengthM)} ${t('units.m')}` : formatTableNumber(line.quantity);
                            const note = bWords.note(line);
                            const label = `${quantity} × ${bWords.item(line)}`;
                            return (
                                <li key={line.key} className="flex items-start gap-tight rounded-md border border-border-subtle p-2 text-xs" data-testid="electrical-bill-line" data-line={line.key}>
                                    {creating && (
                                        <input type="checkbox" className="mt-0.5" checked={chosen.has(`l:${line.key}`)} onChange={() => toggle(`l:${line.key}`)} aria-label={tTables('choose', { name: label })} />
                                    )}
                                    <span className="min-w-0 flex-1">
                                        <span className="font-semibold text-content-emphasis">{label}</span>
                                        <span className="block text-content-default">{bWords.description(line)}</span>
                                        {note && <span className="block text-content-muted">{note}</span>}
                                    </span>
                                    <Button variant="secondary" size="sm" text={tTables('show')} aria-label={tTables('showLabel', { name: label })} onClick={() => onShow(ids)} />
                                </li>
                            );
                        })}
                    </ul>
                )}
            </section>

            {creating && (
                <div className="space-y-tight border-t border-border-subtle pt-2">
                    <Button
                        variant="primary"
                        size="sm"
                        text={rows.length > 0 ? tTables('createCount', { count: rows.length }) : tTables('create')}
                        disabled={rows.length === 0 || rows.length > room}
                        onClick={() => {
                            onCreate(rows);
                            setChosen(new Set());
                        }}
                        data-testid="electrical-tables-create"
                    />
                    {rows.length > room && <p className="text-xs text-content-error">{tTables('noRoom', { room })}</p>}
                </div>
            )}
            {printHref && (
                <Link href={printHref} className="block text-xs text-content-emphasis underline" data-testid="electrical-print-link">
                    {tTables('print')}
                </Link>
            )}
            {pack && <ElectricalPackPanel pageId={pack.pageId} printHref={pack.printHref} />}
        </div>
    );
}
