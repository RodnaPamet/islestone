/**
 * Change notices end to end (sub-phase 4.3a; ADR 0005 §4 as amended; owner
 * decisions 424 to 428 and 437; docs/live-updates.md): real usecase writes
 * in a real Postgres, the collector's publish on a real Redis, the app's one
 * subscriber, and the hub's per-subscriber filter onto open streams.
 *
 *   - Two workspaces: a notice of workspace A never reaches a stream of B.
 *   - A guest's stream hears only its own bell (nothing of the items).
 *   - A rolled-back transaction publishes nothing; a job's write publishes.
 *   - An `access` notice (a member removed) ends that person's stream.
 *   - The batched re-check ends a stream whose sign-in session was revoked,
 *     and one whose permission set changed, and leaves the rest.
 *   - The per-person cap refuses the eleventh stream.
 *
 * It needs `REDIS_URL` (CI's Integration job runs a Redis service) and fails
 * closed without it, unless `ALLOW_REDIS_SKIP=1`, as `jobs-queue-roundtrip`
 * does. No new table, so nothing joins `ISOLATION_TESTED`.
 */
import type { PrismaClient, Role } from '@prisma/client';

import { buildTenantSystemJobContext } from '@/app-layer/context-system';
import {
    _resetChangeNoticeHubForTesting,
    attachChangeNoticeStream,
    recheckOpenStreams,
} from '@/app-layer/live/change-notice-hub';
import { createAssignmentNotification } from '@/app-layer/notifications/assignment';
import type { RequestContext } from '@/app-layer/types';
import { openChangeNoticeStream } from '@/app-layer/usecases/change-notice-stream';
import { createProject } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { removeTenantMember, updateTenantMemberRole } from '@/app-layer/usecases/tenant-admin';
import { createWorkItem, updateWorkItem } from '@/app-layer/usecases/work-item';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { runInTenantContext, runInTenantJobContext } from '@/lib/db-context';
import { itemNotices, recordNotice } from '@/lib/live/collector';
import type { ChangeNotice } from '@/lib/live/notice-schema';
import { _resetOpenNoticeStreamsForTesting, NOTICE_STREAM_CAPS, streamCapRefusal } from '@/lib/live/open-notice-streams';
import type { SseChannel } from '@/lib/live/sse-response';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const REDIS_URL = process.env.REDIS_URL;
if (!REDIS_URL && process.env.ALLOW_REDIS_SKIP !== '1') {
    throw new Error(
        '[change-notices] REDIS_URL is not set. This suite proves the change-notice stream against a real Redis; ' +
            'run `docker compose up -d` and set REDIS_URL, or set ALLOW_REDIS_SKIP=1 to skip it locally.',
    );
}

const describeFn = DB_AVAILABLE && REDIS_URL ? describe : describe.skip;
const TAG = `cn${Date.now().toString(36)}`;

class Channel implements SseChannel {
    readonly notices: ChangeNotice[] = [];
    closed = false;
    last: { event: string; data: string } | undefined;
    teardown: (() => void) | undefined;
    send(event: string | undefined, data: string) {
        if (!this.closed && event === 'notice') this.notices.push(JSON.parse(data) as ChangeNotice);
    }
    close(last?: { event: string; data: string }) {
        if (this.closed) return;
        this.closed = true;
        this.last = last;
        this.teardown?.();
    }
}

async function until(what: string, pred: () => boolean, timeoutMs = 5_000): Promise<void> {
    const start = Date.now();
    while (!pred()) {
        if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 20));
    }
}

/** Long enough for a notice that was going to arrive to have arrived (same Redis, same process). */
const settle = () => new Promise((r) => setTimeout(r, 300));

interface Person {
    ctx: RequestContext;
    membershipId: string;
    sessionId: string;
}

describeFn('change notices, end to end (real Postgres and Redis)', () => {
    let prisma: PrismaClient;
    const ws = {} as Record<'A' | 'B', { tenantId: string; projectId: string; typeId: string; owner: Person; people: Record<string, Person> }>;

    async function person(tenantId: string, slug: string, name: string, role: Role): Promise<Person> {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        const m = await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
        const sessionId = `${TAG}-${name}`;
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId, expiresAt: new Date(Date.now() + 3_600_000) } });
        return { ctx: makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: slug, requestId: `${TAG}-${name}` }), membershipId: m.id, sessionId };
    }

    function open(p: Person): Channel {
        const ch = new Channel();
        const holder = openChangeNoticeStream(p.ctx, { userSessionId: p.sessionId, sessionVersion: 0 });
        ch.teardown = attachChangeNoticeStream(p.ctx.tenantId, holder, ch);
        return ch;
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        _resetOpenNoticeStreamsForTesting();
        _resetChangeNoticeHubForTesting();
        for (const key of ['A', 'B'] as const) {
            const slug = `${TAG}${key.toLowerCase()}`;
            const tenantId = (await createTenantWithDek({ name: slug, slug })).id;
            const owner = await person(tenantId, slug, `owner${key}`, 'OWNER');
            const teamId = (await createTeam(owner.ctx, { name: 'Core' })).id;
            const typeId = (await listWorkItemTypes(owner.ctx))[0]!.id;
            const projectId = (await createProject(owner.ctx, { teamId, name: 'Platform', keyPrefix: `PL${key}` })).id;
            ws[key] = { tenantId, projectId, typeId, owner, people: {} };
            for (const [name, role] of [['member', 'MEMBER'], ['leaver', 'MEMBER'], ['guest', 'GUEST'], ['demoted', 'MEMBER']] as const) {
                ws[key].people[name] = await person(tenantId, slug, `${name}${key}`, role);
            }
        }
    });

    afterAll(async () => {
        _resetChangeNoticeHubForTesting();
        _resetOpenNoticeStreamsForTesting();
        await resetDatabase(prisma);
    });

    it('carries a write to the streams of its workspace that may read it, and to no other', async () => {
        const member = open(ws.A.people.member!);
        const guest = open(ws.A.people.guest!);
        const other = open(ws.B.people.member!);
        // The subscriber is up once a write's notice arrives: write until one does.
        let itemId = '';
        for (let i = 0; !member.notices.some((n) => n.kind === 'workItem' && n.id === itemId) && i < 25; i += 1) {
            itemId = (await createWorkItem(ws.A.owner.ctx, { projectId: ws.A.projectId, typeId: ws.A.typeId, title: `Probe ${i}` })).id;
            await settle();
        }
        const created = member.notices.find((n) => n.kind === 'workItem' && n.id === itemId);
        expect(created).toEqual({ kind: 'workItem', op: 'upsert', id: itemId, projectId: ws.A.projectId, version: expect.any(Number) });

        const before = (created as { version: number }).version;
        await updateWorkItem(ws.A.owner.ctx, itemId, { title: 'Renamed' }, before);
        await until('the edit', () => member.notices.some((n) => n.kind === 'workItem' && n.id === itemId && n.version > before));

        const inB = (await createWorkItem(ws.B.owner.ctx, { projectId: ws.B.projectId, typeId: ws.B.typeId, title: 'In B' })).id;
        await until("B's write", () => other.notices.some((n) => n.kind === 'workItem' && n.id === inB));
        await settle();

        // Nothing of A in B, nothing of B in A, and no item notice for the guest.
        expect(other.notices.filter((n) => 'id' in n && n.id === itemId)).toEqual([]);
        expect(member.notices.filter((n) => 'id' in n && n.id === inB)).toEqual([]);
        expect(guest.notices.filter((n) => n.kind !== 'notification' && n.kind !== 'access')).toEqual([]);
        // Every notice is content-free: no title travelled.
        expect(JSON.stringify(member.notices)).not.toMatch(/Renamed|Probe/);
        for (const ch of [member, guest, other]) ch.close();
    });

    it('publishes nothing for a rolled-back transaction, and a job publishes its writes', async () => {
        const member = open(ws.A.people.member!);
        const { id: rolledBack } = await createWorkItem(ws.A.owner.ctx, { projectId: ws.A.projectId, typeId: ws.A.typeId, title: 'Rolled back' });
        await until('the create', () => member.notices.some((n) => n.kind === 'workItem' && n.id === rolledBack));
        member.notices.length = 0;

        await expect(
            runInTenantContext(ws.A.owner.ctx, async (db) => {
                await db.workItem.updateMany({ where: { tenantId: ws.A.tenantId, id: rolledBack }, data: { version: { increment: 1 } } });
                recordNotice(db, ws.A.tenantId, ...itemNotices('upsert', [rolledBack], { projectId: ws.A.projectId }));
                throw new Error('roll back');
            }),
        ).rejects.toThrow('roll back');

        // A job's bell row, written as the workspace's system user, rings the
        // member's stream (decision 426: the worker's writes publish too).
        const sys = await buildTenantSystemJobContext({ tenantId: ws.A.tenantId, job: 'change-notices-test' });
        await runInTenantJobContext({ tenantId: ws.A.tenantId, source: 'change-notices-test', actorUserId: sys.userId }, (db) =>
            createAssignmentNotification(db, 'WORK_ITEM_ASSIGNED', {
                tenantId: ws.A.tenantId,
                assigneeUserId: ws.A.people.member!.ctx.userId,
                entityId: rolledBack,
                entityLabel: 'Rolled back',
                linkUrl: `/t/x/work-items/${rolledBack}`,
            }),
        );
        await until("the job's bell", () => member.notices.some((n) => n.kind === 'notification' && n.userId === ws.A.people.member!.ctx.userId));
        await settle();
        expect(member.notices.filter((n) => n.kind === 'workItem' && n.id === rolledBack)).toEqual([]);
        member.close();
    });

    it("an access notice ends that person's streams, and nobody else's", async () => {
        const leaver = open(ws.A.people.leaver!);
        const member = open(ws.A.people.member!);
        await removeTenantMember(ws.A.owner.ctx, { membershipId: ws.A.people.leaver!.membershipId });
        await until('the access notice', () => leaver.closed);
        expect(leaver.last).toEqual({ event: 'end', data: '{"reason":"access"}' });
        expect(member.closed).toBe(false);
        member.close();
    });

    it('the re-check ends a stream whose session was revoked or whose permissions changed, in one statement per workspace', async () => {
        const member = open(ws.B.people.member!);
        const revoked = open(ws.B.people.leaver!);
        const demoted = open(ws.B.people.demoted!);
        const elsewhere = open(ws.A.people.member!);
        await prisma.userSession.update({ where: { sessionId: ws.B.people.leaver!.sessionId }, data: { revokedAt: new Date() } });
        // Directly in the database: the role change's own access notice would end it first.
        await prisma.tenantMembership.update({ where: { id: ws.B.people.demoted!.membershipId }, data: { role: 'VIEWER' } });

        await expect(recheckOpenStreams()).resolves.toEqual({ checked: 4, ended: 2 });
        expect(revoked.last).toEqual({ event: 'end', data: '{"reason":"access"}' });
        expect(demoted.last).toEqual({ event: 'end', data: '{"reason":"access"}' });
        expect(member.closed).toBe(false);
        expect(elsewhere.closed).toBe(false);
        member.close();
        elsewhere.close();
    });

    it('a role change through the usecase ends the stream at once', async () => {
        const demoted = open(ws.A.people.demoted!);
        await updateTenantMemberRole(ws.A.owner.ctx, { membershipId: ws.A.people.demoted!.membershipId, role: 'VIEWER' });
        await until('the access notice', () => demoted.closed);
        expect(demoted.last).toEqual({ event: 'end', data: '{"reason":"access"}' });
    });

    it('refuses the eleventh stream of one person in one workspace', () => {
        const p = ws.A.people.guest!;
        const streams = Array.from({ length: NOTICE_STREAM_CAPS.perPerson }, () => open(p));
        expect(streamCapRefusal(p.ctx.tenantId, p.ctx.userId)).toBe('person');
        expect(streamCapRefusal(p.ctx.tenantId, ws.A.people.member!.ctx.userId)).toBeNull();
        streams[0]!.close();
        expect(streamCapRefusal(p.ctx.tenantId, p.ctx.userId)).toBeNull();
        for (const s of streams) s.close();
    });
});
