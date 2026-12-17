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

/** Connect a Jira Cloud site (5.5b, decision 720): the site's address, an Atlassian account's email and an API token. */
export const ConnectJiraSourceSchema = z
    .object({
        kind: z.literal('JIRA'),
        site: z.string().trim().min(1).max(300),
        email: z.string().trim().min(3).max(320).email(),
        token: z.string().trim().min(8).max(2_000),
        label: z.string().trim().max(100).nullable().optional(),
    })
    .strict();

/** A new Jira import (5.5b): a connected source, one of its projects and a JQL filter. */
export const CreateJiraImportSchema = z
    .object({
        sourceId: id,
        projectKey: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
        jql: z.string().max(2_000).nullable().optional(),
        previousImportId: id.nullable().optional(),
    })
    .strict();

/** "Start a dry run", or "Start a new dry run" (`fresh`: a Jira import reads its source again). */
export const ImportDryRunSchema = z.object({ fresh: z.boolean().optional() }).strict();
