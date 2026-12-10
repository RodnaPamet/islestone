/**
 * The scanner a deployment uses (sub-phase 4.4a; owner decision 450): clamd
 * at `CLAMAV_HOST`, or, only beside NEXT_TEST_MODE=1, the in-process stand-in
 * (`FILE_CHECK_FAKE_SCANNER=1`). `null` when neither: a file then stays
 * PENDING and is retried, never marked clean (ADR 0017 "one mode, strict").
 */
import { ClamdScanner, parseClamdHost, type FileScanner } from './clamd';
import { FakeScanner } from './fake-scanner';
import { env } from '@/env';

export function resolveScanner(): FileScanner | null {
    if (env.NEXT_TEST_MODE === '1' && env.FILE_CHECK_FAKE_SCANNER === '1') return new FakeScanner();
    const target = parseClamdHost(env.CLAMAV_HOST);
    return target ? new ClamdScanner(target) : null;
}
