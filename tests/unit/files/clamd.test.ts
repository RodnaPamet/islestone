/**
 * The clamd client (sub-phase 4.4a; owner decisions 450 and 463). The parse
 * cases keep inflect-compliance's (`tests/unit/av-scan-scanner.test.ts` at
 * 5528464, copied and adapted: FOUND before OK, an OK-containing signature
 * name), and the stream is driven against a scripted clamd on a local socket.
 */
import net from 'node:net';

import { ClamdScanner, CLAMD_CHUNK_BYTES, engineOf, parseClamdHost, parseClamdReply, scanTimeoutMs } from '@/lib/files/clamd';
import { FakeScanner, eicarTestString } from '@/lib/files/fake-scanner';

describe('parseClamdReply', () => {
    it('reads FOUND as infected (inflect)', () => {
        expect(parseClamdReply('stream: Win.Trojan.TOKEN-9 FOUND\0')).toEqual({ kind: 'FOUND', signature: 'Win.Trojan.TOKEN-9' });
    });

    it('reads OK as clean (inflect)', () => {
        expect(parseClamdReply('stream: OK\0')).toEqual({ kind: 'CLEAN' });
    });

    it('reads anything else as an error, never clean (inflect)', () => {
        expect(parseClamdReply('UNKNOWN COMMAND').kind).toBe('ERROR');
        expect(parseClamdReply('').kind).toBe('ERROR');
    });

    it('checks FOUND before OK: a signature containing OK is infected', () => {
        expect(parseClamdReply('stream: JS.Cookie-Stealer-OK FOUND')).toEqual({ kind: 'FOUND', signature: 'JS.Cookie-Stealer-OK' });
        expect(parseClamdReply('stream: Win.Trojan.Broker FOUND').kind).toBe('FOUND');
        expect(parseClamdReply('stream: OK FOUND').kind).toBe('FOUND');
    });

    it('reads the scanner limit and encryption alerts as UNCHECKABLE (decision 463)', () => {
        expect(parseClamdReply('stream: Heuristics.Limits.Exceeded.MaxFileSize FOUND')).toMatchObject({ kind: 'UNCHECKABLE', reason: 'LIMITS' });
        expect(parseClamdReply('stream: Heuristics.Encrypted.Zip FOUND')).toMatchObject({ kind: 'UNCHECKABLE', reason: 'ENCRYPTED' });
        expect(parseClamdReply('INSTREAM size limit exceeded. ERROR')).toMatchObject({ kind: 'UNCHECKABLE', reason: 'LIMITS' });
    });
});

describe('clamd helpers', () => {
    it('names the engine and its database', () => {
        expect(engineOf('ClamAV 1.4.3/27850/Thu Dec  3 09:25:01 2026\0')).toBe('ClamAV 1.4.3/27850');
        expect(engineOf('garbage')).toBe('ClamAV');
    });

    it('grows the timeout with the byte count', () => {
        expect(scanTimeoutMs(0)).toBe(30_000);
        expect(scanTimeoutMs(100 * 1024 * 1024)).toBe(130_000);
    });

    it('parses host:port with the default port', () => {
        expect(parseClamdHost('islestone-clamav:3310')).toEqual({ host: 'islestone-clamav', port: 3310 });
        expect(parseClamdHost('localhost')).toEqual({ host: 'localhost', port: 3310 });
        expect(parseClamdHost(undefined)).toBeNull();
    });
});

/** A clamd that answers VERSION and INSTREAM from a script, recording the stream it was sent. */
function scriptedClamd(answer: (bytes: Buffer) => string): Promise<{ port: number; close: () => Promise<void>; chunks: number[] }> {
    const chunks: number[] = [];
    const server = net.createServer((socket) => {
        let buffer = Buffer.alloc(0);
        let streamed = Buffer.alloc(0);
        let mode: 'command' | 'stream' = 'command';
        socket.on('data', (data) => {
            buffer = Buffer.concat([buffer, data]);
            for (;;) {
                if (mode === 'command') {
                    const end = buffer.indexOf(0);
                    if (end < 0) return;
                    const cmd = buffer.subarray(0, end).toString();
                    buffer = buffer.subarray(end + 1);
                    if (cmd === 'zVERSION') return void socket.end('ClamAV 9.9.9/1/Thu Dec  3 09:25:01 2026\0');
                    if (cmd === 'zPING') return void socket.end('PONG\0');
                    if (cmd === 'zINSTREAM') { mode = 'stream'; continue; }
                    return void socket.end('UNKNOWN COMMAND\0');
                }
                if (buffer.length < 4) return;
                const size = buffer.readUInt32BE(0);
                if (size === 0) return void socket.end(answer(streamed) + '\0');
                if (buffer.length < 4 + size) return;
                chunks.push(size);
                streamed = Buffer.concat([streamed, buffer.subarray(4, 4 + size)]);
                buffer = buffer.subarray(4 + size);
            }
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const port = (server.address() as net.AddressInfo).port;
            resolve({ port, chunks, close: () => new Promise((r) => server.close(() => r())) });
        });
    });
}

async function* source(bytes: Buffer, piece = 300_000): AsyncIterable<Buffer> {
    for (let i = 0; i < bytes.length; i += piece) yield bytes.subarray(i, i + piece);
}

describe('ClamdScanner', () => {
    it('streams in chunks of at most 2 MB and names the engine', async () => {
        const clamd = await scriptedClamd((b) => (b.includes(Buffer.from('EICAR')) ? 'stream: Eicar-Test-Signature FOUND' : 'stream: OK'));
        try {
            const scanner = new ClamdScanner({ host: '127.0.0.1', port: clamd.port });
            const bytes = Buffer.alloc(5 * 1024 * 1024, 7);
            expect(await scanner.scan(source(bytes), bytes.length)).toEqual({ kind: 'CLEAN', engine: 'ClamAV 9.9.9/1' });
            expect(Math.max(...clamd.chunks)).toBeLessThanOrEqual(CLAMD_CHUNK_BYTES);
            expect(clamd.chunks.reduce((a, b) => a + b, 0)).toBe(bytes.length);
            const found = await scanner.scan(source(Buffer.from(eicarTestString())), 68);
            expect(found).toMatchObject({ kind: 'FOUND', signature: 'Eicar-Test-Signature' });
            expect(await scanner.ping()).toBe(true);
        } finally {
            await clamd.close();
        }
    });

    it('answers ERROR, never clean, when nothing listens', async () => {
        const scanner = new ClamdScanner({ host: '127.0.0.1', port: 1 });
        expect((await scanner.scan(source(Buffer.from('x')), 1)).kind).toBe('ERROR');
        expect(await scanner.ping()).toBe(false);
    });
});

describe('FakeScanner (NEXT_TEST_MODE only)', () => {
    it('finds the EICAR test string and nothing else', async () => {
        const fake = new FakeScanner();
        expect(await fake.scan(source(Buffer.from(`prefix ${eicarTestString()} suffix`)))).toMatchObject({ kind: 'FOUND' });
        expect(await fake.scan(source(Buffer.from("a clean file")))).toMatchObject({ kind: 'CLEAN' });
    });
});
