/**
 * Request schemas for Slack's internal routes (sub-phase 5.4a; ADR 0022).
 * Written fresh for Islestone.
 */
import { z } from 'zod';

const Id = z.string().regex(/^[a-z0-9]{20,40}$/, 'Not a valid id.');

/** `POST chat/identities/link`: which connected Slack workspace to sign in with. */
export const LinkChatAccountSchema = z.object({ connectionId: Id }).strict();

/** A path id, checked before it reaches a query. */
export function chatIdParam(raw: string): string {
    const parsed = Id.safeParse(raw);
    return parsed.success ? parsed.data : '';
}
