/**
 * Request schemas for Settings → Files (sub-phase 4.4a; owner decision 453).
 * `.strict()`; byte limits are whole numbers or `null` ("the deployment's
 * ceiling"); the usecase holds each at or below the ceiling read at write
 * time (400 `FILE_LIMIT_ABOVE_CEILING` and friends).
 */
import { z } from 'zod';

const Bytes = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const FileSettingsSchema = z
    .object({
        maxFileBytes: Bytes.nullable(),
        maxWorkspaceBytes: Bytes.nullable(),
        attachmentsOn: z.boolean(),
        intakeEmailAttachments: z.boolean(),
    })
    .strict();

export type FileSettingsInput = z.infer<typeof FileSettingsSchema>;
