/**
 * Request schemas for Settings → Electrical design (sub-phase 4.6a; owner
 * decision 411). `.strict()`.
 */
import { z } from 'zod';

export const ElectricalDesignSettingsSchema = z.object({ enabled: z.boolean() }).strict();

export type ElectricalDesignSettingsInput = z.infer<typeof ElectricalDesignSettingsSchema>;
