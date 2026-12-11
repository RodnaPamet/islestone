/**
 * How the documentation pack is worded (sub-phase 4.6g; owner decision 408):
 * its system data's lines and a device's row. One module for the pack's
 * print view (on the server, `getTranslations`) and its PDF (in the worker,
 * `catalogueTranslator`), so the two say the same; both read the side
 * panel's own words for a value (`ratingText`) and a symbol's name. Pure.
 *
 * Written fresh for Islestone.
 */
import { PACK_PDF_UNDERLAYS_MAX, PACK_PDF_UNDERLAYS_READ_TOTAL_MAX_BYTES, type ElectricalPack, type PackDevice, type PackUnderlayLine } from '@/lib/electrical/pack';

import { formatTableNumber, ratingText, type ElectricalTranslator } from './table-words';

/** The system data's lines (`pack.ts`'s docblock): sums of the values typed, never a check. */
export function systemDataLines(t: ElectricalTranslator, pack: ElectricalPack): Array<[string, string]> {
    const s = pack.system;
    const none = t('pack.system.none');
    const modules = s.pvModules > 0 || s.pvModulesUncounted === 0 ? formatTableNumber(s.pvModules) : none;
    const moduleType = (m: ElectricalPack['system']['moduleTypes'][number]) =>
        [m.manufacturer, m.model].filter((v) => v !== undefined).join(' ') + (m.pmaxWp !== undefined ? ` (${formatTableNumber(m.pmaxWp)} ${t('units.Wp')})` : '') || t('tables.bill.unspecified');
    const partial = (yes: boolean) => (yes ? ` ${t('pack.system.partial')}` : '');
    return [
        [t('pack.system.modules'), s.pvModulesUncounted > 0 ? `${modules} (${t('pack.system.modulesUncounted', { count: s.pvModulesUncounted })})` : modules],
        [t('pack.system.moduleTypes'), s.moduleTypes.length === 0 ? none : s.moduleTypes.map(moduleType).join('; ')],
        [t('pack.system.strings'), formatTableNumber(s.strings)],
        [t('pack.system.peakPower'), s.dcPeakPowerWp === undefined ? t('tables.notComputed') : `${t('pack.system.kwp', { value: formatTableNumber(s.dcPeakPowerWp / 1000) })}${partial(s.dcPeakPowerPartial)}`],
        [t('pack.system.inverters'), formatTableNumber(s.inverters)],
        [t('pack.system.inverterPower'), s.inverterAcPowerKw === undefined ? t('tables.notComputed') : `${formatTableNumber(s.inverterAcPowerKw)} ${t('units.kW')}${partial(s.inverterAcPowerPartial)}`],
        [t('pack.system.batteries'), formatTableNumber(s.batteries)],
    ];
}

/** The device tables' columns, in order. */
export const PACK_DEVICE_COLUMNS = ['designation', 'item', 'product', 'location', 'values'] as const;

/** One device's row: its designation, its symbol's name, its product, location and every other value it carries. */
export function deviceRow(t: ElectricalTranslator, d: PackDevice): string[] {
    return [
        d.designation,
        t(`symbols.${d.symbol}`),
        [d.manufacturer, d.model].filter((v) => v !== undefined).join(' '),
        d.location ?? '',
        d.values.map((v) => ratingText(t, v.name, v.value)).join(', '),
    ];
}

/** The underlays table's columns, in order (decision 593): its number in drawing order, its file, whether it is drawn. */
export const PACK_UNDERLAY_COLUMNS = ['number', 'name', 'state'] as const;

/** Whether an underlay is drawn, or why not. */
export function underlayStateText(t: ElectricalTranslator, line: PackUnderlayLine): string {
    if (line.state === 'overLimit') return t('pack.underlays.state.overLimit', { max: PACK_PDF_UNDERLAYS_MAX, megabytes: PACK_PDF_UNDERLAYS_READ_TOTAL_MAX_BYTES / (1024 * 1024) });
    return t(`pack.underlays.state.${line.state}`);
}

/** One underlay's row: its number, its file's name (or that it names none of the canvas's files), whether it is drawn. */
export function underlayRow(t: ElectricalTranslator, index: number, line: PackUnderlayLine): string[] {
    return [formatTableNumber(index + 1), line.name ?? t('pack.underlays.noFile'), underlayStateText(t, line)];
}

/** How many underlays are not drawn. */
export function underlaysNotDrawn(lines: readonly PackUnderlayLine[]): number {
    return lines.filter((l) => l.state !== 'drawn').length;
}
