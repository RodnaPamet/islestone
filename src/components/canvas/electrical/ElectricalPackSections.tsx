/**
 * An electrical design's documentation pack, printed (sub-phase 4.6g; owner
 * decision 408; the 4.6 map's "Outputs (decision 408)": "a print view
 * assembling system data, the SLD, the string table, the protection and
 * earthing details and the equipment list, with placeholders for what the
 * canvas does not hold"; `docs/electrical.md`, "The documentation pack and
 * its PDF").
 *
 * The print view opened as the pack (`?view=pack`): the two notices (the
 * pack's, saying what it is arranged after and that it declares no
 * conformity, and the checks' of decision 407), the title block, the system
 * data, the drawing (read-only, loaded on demand as 4.6d's print view loads
 * it; its underlays drawn by the browser from their files' checked preview
 * copies, an underlay whose file is not available with that copy left out of
 * the drawing and named under it, owner decision 593), the string table with its commissioning columns left to fill in, the
 * conversion and storage equipment, the protective devices, earthing and
 * bonding with the protective earth conductors, the grid connection and
 * metering, the equipment list, the canvas's files (its datasheets) and
 * what the pack does not hold. Read on the server from the stored projection
 * by the pure `electricalPackOf`, worded as the PDF is (`pack-words.ts`,
 * `table-words.ts`). No check result is printed.
 *
 * A server component. Written fresh for Islestone.
 */
import type { ReactNode } from 'react';
import { getTranslations } from 'next-intl/server';

import type { ElectricalPrintData } from '@/app-layer/usecases/page-version';
import type { CanvasRecord } from '@/lib/canvas/schema';
import { PACK_DEVICE_SECTION_IDS, type PackDeviceSection } from '@/lib/electrical/pack';
import { TITLE_BLOCK_FIELDS } from '@/lib/electrical/spec';
import { BILL_OF_MATERIALS_COLUMNS, billOfMaterialsExport, STRING_TABLE_COLUMNS, stringTableExport } from '@/lib/electrical/tables';
import { formatBytes } from '@/lib/format-bytes';
import type { TenantContextValue } from '@/lib/tenant-context-provider';
import type { ExportCell } from '@/lib/time/export';

import { ElectricalPrintDrawing } from './ElectricalPrintDrawing';
import { deviceRow, PACK_DEVICE_COLUMNS, PACK_UNDERLAY_COLUMNS, systemDataLines, underlayRow, underlaysNotDrawn } from './pack-words';
import { billOfMaterialsWords, cableText, formatTableNumber, stringTableWords, type ElectricalTranslator } from './table-words';

function cellText(cell: ExportCell): string {
    if (cell.kind === 'empty') return '';
    if (cell.kind === 'number') return formatTableNumber(cell.value);
    return cell.value;
}

const TH = 'border border-border-default px-1.5 py-1 text-left align-bottom font-semibold';
const TD = 'border border-border-default px-1.5 py-1 align-top';
const NOTE = 'text-xs text-content-muted';
const H2 = 'text-base font-semibold text-content-emphasis';

function Table({ headers, rows, testId }: { headers: readonly string[]; rows: ReadonlyArray<readonly string[]>; testId: string }) {
    return (
        <table className="w-full border-collapse text-xs" data-testid={testId}>
            <thead>
                <tr>
                    {headers.map((h, i) => (
                        <th key={i} scope="col" className={TH}>
                            {h}
                        </th>
                    ))}
                </tr>
            </thead>
            <tbody>
                {rows.map((row, r) => (
                    <tr key={r}>
                        {row.map((cell, i) => (
                            <td key={i} className={TD}>
                                {cell}
                            </td>
                        ))}
                    </tr>
                ))}
            </tbody>
        </table>
    );
}

function Section({ id, title, children, breakBefore = false }: { id: string; title: string; children: ReactNode; breakBefore?: boolean }) {
    return (
        <section aria-labelledby={id} className={`space-y-tight ${breakBefore ? 'print:break-before-page' : ''}`}>
            <h2 id={id} className={H2}>
                {title}
            </h2>
            {children}
        </section>
    );
}

export async function ElectricalPackSections({
    pageId,
    records,
    pack,
    readsItems,
    tenant,
}: {
    pageId: string;
    records: CanvasRecord[];
    pack: NonNullable<ElectricalPrintData['pack']>;
    readsItems: boolean;
    tenant: TenantContextValue;
}) {
    const tElectrical = await getTranslations('electrical');
    const t = tElectrical as unknown as ElectricalTranslator;
    const model = pack.model;
    // The drawing leaves out an underlay it does not draw (decision 593), so the browser never asks for a file it may not show.
    const notDrawn = new Set(pack.underlays.filter((l) => l.state !== 'drawn').map((l) => l.shapeId));
    const drawingRecords = notDrawn.size === 0 ? records : records.filter((r) => !notDrawn.has(r.id));
    const strings = stringTableExport(model.tables.stringTable, stringTableWords(t), { spreadsheet: false });
    const bill = billOfMaterialsExport(model.tables.billOfMaterials, billOfMaterialsWords(t), { spreadsheet: false });
    const deviceSection = (section: PackDeviceSection) => {
        const devices = model.devices[section];
        return (
            <Section key={section} id={`electrical-pack-${section}`} title={t(`pack.sections.${section}`)}>
                {devices.length === 0 ? (
                    <p className={NOTE}>{t('pack.devices.empty')}</p>
                ) : (
                    <Table headers={PACK_DEVICE_COLUMNS.map((c) => t(`pack.devices.columns.${c}`))} rows={devices.map((d) => deviceRow(t, d))} testId={`electrical-pack-${section}`} />
                )}
                {section === 'earthing' && (
                    <div className="space-y-tight">
                        <h3 className="text-sm font-semibold text-content-emphasis">{t('pack.earthingConductors.heading')}</h3>
                        {model.earthingConductors.length === 0 ? (
                            <p className={NOTE}>{t('pack.earthingConductors.empty')}</p>
                        ) : (
                            <Table
                                headers={[t('pack.earthingConductors.columns.designation'), t('pack.earthingConductors.columns.cable')]}
                                rows={model.earthingConductors.map((c) => [c.designation, cableText(t, c)])}
                                testId="electrical-pack-earthing-conductors"
                            />
                        )}
                    </div>
                )}
            </Section>
        );
    };
    return (
        <div className="space-y-section text-sm print:text-xs" data-testid="electrical-pack">
            <p className="text-base font-semibold text-content-default">{t('pack.heading')}</p>
            <p className="rounded-md border border-border-subtle bg-bg-subtle p-2 text-xs text-content-default" data-testid="electrical-pack-notice">
                {t('pack.notice')}
            </p>
            <p className="rounded-md border border-border-subtle bg-bg-subtle p-2 text-xs text-content-default">{t('checks.notice')}</p>
            <Section id="electrical-pack-title-block" title={t('titleBlock.heading')}>
                {model.tables.titleBlock ? (
                    <Table headers={[t('titleBlock.heading'), '']} rows={TITLE_BLOCK_FIELDS.map((f) => [t(`titleBlock.${f}`), model.tables.titleBlock?.[f] ?? ''])} testId="electrical-pack-title-block" />
                ) : (
                    <p className={NOTE}>{t('tables.printView.noTitleBlock')}</p>
                )}
            </Section>
            <Section id="electrical-pack-system" title={t('pack.sections.system')}>
                <dl className="grid grid-cols-[max-content_1fr] gap-x-default gap-y-tight text-xs" data-testid="electrical-pack-system">
                    {systemDataLines(t, model).map(([k, v]) => (
                        <div key={k} className="contents">
                            <dt className="font-semibold text-content-muted">{k}</dt>
                            <dd className="text-content-default">{v}</dd>
                        </div>
                    ))}
                </dl>
            </Section>
            <Section id="electrical-pack-drawing" title={t('tables.printView.drawing')} breakBefore>
                <ElectricalPrintDrawing tenant={tenant} records={drawingRecords} pageId={pageId} readsItems={readsItems} label={t('tables.printView.drawing')} />
                {pack.underlays.length > 0 && (
                    <div className="space-y-tight">
                        <h3 className="text-sm font-semibold text-content-emphasis">{t('pack.underlays.heading')}</h3>
                        <p className={NOTE}>{t('pack.underlays.intro')}</p>
                        <Table headers={PACK_UNDERLAY_COLUMNS.map((c) => t(`pack.underlays.columns.${c}`))} rows={pack.underlays.map((l, i) => underlayRow(t, i, l))} testId="electrical-pack-underlays" />
                    </div>
                )}
            </Section>
            <Section id="electrical-pack-strings" title={t('tables.strings.heading')} breakBefore>
                {strings.rows.length === 0 ? (
                    <p className={NOTE}>{t('tables.strings.empty')}</p>
                ) : (
                    <Table headers={STRING_TABLE_COLUMNS.map((_, i) => strings.header[i] ?? '')} rows={strings.rows.map((row) => row.map(cellText))} testId="electrical-pack-string-table" />
                )}
            </Section>
            {PACK_DEVICE_SECTION_IDS.map(deviceSection)}
            <Section id="electrical-pack-equipment" title={t('pack.sections.equipment')}>
                {model.tables.billOfMaterials.conductorMarginPct > 0 && <p className={NOTE}>{t('tables.bill.marginApplied', { margin: formatTableNumber(model.tables.billOfMaterials.conductorMarginPct) })}</p>}
                {bill.rows.length === 0 ? (
                    <p className={NOTE}>{t('tables.bill.empty')}</p>
                ) : (
                    <Table headers={BILL_OF_MATERIALS_COLUMNS.map((_, i) => bill.header[i] ?? '')} rows={bill.rows.map((row) => row.map(cellText))} testId="electrical-pack-bill" />
                )}
            </Section>
            <Section id="electrical-pack-datasheets" title={t('pack.sections.datasheets')}>
                <p className={NOTE}>{t('pack.datasheets.intro')}</p>
                {pack.datasheets.length === 0 ? (
                    <p className={NOTE}>{t('pack.datasheets.empty')}</p>
                ) : (
                    <Table
                        headers={[t('pack.datasheets.columns.name'), t('pack.datasheets.columns.size'), t('pack.datasheets.columns.state')]}
                        rows={pack.datasheets.map((d) => [d.name, formatBytes(d.bytes), t(`pack.datasheets.state.${d.state}`)])}
                        testId="electrical-pack-datasheets"
                    />
                )}
                {pack.datasheetsNotListed > 0 && <p className={NOTE}>{t('pack.datasheets.more', { count: pack.datasheetsNotListed })}</p>}
            </Section>
            <Section id="electrical-pack-missing" title={t('pack.sections.missing')}>
                <ul className="list-disc space-y-tight pl-5 text-xs" data-testid="electrical-pack-missing">
                    {(['mechanical', 'operation', 'tests', 'datasheets'] as const).map((key) => (
                        <li key={key}>{t(`pack.missing.${key}`)}</li>
                    ))}
                    {underlaysNotDrawn(pack.underlays) > 0 && <li>{t('pack.missing.underlays', { count: underlaysNotDrawn(pack.underlays) })}</li>}
                </ul>
            </Section>
        </div>
    );
}
