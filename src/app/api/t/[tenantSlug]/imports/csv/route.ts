/**
 * A CSV file to a new import (sub-phase 5.5a; owner decision 739, the map's
 * rule 22): the request's body is the file itself, at most 100 MB, written
 * once to the staging volume and read by the dry run, never stored, scanned
 * or served. `?name=` the file's name; `?previousImportId=` for "Import
 * again". `admin.manage`, a person only.
 *
 * Written fresh for Islestone.
 */
import type { NextRequest } from 'next/server';

import { createCsvImport } from '@/app-layer/usecases/import/work-import';
import { jsonResponse } from '@/lib/api-response';
import { badRequest } from '@/lib/errors/types';
import { withApiErrorHandling } from '@/lib/errors/api';
import { whenImportsOpen } from '@/lib/import/http';
import { ImportCsvUploadQuerySchema } from '@/lib/schemas/imports';
import { requirePermission } from '@/lib/security/permission-middleware';

async function* chunksOf(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
    const reader = body.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            if (value) yield value;
        }
    } finally {
        reader.releaseLock();
    }
}

export const POST = withApiErrorHandling(
    whenImportsOpen(
        requirePermission<{ tenantSlug: string }>('admin.manage', async (req: NextRequest, _args, ctx) => {
            const query = ImportCsvUploadQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
            if (!req.body)
                throw badRequest('Send the file as the request body.', {
                    reason: 'IMPORT_CSV_FILE_EMPTY',
                });
            const created = await createCsvImport(ctx, chunksOf(req.body), {
                fileName: query.name,
                previousImportId: query.previousImportId ?? null,
            });
            return jsonResponse(created, { status: 201 });
        }),
    ),
);
