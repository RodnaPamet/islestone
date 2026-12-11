/**
 * Acts that only a signed-in person may perform.
 *
 * A tenant API key (sub-phase 5.2) builds a context whose `userId` is the
 * person who created the key, and an agent run (Phase 6) carries the
 * requester's `userId` beside its agent. Both are right for reading and
 * writing tenant data under that person's authority. They are wrong for acts
 * that change the person themselves or speak in their name: their second
 * factor, their sessions, a review response, a time entry, a check result.
 * Jobs, the workspace's system user and an automation rule's execution
 * (sub-phase 5.1a, owner decision 617) are nobody's own act either.
 *
 * One predicate, `actsAsPerson`, says who is a person (5.1a, the map's rule
 * 2). Every person-only rule asks it, under whatever name its module gives
 * it; `tests/guards/person-only-predicate.test.ts` lists the callers and
 * refuses another spelling.
 */
import { forbidden } from '@/lib/errors/types';
import { isTenantSystemUserId } from '@/lib/tenant-system-user';
import type { RequestContext } from '../types';

export const NOT_A_PERSON = 'NOT_A_PERSON' as const;

/** The context fields the predicate reads. */
export type PersonCheckContext = Pick<RequestContext, 'apiKeyId' | 'actorType' | 'automation'> & { userId?: string };

/**
 * Is the caller a person acting as themselves? Not an API key or an agent
 * (`apiKeyId`), not the workspace's system user, `actorType` unset or `USER`
 * (never a job or an automation), and no automation mark on the context. Phase
 * 6 adds the agent term (`|| ctx.agentId`) when `RequestContext` gains it.
 */
export function actsAsPerson(ctx: PersonCheckContext): boolean {
    if (ctx.apiKeyId) return false;
    if (ctx.automation) return false;
    if (ctx.actorType !== undefined && ctx.actorType !== 'USER') return false;
    if (ctx.userId && isTenantSystemUserId(ctx.userId)) return false;
    return true;
}

/** Refuse any caller that is not a person acting as themselves, on `what`. */
export function assertActingAsPerson(ctx: RequestContext, what: string): void {
    if (!actsAsPerson(ctx)) {
        throw forbidden(`${what} is done by the signed-in person, not by an API key, an agent or an automation.`, {
            reason: NOT_A_PERSON,
        });
    }
}
