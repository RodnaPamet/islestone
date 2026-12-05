/**
 * The clamd client (sub-phase 4.4a; owner decision 450; ADR 0017 "check
 * before promote"): INSTREAM over TCP to `islestone-clamav:3310`, the reply
 * parsed FOUND before OK, the version and a PING for the upload route's
 * health (4.4b).
 *
 * Copied from inflect-compliance `src/lib/storage/av-scan.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (PROVENANCE.md):
 *   - one mode, strict: no `AV_SCAN_MODE`, no `disabled` CLEAN, no download
 *     gate here (4.4b's `assertServable` reads the row);
 *   - the bytes are STREAMED in 2 MB chunks from an async iterable, waiting on
 *     the socket's backpressure, instead of collected into one buffer;
 *   - the timeout grows with the byte count;
 *   - the reply parser is a pure function (`parseClamdReply`), kept FOUND
 *     before a whole-word OK at the end (inflect's fix), and tells the
 *     scanner's limit and encryption alerts (`Heuristics.Limits.Exceeded*`,
 *     `Heuristics.Encrypted.*`) and an `INSTREAM size limit exceeded` error
 *     from malware: those files could not be checked (decision 463);
 *   - the engine is `VERSION`'s answer, so a stored check names its database.
 *
 * Logs carry the outcome and byte counts, never a file's name or bytes.
 */
import net from 'node:net';

/** clamd's default port. */
export const CLAMD_DEFAULT_PORT = 3310;
/** INSTREAM's largest chunk: clamd's documented 2 MB. */
export const CLAMD_CHUNK_BYTES = 2 * 1024 * 1024;

/** What clamd said about a stream. */
export type ClamdReply =
    | { kind: 'CLEAN' }
    | { kind: 'FOUND'; signature: string }
    /** The scanner's limits or an encrypted archive: the file could not be checked (decision 463). */
    | { kind: 'UNCHECKABLE'; reason: 'LIMITS' | 'ENCRYPTED'; signature: string }
    | { kind: 'ERROR'; detail: string };

/** A check's answer, with the engine that gave it. */
export type ScanVerdict = (ClamdReply & { kind: 'CLEAN' | 'FOUND' | 'UNCHECKABLE'; engine: string }) | { kind: 'ERROR'; detail: string };

/** A malware scanner: clamd, or the in-process stand-in behind NEXT_TEST_MODE. */
export interface FileScanner {
    /** Scans the bytes, read once from `source`. Never throws: a failure is `ERROR`. */
    scan(source: AsyncIterable<Buffer>, byteCount: number): Promise<ScanVerdict>;
    /** Whether the scanner answers (`PING` → `PONG`). */
    ping(): Promise<boolean>;
}

/**
 * Parse clamd's INSTREAM reply. FOUND is tested FIRST, and OK is matched as a
 * whole word at the end of the reply rather than as a substring anywhere in
 * it: a signature whose name contains the letters OK (`JS.Cookie-Stealer`,
 * `Win.Trojan.Broker`) must never read as clean (inflect's fix).
 */
export function parseClamdReply(raw: string): ClamdReply {
    const cleaned = raw.replace(/\0/g, '').trim();
    if (/\bFOUND\s*$/.test(cleaned)) {
        const signature = /^stream:\s*(.+?)\s+FOUND\s*$/.exec(cleaned)?.[1] ?? 'unknown';
        if (/^Heuristics\.Limits\.Exceeded/.test(signature)) return { kind: 'UNCHECKABLE', reason: 'LIMITS', signature };
        if (/^Heuristics\.Encrypted\./.test(signature)) return { kind: 'UNCHECKABLE', reason: 'ENCRYPTED', signature };
        return { kind: 'FOUND', signature };
    }
    if (/^stream:\s*OK\s*$/.test(cleaned)) return { kind: 'CLEAN' };
    if (/INSTREAM size limit exceeded/i.test(cleaned)) {
        return { kind: 'UNCHECKABLE', reason: 'LIMITS', signature: 'INSTREAM size limit exceeded' };
    }
    return { kind: 'ERROR', detail: cleaned || 'empty response' };
}

/** `ClamAV 1.4.3/27850/Thu Dec  3 09:25:01 2026` → `ClamAV 1.4.3/27850`. */
export function engineOf(versionReply: string): string {
    const cleaned = versionReply.replace(/\0/g, '').trim();
    const match = /^(ClamAV [^/\s]+(?:\/\d+)?)/.exec(cleaned);
    return match?.[1] ?? 'ClamAV';
}

/** A scan's time limit: 30 seconds, and one more for every MB. */
export function scanTimeoutMs(byteCount: number): number {
    return 30_000 + Math.ceil(byteCount / (1024 * 1024)) * 1_000;
}

/** `host:port` → its parts; `null` for an empty value. */
export function parseClamdHost(raw: string | undefined): { host: string; port: number } | null {
    if (!raw) return null;
    const [host, port] = raw.split(':');
    if (!host) return null;
    const n = port ? Number.parseInt(port, 10) : CLAMD_DEFAULT_PORT;
    return { host, port: Number.isInteger(n) && n > 0 && n < 65536 ? n : CLAMD_DEFAULT_PORT };
}

/** One command and its whole reply (clamd closes the connection after a z-command). */
function command(target: { host: string; port: number }, text: string, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const socket = net.connect(target.port, target.host);
        let reply = '';
        socket.setTimeout(timeoutMs);
        socket.on('connect', () => socket.write(`z${text}\0`));
        socket.on('data', (data) => { reply += data.toString('utf8'); });
        socket.on('end', () => resolve(reply));
        socket.on('timeout', () => { socket.destroy(); reject(new Error(`clamd ${text} timed out`)); });
        socket.on('error', (err) => reject(err));
    });
}

export class ClamdScanner implements FileScanner {
    constructor(private readonly target: { host: string; port: number }) {}

    async ping(): Promise<boolean> {
        try {
            return (await command(this.target, 'PING', 5_000)).replace(/\0/g, '').trim() === 'PONG';
        } catch {
            return false;
        }
    }

    async version(): Promise<string> {
        return engineOf(await command(this.target, 'VERSION', 5_000));
    }

    async scan(source: AsyncIterable<Buffer>, byteCount: number): Promise<ScanVerdict> {
        let engine: string;
        try {
            engine = await this.version();
        } catch (err) {
            return { kind: 'ERROR', detail: `version: ${err instanceof Error ? err.message : String(err)}` };
        }
        let reply: string;
        try {
            reply = await this.instream(source, scanTimeoutMs(byteCount));
        } catch (err) {
            return { kind: 'ERROR', detail: err instanceof Error ? err.message : String(err) };
        }
        const parsed = parseClamdReply(reply);
        return parsed.kind === 'ERROR' ? parsed : { ...parsed, engine };
    }

    private instream(source: AsyncIterable<Buffer>, timeoutMs: number): Promise<string> {
        return new Promise((resolve, reject) => {
            const socket = net.connect(this.target.port, this.target.host);
            let reply = '';
            let settled = false;
            const fail = (err: Error) => {
                if (settled) return;
                settled = true;
                socket.destroy();
                // clamd answers a size limit and closes while bytes are still
                // being sent: the write then fails, but the answer is in.
                if (reply.trim() !== '') resolve(reply);
                else reject(err);
            };
            socket.setTimeout(timeoutMs);
            socket.on('timeout', () => fail(new Error('clamd scan timed out')));
            socket.on('error', (err) => fail(err));
            socket.on('data', (data) => { reply += data.toString('utf8'); });
            socket.on('end', () => {
                if (settled) return;
                settled = true;
                resolve(reply);
            });
            const write = (buf: Buffer) =>
                new Promise<void>((ok) => {
                    if (socket.write(buf)) ok();
                    else socket.once('drain', ok);
                });
            socket.on('connect', () => {
                void (async () => {
                    try {
                        await write(Buffer.from('zINSTREAM\0'));
                        for await (const chunk of source) {
                            for (let offset = 0; offset < chunk.length; offset += CLAMD_CHUNK_BYTES) {
                                if (settled) return;
                                const part = chunk.subarray(offset, Math.min(offset + CLAMD_CHUNK_BYTES, chunk.length));
                                const length = Buffer.alloc(4);
                                length.writeUInt32BE(part.length, 0);
                                await write(length);
                                await write(part);
                            }
                        }
                        // clamd may answer (a size limit) and close before the
                        // end marker; writing after that is harmless.
                        if (!settled) await write(Buffer.alloc(4, 0));
                    } catch (err) {
                        fail(err instanceof Error ? err : new Error(String(err)));
                    }
                })();
            });
        });
    }
}
