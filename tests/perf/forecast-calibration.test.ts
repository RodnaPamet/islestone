/**
 * The forecast's calibration on the seeded database (sub-phase 3.6c;
 * Hardening H3; owner decision 325; docs/porting/maps/3.6.md, "Calibration"):
 * H3's back-test over every project of the 10k seed's workspace (the next
 * 10, 25 and 50 completions from every weekly origin, the history as it
 * stood then) holds the 85 % date between 80 and 90 % of the time over at
 * least 200 scorable origins. The band is the one `docs/analytics.md`
 * records; it is never widened to pass. The seed's record is synthetic and
 * non-stationary on purpose (`scripts/seed-scale/history.ts`), so the
 * back-test is not calibrated by construction.
 *
 * The band is held on the 10k seed only (owner decision 553, issue #166):
 * the 100k seed's projects finish 4 to 20 times as many items a day, so the
 * next 10 to 50 completions fall within a day or two and the percentiles'
 * dates tie with the actual day, which a day-level back-test counts as held
 * (`docs/analytics.md`, "Forecasting"). On any other shape the pooled rate is
 * printed and does not fail; the back-test's size and the percentiles' order
 * are held on every shape.
 */
import { backtestWorkspaceForecasts } from '@/app-layer/usecases/forecast-calibration';

import { directClient, loadPerfWorld, perfShape } from './perf-world';

/** Decision 553: the 80 to 90 % band is held on the 10k seed only. */
const BAND_HELD = perfShape() === '10k';

describe(`the forecast's calibration (PERF_SHAPE=${process.env.PERF_SHAPE || '10k'})`, () => {
    const title = BAND_HELD
        ? 'holds the 85 % date between 80 and 90 % of the time over at least 200 scorable origins'
        : 'prints the 85 % date\'s hit rate over at least 200 scorable origins (the band is held on the 10k seed only, decision 553)';
    it(title, async () => {
        const direct = directClient();
        try {
            const world = await loadPerfWorld(direct);
            const r = await backtestWorkspaceForecasts(world.ctx);
            const scorable = r.bySize.reduce((n, s) => n + s.scores.p85.scorable, 0);
            const held = r.bySize.reduce((n, s) => n + s.scores.p85.held, 0);
            for (const s of r.bySize) console.log(`next ${s.size}: 50 % ${s.scores.p50.held}/${s.scores.p50.scorable}, 85 % ${s.scores.p85.held}/${s.scores.p85.scorable}, 95 % ${s.scores.p95.held}/${s.scores.p95.scorable}`);
            expect(r.projects).toBeGreaterThan(0);
            expect(scorable).toBeGreaterThanOrEqual(200);
            console.log(`pooled 85 %: ${held}/${scorable} (${((100 * held) / scorable).toFixed(1)} %)${BAND_HELD ? '' : ', printed only: the band is held on the 10k seed (decision 553)'}`);
            if (BAND_HELD) {
                expect(held / scorable).toBeGreaterThanOrEqual(0.8);
                expect(held / scorable).toBeLessThanOrEqual(0.9);
            }
            // The percentiles are ordered: a later date holds at least as often.
            for (const s of r.bySize) {
                expect(s.scores.p50.held / s.scores.p50.scorable).toBeLessThanOrEqual(s.scores.p85.held / s.scores.p85.scorable);
                expect(s.scores.p85.held / s.scores.p85.scorable).toBeLessThanOrEqual(s.scores.p95.held / s.scores.p95.scorable);
            }
        } finally {
            await direct.$disconnect();
        }
    }, 300_000);
});
