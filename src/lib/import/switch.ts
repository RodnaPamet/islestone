/**
 * The imports' switch (sub-phase 5.5a; docs/porting/maps/5.5.md, rule 1):
 * `IMPORTS` "1" opens them, "0" closes them; unset, closed in production and
 * open otherwise. Closed, every import route answers one 404 before its key
 * and no import job writes. 5.5b adds Jira's own switch, `IMPORT_JIRA`
 * (`isJiraImportOpen`), closed whenever `IMPORTS` is; 5.5c adds Linear's.
 *
 * Written fresh for Islestone.
 */
import { env } from '@/env';

export function isImportOpen(): boolean {
    if (env.IMPORTS === '1') return true;
    if (env.IMPORTS === '0') return false;
    return env.NODE_ENV !== 'production';
}

/**
 * Jira Cloud imports (sub-phase 5.5b): `IMPORT_JIRA` "1" opens them, "0"
 * closes them; unset, closed in production and open otherwise; always closed
 * while `IMPORTS` closes imports.
 */
export function isJiraImportOpen(): boolean {
    if (!isImportOpen()) return false;
    if (env.IMPORT_JIRA === '1') return true;
    if (env.IMPORT_JIRA === '0') return false;
    return env.NODE_ENV !== 'production';
}
