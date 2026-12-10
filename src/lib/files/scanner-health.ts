/**
 * Is the scanner answering? (sub-phase 4.4b; docs/porting/maps/4.4.md,
 * "Deploy (4.4a)": production refuses new uploads without a scanner.)
 * `startUpload` asks before it reserves anything: a failed `PING`, cached for
 * 30 seconds, answers 503 `FILE_CHECKS_UNAVAILABLE`. `/api/readyz` never asks:
 * the app serves everything else without the scanner, and a failing scanner
 * stops new uploads and never serves an unchecked file.
 *
 * Written fresh for Islestone.
 */
import type { FileScanner } from './clamd';
import { resolveScanner } from './scanner';

export const SCANNER_PING_CACHE_MS = 30_000;

let cached: { at: number; ok: boolean } | null = null;

/** Whether the scanner answered its last `PING` (at most 30 seconds old). */
export async function scannerAnswers(scanner: FileScanner | null = resolveScanner(), now: number = Date.now()): Promise<boolean> {
    if (!scanner) return false;
    if (cached && now - cached.at < SCANNER_PING_CACHE_MS) return cached.ok;
    const ok = await scanner.ping().catch(() => false);
    cached = { at: now, ok };
    return ok;
}

/** Tests only: forget the cached answer. */
export function resetScannerHealthForTests(): void {
    cached = null;
}
