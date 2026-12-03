/**
 * Run the scheduling engine on the JSON inputs read from stdin and print the
 * results as JSON, with the calendar day `todayIn` gives each (zone, instant)
 * pair (tests/unit/domain/schedule-timezones.test.ts runs it under several
 * `TZ` values, each in its own process, so the zone is set before any module
 * loads).
 */
import { readFileSync } from 'node:fs';

import { todayIn } from '../../src/app-layer/domain/schedule/calendar';
import { computeSchedule } from '../../src/app-layer/domain/schedule/engine';
import type { ScheduleInput } from '../../src/app-layer/domain/schedule/types';

const { inputs, instants } = JSON.parse(readFileSync(0, 'utf8')) as { inputs: ScheduleInput[]; instants: Array<[string, number]> };
process.stdout.write(
    JSON.stringify({
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        results: inputs.map((input) => computeSchedule(input)),
        days: instants.map(([zone, at]) => todayIn(zone, at)),
    }),
);
