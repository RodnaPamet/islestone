/**
 * How the string table and the bill of materials are worded (sub-phase
 * 4.6d; owner decisions 408 and 409): their column headings, an input, a
 * fuse, a cable, a line's item and description, and the titles "Create work
 * items" proposes for a symbol, a string's row and a line. One module for
 * the side panel, the CSV the browser makes and the print view, so the three
 * say the same. Pure: the caller hands in its translator for `electrical`
 * (`useTranslations` in the browser, `getTranslations` on the server).
 *
 * Written fresh for Islestone.
 */
import {
    ELECTRICAL_FIELDS,
    type ElectricalFieldSpec,
    type ElectricalShapeProps,
    type ElectricalSymbolId,
} from '@/lib/electrical/spec';
import {
    BILL_OF_MATERIALS_COLUMNS,
    STRING_TABLE_COLUMNS,
    type BillOfMaterialsLine,
    type BillOfMaterialsWords,
    type StringTableCable,
    type StringTableRow,
    type StringTableWords,
} from '@/lib/electrical/tables';
import { optionKey } from '@/lib/electrical/equipment';
import { proposedTitle } from '@/lib/canvas/work-items';

/** A translator rooted at `electrical` (next-intl's, in either world). */
export interface ElectricalTranslator {
    (key: string, values?: Record<string, string | number>): string;
    has(key: string): boolean;
}

const NUMBER = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });
export const formatTableNumber = (n: number): string => NUMBER.format(n);

const join = (parts: ReadonlyArray<string | undefined | false>, sep = ' ') => parts.filter((p): p is string => typeof p === 'string' && p !== '').join(sep);

/** A value with its unit, or an option's name: what a rating line says. */
export function ratingText(t: ElectricalTranslator, name: string, value: number | string): string {
    const spec = ELECTRICAL_FIELDS[name as keyof typeof ELECTRICAL_FIELDS] as ElectricalFieldSpec | undefined;
    const label = t.has(`fields.${name}`) ? t(`fields.${name}`) : name;
    if (spec?.kind === 'number' && typeof value === 'number') {
        const unit = spec.unit === 'count' || spec.unit === 'ratio' ? '' : t.has(`units.${spec.unit}`) ? t(`units.${spec.unit}`) : spec.unit;
        return `${label} ${join([formatTableNumber(value), unit])}`;
    }
    const key = `options.${name}.${optionKey(String(value))}`;
    return `${label} ${t.has(key) ? t(key) : String(value)}`;
}

function symbolName(t: ElectricalTranslator, symbol: ElectricalSymbolId): string {
    return t(`symbols.${symbol}`);
}

/** A cable as one phrase: its designation, type, cores × cross-section, material and length. */
export function cableText(t: ElectricalTranslator, c: StringTableCable): string {
    const size = c.crossSectionMm2 ? `${c.cores !== undefined ? `${c.cores}×` : ''}${c.crossSectionMm2} ${t('units.mm2')}` : undefined;
    return join([c.designation, c.cableType, size, c.material, c.lengthM !== undefined ? `${formatTableNumber(c.lengthM)} ${t('units.m')}` : undefined]);
}

/** The string table's words. */
export function stringTableWords(t: ElectricalTranslator): StringTableWords {
    return {
        header: Object.fromEntries(STRING_TABLE_COLUMNS.map((c) => [c, t(`tables.strings.columns.${c}`)])) as StringTableWords['header'],
        input: (input) => {
            const n = /^mppt-(\d+)$/.exec(input.terminalId)?.[1];
            const which = n ? t('tables.strings.mppt', { n }) : t('tables.strings.pvInput');
            return join([input.designation || symbolName(t, input.symbol), which]);
        },
        fuse: (fuse) => join([fuse.designation, fuse.ratedCurrentA !== undefined ? `${formatTableNumber(fuse.ratedCurrentA)} ${t('units.A')}` : undefined]),
        cable: (cable) => cableText(t, cable),
        module: (row) => join([row.manufacturer, row.model]),
        layout: (layout) => t('tables.strings.layout', { name: layout.designation || t('tables.strings.unnamedLayout'), count: layout.modules }),
    };
}

/** The bill of materials' words. */
export function billOfMaterialsWords(t: ElectricalTranslator): BillOfMaterialsWords {
    return {
        header: Object.fromEntries(BILL_OF_MATERIALS_COLUMNS.map((c) => [c, t(`tables.bill.columns.${c}`)])) as BillOfMaterialsWords['header'],
        item: (line) => (line.kind === 'conductor' ? t('tables.bill.cable', { system: t(`options.system.${line.system}`) }) : symbolName(t, line.symbol)),
        description: (line) => {
            if (line.kind === 'conductor') {
                const size = line.crossSectionMm2 ? `${line.cores !== undefined ? `${line.cores}×` : ''}${line.crossSectionMm2} ${t('units.mm2')}` : undefined;
                return join([line.cableType, size, line.material]) || t('tables.bill.unspecified');
            }
            const product = join([line.manufacturer, line.model]);
            if (product) return product;
            return line.ratings.map((r) => ratingText(t, r.name, r.value)).join(', ') || t('tables.bill.unspecified');
        },
        unit: (line) => (line.kind === 'conductor' ? t('units.m') : t('tables.bill.pieces')),
        note: (line) =>
            line.kind === 'conductor'
                ? join([line.unmeasured > 0 ? t('tables.bill.unmeasured', { count: line.unmeasured }) : undefined], '; ')
                : join([line.uncounted > 0 ? t('tables.bill.uncounted', { count: line.uncounted }) : undefined], '; '),
    };
}

/** The title "Create work items" proposes for a symbol: install it, named by its designation and product. */
export function symbolItemTitle(t: ElectricalTranslator, props: ElectricalShapeProps): string {
    const product = join([typeof props.manufacturer === 'string' ? props.manufacturer : undefined, typeof props.model === 'string' ? props.model : undefined]);
    return proposedTitle(t('tables.titles.symbol', { name: join([props.designation, symbolName(t, props.symbol)]), product: product ? ` (${product})` : '' }));
}

/** The title proposed for a string's row: mount and connect it. */
export function stringItemTitle(t: ElectricalTranslator, row: StringTableRow): string {
    const modules = row.modulesInSeries !== undefined ? (row.stringsInParallel ?? 1) * row.modulesInSeries : undefined;
    return proposedTitle(t('tables.titles.string', { name: row.designation || symbolName(t, row.symbol), modules: modules !== undefined ? ` (${modules} × ${join([row.manufacturer, row.model]) || symbolName(t, 'pv-module')})` : '' }));
}

/** The title proposed for a line: supply it, its quantity and description. */
export function lineItemTitle(t: ElectricalTranslator, line: BillOfMaterialsLine): string {
    const words = billOfMaterialsWords(t);
    const quantity = line.kind === 'conductor' ? `${line.orderLengthM} ${t('units.m')}` : formatTableNumber(line.quantity);
    return proposedTitle(t('tables.titles.line', { quantity, item: words.item(line), description: words.description(line) }));
}
