/**
 * The in-process scanner (sub-phase 4.4a; ADR 0017 "one mode, strict"):
 * development and E2E only, honoured only when NEXT_TEST_MODE=1 and
 * FILE_CHECK_FAKE_SCANNER=1, refused in production by `src/env.ts` and at
 * startup. It answers FOUND for the EICAR test string and CLEAN otherwise; it
 * is never a substitute for clamd anywhere real files are kept. Written fresh
 * for Islestone.
 */
import type { FileScanner, ScanVerdict } from './clamd';

/**
 * The EICAR anti-malware test string, assembled at run time so the literal is
 * in no file of the repository (a scanner on a checkout or an image layer
 * would otherwise flag the source).
 */
export function eicarTestString(): string {
    return ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE', '!$H+H*'].join('');
}

export class FakeScanner implements FileScanner {
    async ping(): Promise<boolean> {
        return true;
    }

    async scan(source: AsyncIterable<Buffer>): Promise<ScanVerdict> {
        const needle = Buffer.from(eicarTestString(), 'latin1');
        let tail = Buffer.alloc(0);
        let found = false;
        for await (const chunk of source) {
            const window = Buffer.concat([tail, chunk]);
            if (window.includes(needle)) found = true;
            tail = window.subarray(Math.max(0, window.length - needle.length + 1));
        }
        return found
            ? { kind: 'FOUND', signature: 'Eicar-Test-Signature', engine: 'fake-scanner' }
            : { kind: 'CLEAN', engine: 'fake-scanner' };
    }
}
