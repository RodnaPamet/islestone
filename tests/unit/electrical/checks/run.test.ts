/**
 * The electrical checks over a drawing (sub-phase 4.6c; `src/lib/electrical/checks/run.ts`;
 * owner decisions 404, 406 and 407): the connectivity rules, each
 * calculation's "Within limits", "Warning" and "Not checked" (naming what is
 * missing), the starter drawing's results, and a warning exactly when a
 * figure passes its limit.
 */
import fc from 'fast-check';

import { stringVocMax } from '@/lib/electrical/checks/calculations';
import { IEC_60364_5_52, ELECTRICAL_CHECKS, ELECTRICAL_CHECK_IDS, type ElectricalCheckId } from '@/lib/electrical/checks/catalogue';
import { runElectricalChecks, warnedShapes, type ElectricalChecksReport } from '@/lib/electrical/checks/run';
import { solarStarter } from '@/lib/electrical/starter';
import { BASIS, drawing, INVERTER, MODULE, type DrawingBuilder } from '../../../helpers/electrical-drawing';
import { assertFuzz } from '../../../helpers/fuzz';

const CABLE_DC = { lengthM: 20, crossSectionMm2: '4', material: 'Cu' };
const CABLE_AC = { lengthM: 2, crossSectionMm2: '6', material: 'Cu' };

/** Two strings on their own inputs of one inverter, its AC through a breaker and an RCD to a board and the grid. */
function filled(over: { pv?: Record<string, unknown>; inv?: Record<string, unknown>; rcd?: Record<string, unknown> | null } = {}): DrawingBuilder {
    const d = drawing()
        .symbol('shape:pv1', 'pv-string', { ...MODULE, modulesInSeries: 10, ...over.pv })
        .symbol('shape:pv2', 'pv-string', { ...MODULE, modulesInSeries: 10, ...over.pv })
        .symbol('shape:inv', 'inverter', { ...INVERTER, mpptInputs: 2, maxDcAcRatio: 1.7, ...over.inv })
        .symbol('shape:cb', 'breaker', { ratedCurrentA: 25 })
        .symbol('shape:db', 'distribution-board', { ways: 1, acSystem: 'AC1' })
        .symbol('shape:grid', 'grid-connection', { acSystem: 'AC1' })
        .wire('shape:w1', ['shape:pv1', 'dc'], ['shape:inv', 'mppt-1'], 'DC', CABLE_DC)
        .wire('shape:w2', ['shape:pv2', 'dc'], ['shape:inv', 'mppt-2'], 'DC', CABLE_DC)
        .wire('shape:w3', ['shape:inv', 'ac'], ['shape:cb', 'a'], 'AC1', CABLE_AC);
    if (over.rcd === null) {
        d.wire('shape:w5', ['shape:cb', 'b'], ['shape:db', 'in'], 'AC1', CABLE_AC);
    } else {
        d.symbol('shape:rcd', 'rcd', { rcdType: 'A', ...over.rcd })
            .wire('shape:w4', ['shape:cb', 'b'], ['shape:rcd', 'a'], 'AC1', CABLE_AC)
            .wire('shape:w5', ['shape:rcd', 'b'], ['shape:db', 'in'], 'AC1', CABLE_AC);
    }
    return d.wire('shape:w6', ['shape:db', 'way-1'], ['shape:grid', 'supply'], 'AC1', { ...CABLE_AC, lengthM: 10 });
}

const of = (report: ElectricalChecksReport, check: ElectricalCheckId) => report.results.filter((r) => r.check === check);
const only = (report: ElectricalChecksReport, check: ElectricalCheckId) => {
    const found = of(report, check);
    expect(found).toHaveLength(1);
    return found[0]!;
};

describe('runElectricalChecks', () => {
    it('finds the solar starter whole: no connectivity warning, every calculation not checked for want of values', () => {
        let n = 0;
        const starter = solarStarter({ x: 0, y: 0 }, (kind) => `${kind}:${String((n += 1)).padStart(3, '0')}`);
        const report = runElectricalChecks(starter);
        expect(report.counts.warning).toBe(0);
        expect(report.counts.withinLimits).toBe(0);
        expect(report.counts.notChecked).toBeGreaterThan(0);
        for (const r of report.results) {
            expect(ELECTRICAL_CHECKS[r.check].group).toBe('calculation');
            expect(r.missing.length + (r.reason ? 1 : 0)).toBeGreaterThan(0);
        }
        const moduleVoltage = report.results.find((r) => r.check === 'stringVoltageModule')!;
        expect(moduleVoltage.missing).toEqual(['maxSystemVoltageV', 'minDesignTempC', 'tempCoeffVocPctPerK', 'vocV']);
        expect(Object.values(report.names).map((x) => x.designation)).toEqual(expect.arrayContaining(['PV1', 'INV1', 'W1']));
    });

    it('finds a filled design within limits throughout, with its figures', () => {
        const report = runElectricalChecks(filled().build(), BASIS);
        expect(report.counts).toEqual({ warning: 0, notChecked: 0, withinLimits: report.results.length });
        const checks = new Set(report.results.map((r) => r.check));
        for (const id of ['stringVoltageInverter', 'stringVoltageModule', 'mpptWindow', 'mpptShortCircuitCurrent', 'mpptOperatingCurrent', 'dcAcRatio', 'stringFuses', 'voltageDrop', 'breakerInverter', 'rcdType'] as const) {
            expect(checks.has(id)).toBe(true);
        }
        const voc = of(report, 'stringVoltageInverter')[0]!;
        expect(voc.figures).toEqual([{ name: 'vocMax', value: 406.26, unit: 'V' }]);
        expect(voc.limits).toEqual([{ name: 'maxDcVoltageV', value: 600, unit: 'V' }]);
        expect(only(report, 'dcAcRatio').figures).toEqual([{ name: 'ratio', value: 1.6 }]);
        const drop = report.results.find((r) => r.check === 'voltageDrop' && r.subjects[0] === 'shape:w1')!;
        expect(drop.figures).toEqual([{ name: 'voltageDrop', value: 0.94, unit: 'pct' }]);
        expect(drop.subjects).toEqual(['shape:w1', 'shape:pv1']);
        expect(warnedShapes(report.results).size).toBe(0);
    });

    it('warns when a string is too long for the inverter, and names what a design without a basis lacks', () => {
        const long = runElectricalChecks(filled({ pv: { modulesInSeries: 15 } }).build(), BASIS);
        const voc = of(long, 'stringVoltageInverter');
        expect(voc.map((r) => r.status)).toEqual(['warning', 'warning']);
        expect(voc[0]!.figures[0]!.value).toBeCloseTo(609.39, 2);
        expect(warnedShapes(long.results)).toEqual(new Set(['shape:pv1', 'shape:pv2', 'shape:inv']));

        const noBasis = runElectricalChecks(filled().build());
        for (const r of of(noBasis, 'stringVoltageInverter')) {
            expect(r.status).toBe('notChecked');
            expect(r.missing).toEqual(['minDesignTempC']);
        }
        for (const r of of(noBasis, 'voltageDrop')) expect(r.missing).toEqual([r.subjects[0] === 'shape:w1' || r.subjects[0] === 'shape:w2' ? 'voltageDropLimitDcPct' : 'voltageDropLimitAcPct']);
    });

    it('warns when the MPPT window, the input currents and the DC/AC ratio are passed', () => {
        const hot = runElectricalChecks(filled({ inv: { mpptMinV: 300, maxShortCircuitCurrentA: 16, maxInputCurrentA: 12, maxDcAcRatio: 1.5 } }).build(), BASIS);
        expect(of(hot, 'mpptWindow').map((r) => r.status)).toEqual(['warning', 'warning']);
        expect(of(hot, 'mpptShortCircuitCurrent').map((r) => r.status)).toEqual(['warning', 'warning']);
        expect(of(hot, 'mpptOperatingCurrent').map((r) => r.status)).toEqual(['warning', 'warning']);
        expect(only(hot, 'dcAcRatio').status).toBe('warning');
        // A start voltage above the window's floor raises it.
        const start = runElectricalChecks(filled({ inv: { startVoltageV: 280 } }).build(), BASIS);
        expect(of(start, 'mpptWindow')[0]!.status).toBe('warning');
        // No ratio the manufacturer allows: not checked, the ratio still shown.
        const noLimit = runElectricalChecks(filled({ inv: { maxDcAcRatio: undefined } }).build(), BASIS);
        const ratio = only(noLimit, 'dcAcRatio');
        expect(ratio).toMatchObject({ status: 'notChecked', missing: ['maxDcAcRatio'], figures: [{ name: 'ratio', value: 1.6 }] });
    });

    it('judges the AC side: the breaker against the inverter, the RCD type it asks for', () => {
        const small = runElectricalChecks(filled({ inv: { maxAcCurrentA: 30 } }).build(), BASIS);
        expect(only(small, 'breakerInverter').status).toBe('warning');
        const noRcd = runElectricalChecks(filled({ rcd: null }).build(), BASIS);
        expect(only(noRcd, 'rcdType')).toMatchObject({ status: 'warning', reason: 'noRcd', subjects: ['shape:inv'] });
        expect(only(runElectricalChecks(filled({ rcd: { rcdType: 'AC' } }).build(), BASIS), 'rcdType').status).toBe('warning');
        expect(only(runElectricalChecks(filled({ inv: { requiredRcdType: 'B' }, rcd: { rcdType: 'A' } }).build(), BASIS), 'rcdType').status).toBe('warning');
        expect(only(runElectricalChecks(filled({ inv: { requiredRcdType: 'B' }, rcd: { rcdType: 'B' } }).build(), BASIS), 'rcdType').status).toBe('withinLimits');
        expect(only(runElectricalChecks(filled({ inv: { requiredRcdType: 'none' }, rcd: null }).build(), BASIS), 'rcdType')).toMatchObject({ status: 'withinLimits', reason: 'noneRequired' });
        expect(only(runElectricalChecks(filled({ inv: { requiredRcdType: undefined } }).build(), BASIS), 'rcdType')).toMatchObject({ status: 'notChecked', missing: ['requiredRcdType'] });
        const noBreaker = runElectricalChecks(
            drawing().symbol('shape:inv', 'inverter', INVERTER).symbol('shape:grid', 'grid-connection', { acSystem: 'AC1' }).wire('shape:w', ['shape:inv', 'ac'], ['shape:grid', 'supply'], 'AC1').build(),
            BASIS,
        );
        expect(only(noBreaker, 'breakerInverter')).toMatchObject({ status: 'notChecked', missing: ['breaker'] });
    });

    it('needs string fuses past the reverse current a module takes, and judges the fuses drawn', () => {
        const strings = (fuse: Record<string, unknown> | null) => {
            const d = drawing().symbol('shape:inv', 'inverter', INVERTER).symbol('shape:cmb', 'combiner-box', { inputs: 3 });
            for (const i of [1, 2, 3]) {
                d.symbol(`shape:pv${i}`, 'pv-string', { ...MODULE, modulesInSeries: 10 });
                if (fuse) {
                    d.symbol(`shape:f${i}`, 'fuse', fuse)
                        .wire(`shape:a${i}`, [`shape:pv${i}`, 'dc'], [`shape:f${i}`, 'a'], 'DC')
                        .wire(`shape:b${i}`, [`shape:f${i}`, 'b'], ['shape:cmb', `in-${i}`], 'DC');
                } else {
                    d.wire(`shape:a${i}`, [`shape:pv${i}`, 'dc'], ['shape:cmb', `in-${i}`], 'DC');
                }
            }
            return runElectricalChecks(d.wire('shape:out', ['shape:cmb', 'out'], ['shape:inv', 'mppt-1'], 'DC').build(), BASIS);
        };
        const bare = only(strings(null), 'stringFuses');
        expect(bare).toMatchObject({ status: 'warning', reason: 'fusesNeeded', subjects: ['shape:inv', 'shape:pv1', 'shape:pv2', 'shape:pv3'] });
        expect(bare.figures).toEqual([{ name: 'reverseCurrent', value: 34, unit: 'A' }]);
        expect(only(strings({ ratedCurrentA: 20 }), 'stringFuses')).toMatchObject({ status: 'withinLimits', reason: 'fused' });
        expect(only(strings({ ratedCurrentA: 30 }), 'stringFuses')).toMatchObject({ status: 'warning', reason: 'fuseRating' });
        expect(only(strings({}), 'stringFuses')).toMatchObject({ status: 'notChecked', missing: ['ratedCurrentA'] });
        // Three strings on one input pass the input's short-circuit current: 1.25 × 3 × 13.6 = 51 A.
        expect(only(strings({ ratedCurrentA: 20 }), 'mpptShortCircuitCurrent').figures).toEqual([{ name: 'designCurrent', value: 51, unit: 'A' }]);
    });

    it("checks a DC surge protective device's continuous voltage against the strings it sees", () => {
        const spd = (ucpv: number) =>
            only(
                runElectricalChecks(
                    filled()
                        .symbol('shape:spd', 'spd', { maxContinuousVoltageV: ucpv })
                        .symbol('shape:pe', 'earth-electrode')
                        .wire('shape:s1', ['shape:spd', 'line'], ['shape:inv', 'mppt-1'], 'DC')
                        .wire('shape:s2', ['shape:spd', 'pe'], ['shape:pe', 'pe'], 'PE')
                        .build(),
                    BASIS,
                ),
                'spdVoltage',
            );
        expect(spd(1000)).toMatchObject({ status: 'withinLimits', subjects: ['shape:spd', 'shape:pv1'] });
        expect(spd(400).status).toBe('warning');
    });

    it('says why a voltage drop cannot be judged: a loose end, a load circuit, an optimiser', () => {
        const loose = runElectricalChecks(drawing().symbol('shape:pv', 'pv-string', MODULE).wire('shape:w', ['shape:pv', 'dc'], null, 'DC', CABLE_DC).build(), BASIS);
        expect(only(loose, 'voltageDrop')).toMatchObject({ status: 'notChecked', reason: 'looseEnd' });
        const offGrid = runElectricalChecks(
            drawing().symbol('shape:inv', 'inverter', INVERTER).symbol('shape:load', 'load', { acConnection: 'AC1' }).wire('shape:w', ['shape:inv', 'ac'], ['shape:load', 'ac'], 'AC1', CABLE_AC).build(),
            BASIS,
        );
        expect(only(offGrid, 'voltageDrop')).toMatchObject({ status: 'notChecked', reason: 'noSource' });
        const optimised = runElectricalChecks(
            drawing()
                .symbol('shape:pv', 'pv-module', MODULE)
                .symbol('shape:opt', 'optimiser')
                .symbol('shape:inv', 'inverter', INVERTER)
                .wire('shape:a', ['shape:pv', 'dc'], ['shape:opt', 'dc-in'], 'DC', CABLE_DC)
                .wire('shape:b', ['shape:opt', 'dc-out'], ['shape:inv', 'mppt-1'], 'DC', CABLE_DC)
                .build(),
            BASIS,
        );
        expect(of(optimised, 'voltageDrop').map((r) => r.reason)).toEqual(['optimiser', 'optimiser']);
        expect(only(optimised, 'stringVoltageInverter')).toMatchObject({ status: 'notChecked', reason: 'optimiser' });
        expect(ELECTRICAL_CHECKS.voltageDrop.basis).toEqual({ kind: 'standard', reference: IEC_60364_5_52 });
    });

    it('finds the connectivity faults', () => {
        const report = runElectricalChecks(
            drawing()
                .symbol('shape:alone', 'battery')
                .symbol('shape:cb', 'breaker')
                .symbol('shape:inv', 'inverter', { mpptInputs: 2, acConnection: 'AC1' })
                .symbol('shape:inv2', 'inverter', { acConnection: 'AC1' })
                .symbol('shape:pv1', 'pv-string', { ...MODULE, modulesInSeries: 10 })
                .symbol('shape:pv2', 'pv-string', { ...MODULE, modulesInSeries: 12, model: 'M410' })
                .symbol('shape:pv3', 'pv-string', { ...MODULE, modulesInSeries: 10 })
                .symbol('shape:pv4', 'pv-string', MODULE)
                .symbol('shape:pv5', 'pv-string', MODULE)
                // Two strings on one input, of different modules and lengths.
                .wire('shape:w1', ['shape:pv1', 'dc'], ['shape:inv', 'mppt-1'], 'DC')
                .wire('shape:w2', ['shape:pv2', 'dc'], ['shape:inv', 'mppt-1'], 'DC')
                // One string on two inputs.
                .wire('shape:w3', ['shape:pv3', 'dc'], ['shape:inv', 'mppt-2'], 'DC')
                .wire('shape:w4', ['shape:pv3', 'dc'], ['shape:inv2', 'mppt-1'], 'DC')
                // Two strings' outputs joined with no combiner box.
                .wire('shape:w5', ['shape:pv4', 'dc'], ['shape:pv5', 'dc'], 'DC')
                // A DC conductor on an AC terminal, and one end loose.
                .wire('shape:w6', ['shape:inv', 'ac'], ['shape:cb', 'a'], 'DC')
                .wire('shape:w7', ['shape:inv2', 'ac'], null, 'AC1')
                .build(),
        );
        const found = (check: ElectricalCheckId) => of(report, check).map((r) => ({ s: r.subjects, t: r.terminalId, r: r.reason }));
        expect(found('unconnectedSymbol')).toEqual([{ s: ['shape:alone'], t: undefined, r: undefined }]);
        expect(found('unconnectedTerminal')).toEqual([{ s: ['shape:cb'], t: 'b', r: undefined }]);
        expect(found('looseConductorEnd')).toEqual([{ s: ['shape:w7'], t: undefined, r: 'end' }]);
        expect(found('systemMismatch')).toEqual(
            expect.arrayContaining([
                { s: ['shape:w6', 'shape:inv'], t: 'ac', r: 'dcAc' },
                { s: ['shape:w6', 'shape:cb'], t: 'a', r: 'dcAc' },
            ]),
        );
        expect(found('outputsJoined')).toEqual([{ s: ['shape:pv4', 'shape:pv5'], t: undefined, r: undefined }]);
        expect(found('stringOnTwoInputs')).toEqual([{ s: ['shape:pv3', 'shape:inv', 'shape:inv2'], t: undefined, r: undefined }]);
        expect(found('mixedStringsOnInput')).toEqual([
            { s: ['shape:inv', 'shape:pv1', 'shape:pv2'], t: 'mppt-1', r: 'length' },
            { s: ['shape:inv', 'shape:pv1', 'shape:pv2'], t: 'mppt-1', r: 'model' },
        ]);
        // Warnings first, in the catalogue's order.
        const order = report.results.map((r) => [r.status, ELECTRICAL_CHECK_IDS.indexOf(r.check)] as const);
        const sorted = [...order].sort((a, b) => ['warning', 'notChecked', 'withinLimits'].indexOf(a[0]) - ['warning', 'notChecked', 'withinLimits'].indexOf(b[0]) || a[1] - b[1]);
        expect(order).toEqual(sorted);
    });

    it('lets a single-phase conductor take a three-phase terminal, never the reverse', () => {
        const run = (system: 'AC1' | 'AC3', terminal: 'AC1' | 'AC3') =>
            of(
                runElectricalChecks(
                    drawing()
                        .symbol('shape:a', 'breaker', { system: terminal })
                        .symbol('shape:b', 'breaker', { system: terminal })
                        .wire('shape:w', ['shape:a', 'b'], ['shape:b', 'a'], system)
                        .build(),
                ),
                'systemMismatch',
            );
        expect(run('AC1', 'AC3')).toEqual([]);
        expect(run('AC3', 'AC1').map((r) => r.reason)).toEqual(['threePhase', 'threePhase']);
    });

    it('warns on the string voltage exactly when Voc,max passes the limit, and names every value it lacks', () => {
        const fields = ['vocV', 'tempCoeffVocPctPerK', 'maxDcVoltageV', 'minDesignTempC'] as const;
        assertFuzz(
            fc.property(
                fc.integer({ min: 1, max: 30 }),
                fc.integer({ min: -40, max: 20 }),
                fc.integer({ min: 100, max: 1500 }),
                fc.subarray([...fields]),
                (ns, tMin, limit, dropped) => {
                    const pv: Record<string, unknown> = { ...MODULE, modulesInSeries: ns };
                    const inv: Record<string, unknown> = { ...INVERTER, maxDcVoltageV: limit };
                    const basis: Record<string, number> = { ...BASIS, minDesignTempC: tMin };
                    for (const f of dropped) {
                        delete pv[f];
                        delete inv[f];
                        delete basis[f];
                    }
                    const d = drawing().symbol('shape:pv', 'pv-string', pv).symbol('shape:inv', 'inverter', inv).wire('shape:w', ['shape:pv', 'dc'], ['shape:inv', 'mppt-1'], 'DC').build();
                    const r = only(runElectricalChecks(d, basis), 'stringVoltageInverter');
                    if (dropped.length > 0) {
                        expect(r.status).toBe('notChecked');
                        expect(r.missing).toEqual([...dropped].sort());
                    } else {
                        expect(r.status).toBe(stringVocMax(ns, MODULE.vocV, MODULE.tempCoeffVocPctPerK, tMin) > limit ? 'warning' : 'withinLimits');
                    }
                },
            ),
        );
    });

    it('names every check it reports in the catalogue, each with a basis', () => {
        for (const id of ELECTRICAL_CHECK_IDS) expect(['drawing', 'manufacturer', 'standard']).toContain(ELECTRICAL_CHECKS[id].basis.kind);
        for (const id of ELECTRICAL_CHECK_IDS) expect(ELECTRICAL_CHECKS[id].group === 'connectivity').toBe(ELECTRICAL_CHECKS[id].basis.kind === 'drawing');
    });
});
