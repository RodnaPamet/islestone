/**
 * The canvas kind against a real Postgres, as `app_user` (sub-phase 4.2a;
 * `docs/canvas.md`; `docs/porting/maps/4.2.md`, "The model (4.2a)" and
 * "Keys"; ADR 0016 §1; owner decisions 376 and 377):
 *
 *   - `Page.kind` and its migrations: TEXT for every page by default, a
 *     canvas made through the page's own create (`kind: 'CANVAS'`), the
 *     trigger `page_kind_immutable` refusing a change for every writer, the
 *     type's two values in order;
 *   - a canvas lives in the tree like any page (a page under a canvas, a
 *     canvas under a page) and its create is audited naming the kind;
 *   - no collaboration reaches a canvas until 4.2b: the token mint is a 409
 *     `CANVAS_NOT_EDITABLE_YET`, the server's re-check refuses it and the
 *     private write port answers nothing, while a text page still mints;
 *   - the data migration of decision 377: a stored role's `canvas` grants
 *     dropped, audited by count through the outbox, idempotent;
 *   - the `CANVAS` link type's check refuses to run over a stored one;
 *   - every write audited, and the chain verifies.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';

import { flushAuditOutbox } from '@/app-layer/jobs/audit-outbox-flush';
import type { RequestContext } from '@/app-layer/types';
import { createPage, getPage } from '@/app-layer/usecases/page';
import { createProject } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItem } from '@/app-layer/usecases/work-item';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { authorizeCollaboration, authorizeServerWrite, mintCollaborationToken } from '@/app-layer/usecases/page-collaboration';
import { verifyAuditChain } from '@/lib/audit';
import { getPermissionsForRole, parsePermissionsJson } from '@/lib/permissions';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `cnv${Date.now().toString(36)}`;

async function reasonOf(p: Promise<unknown>): Promise<string> {
    try {
        await p;
    } catch (err) {
        const e = err as { details?: { reason?: string }; status?: number; message?: string };
        return e.details?.reason ?? `${e.status ?? ''} ${e.message ?? ''}`.trim();
    }
    return 'no error';
}

/** A migration's SQL with its comment lines dropped. */
function migrationSql(migration: string): string {
    return fs
        .readFileSync(path.join(__dirname, '../../prisma/migrations', migration, 'migration.sql'), 'utf8')
        .split('\n')
        .filter((l) => !l.trim().startsWith('--'))
        .join('\n');
}

describeFn('the canvas kind', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let owner: RequestContext;
    let session = { userSessionId: '', sessionVersion: 0 };

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        const u = await prisma.user.create({ data: { email: `olive-${TAG}@example.test`, name: 'olive' } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role: 'OWNER' } });
        const sessionId = `olive${TAG}session`.replace(/[^A-Za-z0-9]/g, '');
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId, expiresAt: new Date(Date.now() + 3_600_000) } });
        session = { userSessionId: sessionId, sessionVersion: 0 };
        owner = makeRequestContext('OWNER', { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-olive` });
    });

    afterAll(async () => {
        await resetDatabase(prisma);
    });

    it('the type holds TEXT then CANVAS, and the column defaults to TEXT', async () => {
        const values = await prisma.$queryRaw<Array<{ v: string }>>`SELECT unnest(enum_range(NULL::"PageKind"))::text AS v`;
        expect(values.map((r) => r.v)).toEqual(['TEXT', 'CANVAS']);
        const col = await prisma.$queryRaw<Array<{ d: string; n: string }>>`
            SELECT column_default AS d, is_nullable AS n FROM information_schema.columns WHERE table_name = 'Page' AND column_name = 'kind'`;
        expect(col).toEqual([{ d: "'TEXT'::\"PageKind\"", n: 'NO' }]);
    });

    it('creates a canvas through the page create, in the tree like any page, audited with its kind', async () => {
        const text = await createPage(owner, { projectId: null, title: 'Notes' });
        expect(text.kind).toBe('TEXT');
        const canvas = await createPage(owner, { projectId: null, parentId: text.id, title: 'Board', kind: 'CANVAS' });
        expect(canvas.kind).toBe('CANVAS');
        const under = await createPage(owner, { projectId: null, parentId: canvas.id, title: 'Under the board' });
        expect((await getPage(owner, under.id)).ancestors.map((a) => a.title)).toEqual(['Notes', 'Board']);
        expect((await getPage(owner, canvas.id)).page.kind).toBe('CANVAS');
        const entry = await prisma.auditLog.findFirstOrThrow({ where: { tenantId, action: 'PAGE_CREATED', entityId: canvas.id } });
        expect(entry.metadataJson).toMatchObject({ kind: 'CANVAS' });
        expect(entry.details).toMatch(/^Created canvas Board/);
    });

    it('page_kind_immutable refuses a change of kind for every writer, and lets other columns change', async () => {
        const canvas = await createPage(owner, { projectId: null, title: 'Fixed', kind: 'CANVAS' });
        await expect(prisma.page.update({ where: { id: canvas.id }, data: { kind: 'TEXT' } })).rejects.toThrow(/PAGE_KIND_IMMUTABLE/);
        await expect(prisma.$executeRaw`UPDATE "Page" SET "kind" = 'TEXT' WHERE "id" = ${canvas.id}`).rejects.toThrow(/PAGE_KIND_IMMUTABLE/);
        await prisma.page.update({ where: { id: canvas.id }, data: { title: 'Fixed still' } });
        expect((await prisma.page.findUniqueOrThrow({ where: { id: canvas.id } })).kind).toBe('CANVAS');
    });

    it('no collaboration reaches a canvas yet; a text page still mints', async () => {
        const canvas = await createPage(owner, { projectId: null, title: 'Quiet', kind: 'CANVAS' });
        const text = await createPage(owner, { projectId: null, title: 'Loud' });
        expect(await reasonOf(mintCollaborationToken(owner, canvas.id, session))).toBe('CANVAS_NOT_EDITABLE_YET');
        expect((await mintCollaborationToken(owner, text.id, session)).access).toBe('write');
        const claims = { tenantId, userId: owner.userId, userSessionId: session.userSessionId, sessionVersion: 0, access: 'write' as const, issuedAt: Date.now() };
        expect(await authorizeCollaboration({ ...claims, pageId: canvas.id })).toEqual({ ok: false, reason: 'PAGE' });
        expect(await authorizeCollaboration({ ...claims, pageId: text.id })).toMatchObject({ ok: true, access: 'write' });
        expect(await authorizeServerWrite({ tenantId, userId: owner.userId, pageId: canvas.id })).toBeNull();
        expect(await authorizeServerWrite({ tenantId, userId: owner.userId, pageId: text.id })).not.toBeNull();
    });

    it("the data migration of decision 377 drops a stored role's canvas grants, audited by count, and runs twice the same", async () => {
        const blob = { ...getPermissionsForRole('MEMBER'), canvas: { view: true, edit: true } } as Record<string, unknown>;
        const role = await prisma.tenantCustomRole.create({ data: { tenantId, name: `canvas role ${TAG}`, baseRole: 'MEMBER', grantsJson: blob as object } });
        const untouched = await prisma.tenantCustomRole.create({
            data: { tenantId, name: `plain role ${TAG}`, baseRole: 'VIEWER', grantsJson: getPermissionsForRole('VIEWER') as object },
        });
        const before = (await prisma.tenantCustomRole.findUniqueOrThrow({ where: { id: untouched.id } })).updatedAt;
        // One statement (a CTE ending in the outbox insert).
        const statements = [migrationSql('20270103120200_canvas_permission_domain').trim()];
        expect(statements[0]).toMatch(/^WITH rewritten AS \(/);
        for (const statement of statements) await prisma.$executeRawUnsafe(statement);
        const grants = (await prisma.tenantCustomRole.findUniqueOrThrow({ where: { id: role.id } })).grantsJson as Record<string, unknown>;
        expect(grants.canvas).toBeUndefined();
        expect(grants.pages).toEqual(blob.pages);
        expect(Object.keys(parsePermissionsJson(grants, 'MEMBER'))).not.toContain('canvas');
        expect((await prisma.tenantCustomRole.findUniqueOrThrow({ where: { id: untouched.id } })).updatedAt).toEqual(before);
        const queued = await prisma.auditOutbox.findMany({ where: { tenantId, action: 'CUSTOM_ROLES_CANVAS_GRANTS_DROPPED' } });
        expect(queued).toHaveLength(1);
        expect((queued[0]!.payloadJson as { detailsJson: { rolesRewritten: number } }).detailsJson.rolesRewritten).toBe(1);
        await flushAuditOutbox({ tenantId });
        const entry = await prisma.auditLog.findFirstOrThrow({ where: { tenantId, action: 'CUSTOM_ROLES_CANVAS_GRANTS_DROPPED' } });
        expect(entry.detailsJson).toMatchObject({ category: 'custom', domain: 'canvas', rolesRewritten: 1, replayedFromOutbox: true });
        for (const statement of statements) await prisma.$executeRawUnsafe(statement);
        expect(await prisma.auditOutbox.count({ where: { tenantId, action: 'CUSTOM_ROLES_CANVAS_GRANTS_DROPPED' } })).toBe(1);
    });

    it('the CANVAS link check refuses to run over a stored CANVAS link', async () => {
        const check = /DO \$chk\$[\s\S]*?\$chk\$;/.exec(migrationSql('20270103120100_page_kind'))?.[0];
        expect(check).toMatch(/CANVAS_LINK_STORED/);
        // Nothing stored: it passes.
        await prisma.$executeRawUnsafe(check!);
        const teamId = (await createTeam(owner, { name: 'Core' })).id;
        const projectId = (await createProject(owner, { teamId, name: 'Canvas links', keyPrefix: 'CNV' })).id;
        const typeId = (await listWorkItemTypes(owner))[0]!.id;
        const item = await createWorkItem(owner, { projectId, typeId, title: 'Linked' });
        // The usecase refuses a CANVAS link, which is the point; a raw row in
        // a transaction that rolls back stands for one written before 4.2a.
        await expect(
            prisma.$transaction(async (tx) => {
                await tx.$executeRaw`INSERT INTO "WorkItemLink" ("id", "tenantId", "workItemId", "type", "location", "createdByUserId")
                    VALUES (${`lnk${TAG}`}, ${tenantId}, ${item.id}, 'CANVAS', 'https://example.test', ${owner.userId})`;
                await tx.$executeRawUnsafe(check!);
            }),
        ).rejects.toThrow(/CANVAS_LINK_STORED/);
        expect(await prisma.workItemLink.count({ where: { tenantId, type: 'CANVAS' } })).toBe(0);
    });

    it('every write was audited and the chain verifies', async () => {
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });
});
