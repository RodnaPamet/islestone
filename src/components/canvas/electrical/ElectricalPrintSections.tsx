/**
 * An electrical design's print view (sub-phase 4.6d; owner decision 408;
 * `docs/electrical.md`, "Tables, export and print"): the title block, the
 * drawing, the string table with its commissioning columns left to fill in,
 * and the bill of materials, each read on the server from the stored
 * projection by the pure functions the side panel runs
 * (`src/lib/electrical/tables.ts`) and worded as the panel and the CSV are
 * (`table-words.ts`). The browser prints it or saves it as PDF; there is no
 * server PDF here (the IEC 62446-1 pack is 4.6g's). No check result is
 * printed, so no check is presented as a verification (decision 407), and
 * the notice says what the tables are.
 *
 * A server component: the drawing alone is client code, loaded on demand.
 * Written fresh for Islestone.
 */
import { getTranslations } from 'next-intl/server';

import type { CanvasRecord } from '@/lib/canvas/schema';
import { TITLE_BLOCK_FIELDS } from '@/lib/electrical/spec';
import { BILL_OF_MATERIALS_COLUMNS, billOfMaterialsExport, STRING_TABLE_COLUMNS, stringTableExport, type ElectricalTables } from '@/lib/electrical/tables';
import type { TenantContextValue } from '@/lib/tenant-context-provider';
import type { ExportCell } from '@/lib/time/export';

import { ElectricalPrintDrawing } from './ElectricalPrintDrawing';
import { billOfMaterialsWords, formatTableNumber, stringTableWords, type ElectricalTranslator } from './table-words';

/** A cell as printed: its text as typed (a printed page is not a spreadsheet), a number formatted. */
function cellText(cell: ExportCell): string {
    if (cell.kind === 'empty') return '';
    if (cell.kind === 'number') return formatTableNumber(cell.value);
    return cell.value;
}

const TH = 'border border-border-default px-1.5 py-1 text-left align-bottom font-semibold';
const TD = 'border border-border-default px-1.5 py-1 align-top';

export async function ElectricalPrintSections({ pageId, records, tables, readsItems, tenant }: { pageId: string; records: CanvasRecord[]; tables: ElectricalTables; readsItems: boolean; tenant: TenantContextValue }) {
    const tElectrical = await getTranslations('electrical');
    const t = tElectrical as unknown as ElectricalTranslator;
    const tPrint = await getTranslations('electrical.tables.printView');
    const tBlock = await getTranslations('electrical.titleBlock');
    const tTables = await getTranslations('electrical.tables');
    const strings = stringTableExport(tables.stringTable, stringTableWords(t), { spreadsheet: false });
    const bill = billOfMaterialsExport(tables.billOfMaterials, billOfMaterialsWords(t), { spreadsheet: false });
    return (
        <div className="space-y-section text-sm print:text-xs" data-testid="electrical-print">
            <p className="rounded-md border border-border-subtle bg-bg-subtle p-2 text-xs text-content-default" data-testid="electrical-print-notice">
                {tPrint('notice')}
            </p>
            <section aria-labelledby="electrical-print-title-block" className="space-y-tight print:break-inside-avoid">
                <h2 id="electrical-print-title-block" className="text-base font-semibold text-content-emphasis">
                    {tBlock('heading')}
                </h2>
                {tables.titleBlock ? (
                    <table className="border-collapse" data-testid="electrical-print-title-block">
                        <tbody>
                            {TITLE_BLOCK_FIELDS.map((field) => (
                                <tr key={field}>
                                    <th scope="row" className={TH}>
                                        {tBlock(field)}
                                    </th>
                                    <td className={TD}>{tables.titleBlock?.[field] ?? ''}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                ) : (
                    <p className="text-xs text-content-muted">{tPrint('noTitleBlock')}</p>
                )}
            </section>
            <section aria-labelledby="electrical-print-drawing" className="space-y-tight">
                <h2 id="electrical-print-drawing" className="text-base font-semibold text-content-emphasis">
                    {tPrint('drawing')}
                </h2>
                <ElectricalPrintDrawing tenant={tenant} records={records} pageId={pageId} readsItems={readsItems} label={tPrint('drawing')} />
            </section>
            <section aria-labelledby="electrical-print-strings" className="space-y-tight print:break-before-page">
                <h2 id="electrical-print-strings" className="text-base font-semibold text-content-emphasis">
                    {tTables('strings.heading')}
                </h2>
                {strings.rows.length === 0 ? (
                    <p className="text-xs text-content-muted">{tTables('strings.empty')}</p>
                ) : (
                    <table className="w-full border-collapse text-xs" data-testid="electrical-print-string-table">
                        <thead>
                            <tr>
                                {STRING_TABLE_COLUMNS.map((c, i) => (
                                    <th key={c} scope="col" className={TH}>
                                        {strings.header[i]}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {strings.rows.map((row, r) => (
                                <tr key={tables.stringTable[r]?.id ?? r}>
                                    {row.map((cell, i) => (
                                        <td key={STRING_TABLE_COLUMNS[i]} className={TD}>
                                            {cellText(cell)}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>
            <section aria-labelledby="electrical-print-bill" className="space-y-tight">
                <h2 id="electrical-print-bill" className="text-base font-semibold text-content-emphasis">
                    {tTables('bill.heading')}
                </h2>
                {tables.billOfMaterials.conductorMarginPct > 0 && (
                    <p className="text-xs text-content-muted">{tTables('bill.marginApplied', { margin: formatTableNumber(tables.billOfMaterials.conductorMarginPct) })}</p>
                )}
                {bill.rows.length === 0 ? (
                    <p className="text-xs text-content-muted">{tTables('bill.empty')}</p>
                ) : (
                    <table className="w-full border-collapse text-xs" data-testid="electrical-print-bill">
                        <thead>
                            <tr>
                                {BILL_OF_MATERIALS_COLUMNS.map((c, i) => (
                                    <th key={c} scope="col" className={TH}>
                                        {bill.header[i]}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {bill.rows.map((row, r) => (
                                <tr key={tables.billOfMaterials.lines[r]?.key ?? r}>
                                    {row.map((cell, i) => (
                                        <td key={BILL_OF_MATERIALS_COLUMNS[i]} className={TD}>
                                            {cellText(cell)}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>
        </div>
    );
}
