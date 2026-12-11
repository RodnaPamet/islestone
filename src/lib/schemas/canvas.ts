/**
 * Request schemas for work items on a canvas (sub-phase 4.2c; decision 393).
 * The usecase sanitises each title and checks the rest (the canvas, the
 * project, the type, the field set) as a create does.
 *
 * Written fresh for Islestone.
 */
import { z } from 'zod';

import { CANVAS_CREATE_ITEMS_MAX, CANVAS_ITEM_TITLE_MAX } from '@/lib/canvas/work-items';
import { shapeId } from '@/lib/canvas/schema';
import { BILL_OF_MATERIALS_LINE_KEY_PATTERN } from '@/lib/electrical/spec';
import { CustomFieldValuesInputSchema } from '@/lib/schemas/custom-field';
import { DateOnly, EstimateMinutesSchema, EstimatePointsSchema, WORK_ITEM_PRIORITIES } from '@/lib/schemas/work-item';

const Id = z.string().min(1).max(64);

/**
 * `POST /pages/:pageId/canvas/work-items`: the project, the type and the
 * fields every row shares, then one row per shape (its id and its title) or,
 * on an electrical design (4.6d, decision 409), per bill of materials line
 * (its key and its title). A symbol and a string table's row are shapes.
 */
export const CreateCanvasWorkItemsSchema = z
    .object({
        projectId: Id,
        typeId: Id,
        stateId: Id.optional(),
        priority: z.enum(WORK_ITEM_PRIORITIES).optional(),
        assigneeId: Id.nullish(),
        labelIds: z.array(Id).max(50).optional(),
        startDate: DateOnly.nullish(),
        dueDate: DateOnly.nullish(),
        customFields: CustomFieldValuesInputSchema.optional(),
        cycleId: Id.nullish(),
        milestoneId: Id.nullish(),
        goalId: Id.nullish(),
        estimatePoints: EstimatePointsSchema.nullish(),
        estimateMinutes: EstimateMinutesSchema.nullish(),
        waitingOnUserId: Id.nullish(),
        items: z
            .array(
                z.union([
                    z.object({ shapeId, title: z.string().max(CANVAS_ITEM_TITLE_MAX * 4) }).strict(),
                    z.object({ line: z.string().regex(BILL_OF_MATERIALS_LINE_KEY_PATTERN), title: z.string().max(CANVAS_ITEM_TITLE_MAX * 4) }).strict(),
                ]),
            )
            .min(1)
            .max(CANVAS_CREATE_ITEMS_MAX),
    })
    .strict();

export type CreateCanvasWorkItemsInput = z.infer<typeof CreateCanvasWorkItemsSchema>;
