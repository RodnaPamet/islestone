/**
 * Request bodies of the API key routes (sub-phase 5.2a; owner decisions 647
 * to 649). Names are sanitised and bounded again by the usecase; scopes are
 * checked against the closed list and the person's own keys there.
 */
import { z } from 'zod';

import { API_KEY_LIMITS } from '@/lib/api-keys/types';

const ExpiresOn = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'A date as YYYY-MM-DD.')
    .nullable()
    .optional();

export const CreateApiKeySchema = z
    .object({
        name: z.string().min(1).max(200),
        scopes: z.array(z.string().max(40)).min(1).max(10),
        projectIds: z.array(z.string().min(1).max(64)).min(1).max(API_KEY_LIMITS.projectsMax).nullable().optional(),
        expiresOn: ExpiresOn,
    })
    .strict();

export const ReplaceApiKeySchema = z.object({ expiresOn: ExpiresOn }).strict();

export type CreateApiKeyBody = z.infer<typeof CreateApiKeySchema>;
