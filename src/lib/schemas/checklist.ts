/**
 * Request schemas for checklists (sub-phase 4.5a; docs/porting/maps/4.5.md).
 * They bound the request; the usecase sanitises every text and re-checks
 * every rule (`planChecklistVersion`), so a limit here is never the only one.
 */
import { z } from 'zod';

import {
    CHECKLIST_CHECKS_MAX,
    CHECKLIST_CHECK_TITLE_MAX,
    CHECKLIST_DESCRIPTION_MAX,
    CHECKLIST_GUIDANCE_MAX,
    CHECKLIST_KEY_MAX,
    CHECKLIST_NAME_MAX,
    CHECKLIST_SECTIONS_MAX,
    CHECKLIST_SECTION_TITLE_MAX,
} from '@/lib/checklists/types';

const Id = z.string().min(1).max(64);
const Key = z.string().min(1).max(CHECKLIST_KEY_MAX);
// Text is bounded twice its stored limit here: sanitising may shorten it.
const text = (max: number) => z.string().max(max * 2);

const CheckSchema = z
    .object({
        checkKey: Key.optional(),
        title: text(CHECKLIST_CHECK_TITLE_MAX),
        guidance: text(CHECKLIST_GUIDANCE_MAX).nullish(),
        evidenceRequired: z.boolean().optional(),
        failNeedsWorkItem: z.boolean().optional(),
        notApplicableAllowed: z.boolean().optional(),
        workItemTypeId: Id.nullish(),
    })
    .strict();

const SectionSchema = z
    .object({
        sectionKey: Key.optional(),
        title: text(CHECKLIST_SECTION_TITLE_MAX),
        signOffRequired: z.boolean().optional(),
        defaultSignerUserId: Id.nullish(),
        checks: z.array(CheckSchema).max(CHECKLIST_CHECKS_MAX),
    })
    .strict();

/** A create, or a new version (`PUT`, with `If-Match`): the whole checklist. */
export const ChecklistContentSchema = z
    .object({
        name: text(CHECKLIST_NAME_MAX),
        description: text(CHECKLIST_DESCRIPTION_MAX).nullish(),
        recipientListId: Id.nullish(),
        sections: z.array(SectionSchema).max(CHECKLIST_SECTIONS_MAX),
    })
    .strict()
    .refine((b) => b.sections.reduce((n, s) => n + s.checks.length, 0) <= CHECKLIST_CHECKS_MAX, `A checklist holds at most ${CHECKLIST_CHECKS_MAX} checks.`);

/** `GET /checklists`: the workspace's and every visible project's, or one project's (`projectId`), archived on request. */
export const ListChecklistsQuerySchema = z.object({
    projectId: Id.optional(),
    workspace: z.enum(['1']).optional(),
    includeArchived: z.enum(['1']).optional(),
});

export const ListProjectChecklistsQuerySchema = z.object({ includeArchived: z.enum(['1']).optional() });

export const ChecklistVersionNumberSchema = z.coerce.number().int().min(1).max(1_000_000);
