/**
 * Oversized uploads at the tus layer (Hardening H4, "Upload tests: …
 * oversized files"; docs/porting/maps/H4.md, line 5; docs/porting/maps/4.4.md,
 * "H4 and 4.4"; owner decision 453).
 *
 * `attachments-api.test.ts` holds the reservation (`startUpload`: 413
 * `FILE_TOO_LARGE` past the per-file limit, `FILE_LIMIT_REACHED` past the
 * workspace's) and the file check holds the staged bytes to the reserved
 * count. What neither drives is the tus server itself, which takes the bytes:
 * here the real `@tus/server` behind `handleTusCreation` / `handleTusRequest`,
 * on a temporary staging directory, with the deployment's ceiling lowered to
 * 1,000 bytes:
 *
 *   - a creation that declares more than the ceiling is refused, 413, and
 *     stages nothing;
 *   - a PATCH that sends more bytes than its upload declared is refused, 413,
 *     the staged file never holds more than the declared length, and the
 *     finish (which binds the attachment) never runs;
 *   - a PATCH of exactly the declared length finishes once.
 */
import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { handleTusCreation, handleTusRequest, resetTusServerForTests } from '@/lib/files/tus';

const TUS = { 'tus-resumable': '1.0.0' };
const BASE = 'http://localhost/api/t/acme/uploads';

describe('the tus server refuses oversized uploads (H4)', () => {
    let dir = '';
    const saved = { staging: process.env.FILE_UPLOAD_STAGING_PATH, max: process.env.FILE_MAX_BYTES };
    let n = 0;
    const nextId = () => `cmh4upload${String((n += 1)).padStart(14, '0')}`;

    beforeAll(() => {
        dir = mkdtempSync(path.join(tmpdir(), 'h4-tus-'));
        process.env.FILE_UPLOAD_STAGING_PATH = dir;
        process.env.FILE_MAX_BYTES = '1000';
        resetTusServerForTests();
    });

    afterAll(() => {
        if (saved.staging === undefined) delete process.env.FILE_UPLOAD_STAGING_PATH;
        else process.env.FILE_UPLOAD_STAGING_PATH = saved.staging;
        if (saved.max === undefined) delete process.env.FILE_MAX_BYTES;
        else process.env.FILE_MAX_BYTES = saved.max;
        resetTusServerForTests();
        rmSync(dir, { recursive: true, force: true });
    });

    const create = (id: string, length: number) =>
        handleTusCreation(new Request(BASE, { method: 'POST', headers: { ...TUS, 'upload-length': String(length) } }), id, async () => undefined);

    const patch = (id: string, bytes: number, onFinish: () => Promise<void>) =>
        handleTusRequest(
            new Request(`${BASE}/${id}`, {
                method: 'PATCH',
                headers: { ...TUS, 'upload-offset': '0', 'content-type': 'application/offset+octet-stream' },
                body: Buffer.alloc(bytes, 0x61),
                duplex: 'half',
            } as RequestInit),
            onFinish,
        );

    it('refuses a creation past the ceiling and stages nothing', async () => {
        const id = nextId();
        const res = await create(id, 1_001);
        expect(res.status).toBe(413);
        expect(existsSync(path.join(dir, id))).toBe(false);
    });

    it('refuses a PATCH that sends more than the upload declared; the staged bytes stay within it and nothing finishes', async () => {
        const id = nextId();
        expect((await create(id, 10)).status).toBe(201);
        const finish = jest.fn(async () => undefined);
        const res = await patch(id, 20, finish);
        expect(res.status).toBe(413);
        expect(finish).not.toHaveBeenCalled();
        const staged = path.join(dir, id);
        expect(existsSync(staged) ? statSync(staged).size : 0).toBeLessThanOrEqual(10);
    });

    it('finishes a PATCH of exactly the declared length, once', async () => {
        const id = nextId();
        expect((await create(id, 10)).status).toBe(201);
        const finish = jest.fn(async () => undefined);
        const res = await patch(id, 10, finish);
        expect(res.status).toBe(204);
        expect(finish).toHaveBeenCalledTimes(1);
        expect(statSync(path.join(dir, id)).size).toBe(10);
    });
});
