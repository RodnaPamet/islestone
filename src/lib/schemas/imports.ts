/**
 * The import routes' inputs (sub-phase 5.5a; docs/imports.md). The mapping's
 * own schema is `@/lib/import/csv-mapping` (`CsvMappingSchema`), shared with
 * the browser.
 *
 * Written fresh for Islestone.
 */
import { z } from 'zod';

const id = z.string().min(1).max(64);

export const ImportCsvUploadQuerySchema = z
    .object({
        name: z.string().max(200).default('import.csv'),
        previousImportId: id.optional(),
    })
    .strict();

export const ImportPeopleSchema = z
    .object({
        people: z
            .array(z.object({ sourceUserId: z.string().min(1).max(200), userId: id.nullable() }).strict())
            .max(5_000),
    })
    .strict();

export const ImportUndoSchema = z.object({ confirmation: z.string().max(20) }).strict();

export const ImportEntitiesQuerySchema = z
    .object({
        outcome: z.enum(['PLANNED_REFUSED', 'CREATED', 'UPDATED', 'RESTORED', 'UNCHANGED', 'KEPT_EDITED', 'SKIPPED', 'REFUSED', 'FAILED']),
        after: z.coerce.number().int().min(-1).max(2_000_000).optional(),
    })
    .strict();

export const ImportedChangesQuerySchema = z.object({ after: z.string().max(200).optional() }).strict();
