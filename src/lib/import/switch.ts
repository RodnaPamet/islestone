/**
 * The imports' switch (sub-phase 5.5a; docs/porting/maps/5.5.md, rule 1):
 * `IMPORTS` "1" opens them, "0" closes them; unset, closed in production and
 * open otherwise. Closed, every import route answers one 404 before its key
 * and no import job writes. 5.5b and 5.5c add the sources' own switches.
 *
 * Written fresh for Islestone.
 */
import { env } from '@/env';

export function isImportOpen(): boolean {
    if (env.IMPORTS === '1') return true;
    if (env.IMPORTS === '0') return false;
    return env.NODE_ENV !== 'production';
}
