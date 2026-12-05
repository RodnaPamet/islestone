/**
 * Canvas versions, restore and search against a real collaboration server and
 * a real Postgres (sub-phase 4.2d; `docs/canvas.md`, "Versions" and "Search";
 * ADR 0016 §5; owner decisions 395 and 396). The server runs in this process;
 * a live client is Hocuspocus's provider with the canvas binding over a
 * headless tldraw store, as in `canvas-collab.test.ts`.
 *
 *   - a save goes through the private port and records the canvas's
 *     projection and its Yjs state, both encrypted, named, with its creator
 *     and contributors; the versions read answers the records;
 *   - a restore records what the canvas held as a before-restore version
 *     (with its state), then writes the version's records over the live
 *     canvas in one transaction, which an open editor sees and the next store
 *     keeps; the audit names ids, never text;
 *   - the store path's quiet and hourly versions keep the state too;
 *   - the store writes the canvas's body search vector, and `searchPages`
 *     finds it by a shape's text;
 *   - the table: the state is in the write-once rule (the rotations' re-wrap
 *     of either column alone passes, anything else is refused);
 *   - a viewer reads a canvas's versions and neither saves nor restores.
 */
import type { PrismaClient } from '@prisma/client';
import * as Y from 'yjs';

import type { RequestContext } from '@/app-layer/types';
import { createPage } from '@/app-layer/usecases/page';
import { mintCollaborationToken, storeCanvasContent } from '@/app-layer/usecases/page-collaboration';
import { searchPages } from '@/app-layer/usecases/page-search';
import { getPageVersionContent, listPageVersions, restorePageVersion, savePageVersion } from '@/app-layer/usecases/page-version';
import { createCollabServer, type CollabServer } from '@/collab/server';
import { createInternalServer } from '@/collab/internal-server';
import { verifyAuditChain } from '@/lib/audit';
import { CANVAS_META_MAP, CANVAS_META_REVISION, CANVAS_RECORDS_MAP, CANVAS_SCHEMA_REVISION } from '@/lib/canvas/schema';
import { bindCanvas, type CanvasBinding, type CanvasRecordLike, type CanvasStoreLike } from '@/lib/canvas/yjs-binding';
import { pageDocumentName } from '@/lib/collab/token';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { ARROW, BINDING_END, BINDING_START, DOCUMENT, GEO, NOTE, PAGE, richText, TEXT } from '../fixtures/canvas/records';
import { headlessCanvasStore, type HeadlessCanvasStore } from '../helpers/canvas-store';
import { connectClient, waitFor, type CollabClient } from '../helpers/collab-client';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `cvv${Date.now().toString(36)}`;
const ORIGIN = 'http://app.canvas-versions.test';

interface CanvasClient extends CollabClient {
    store: HeadlessCanvasStore;
}

const put = (c: CanvasClient, ...records: ReadonlyArray<Record<string, unknown>>) => c.store.put(records as unknown as CanvasRecordLike[]);

/** A canvas document's encoded state holding these records at the current revision. */
function stateOf(...records: ReadonlyArray<{ id: string; [key: string]: unknown }>): Uint8Array {
    const doc = new Y.Doc();
    doc.transact(() => {
        const map = doc.getMap(CANVAS_RECORDS_MAP);
        for (const r of [DOCUMENT, PAGE, ...records]) map.set(r.id, r);
        doc.getMap(CANVAS_META_MAP).set(CANVAS_META_REVISION, CANVAS_SCHEMA_REVISION);
    });
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return state;
}

describeFn('canvas versions, restore and search (4.2d)', () => {
    let prisma: PrismaClient;
    let collab: CollabServer;
    let internal: ReturnType<typeof createInternalServer>;
    let url = '';
    let tenantId = '';
    const savedInternalUrl = process.env.COLLAB_INTERNAL_URL;
    const people: Record<string, { ctx: RequestContext; session: { userSessionId: string; sessionVersion: number } }> = {};
    const clients: CollabClient[] = [];
    const bindings: CanvasBinding[] = [];

    async function person(role: 'OWNER' | 'MEMBER' | 'VIEWER', name: string) {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
        const sessionId = `${name}${TAG}session`.replace(/[^A-Za-z0-9]/g, '');
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId, expiresAt: new Date(Date.now() + 3_600_000) } });
        const ctx = makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${name}` });
        people[name] = { ctx, session: { userSessionId: sessionId, sessionVersion: 0 } };
    }
    const ctx = (name: string) => people[name]!.ctx;

    async function canvasClient(name: string, pageId: string): Promise<CanvasClient> {
        const p = people[name]!;
        const client = connectClient({
            url,
            documentName: pageDocumentName(tenantId, pageId),
            token: async () => (await mintCollaborationToken(p.ctx, pageId, p.session)).token,
            origin: ORIGIN,
        });
        clients.push(client);
        await waitFor(() => client.provider.isSynced, `${name} synced`);
        const store = headlessCanvasStore();
        bindings.push(bindCanvas({ doc: client.doc, store: store as CanvasStoreLike, editable: true, onStatus: () => undefined }));
        return { ...client, store };
    }

    const storedIds = (pageId: string) =>
        runInTenantContext(ctx('olive'), async (db) => {
            const json = (await db.pageContent.findFirst({ where: { pageId }, select: { contentJson: true } }))?.contentJson;
            return json ? (JSON.parse(json) as { records: Array<{ id: string }> }).records.map((r) => r.id) : [];
        });
    const recordIds = (records: ReadonlyArray<{ id: string; typeName: string }> | undefined) => (records ?? []).filter((r) => r.typeName === 'shape' || r.typeName === 'binding').map((r) => r.id).sort();

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        await person('OWNER', 'olive');
        await person('MEMBER', 'max');
        await person('MEMBER', 'mia');
        await person('VIEWER', 'vic');
        collab = createCollabServer({ allowedOrigin: ORIGIN, port: 0, debounceMs: 50, maxDebounceMs: 300, sweepMs: 100 });
        await collab.server.listen();
        url = `ws://127.0.0.1:${collab.server.address.port}`;
        internal = createInternalServer(collab);
        await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
        const addr = internal.address();
        process.env.COLLAB_INTERNAL_URL = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    });

    afterEach(() => {
        for (const b of bindings.splice(0)) b.destroy();
        for (const c of clients.splice(0)) c.destroy();
    });

    afterAll(async () => {
        if (savedInternalUrl === undefined) delete process.env.COLLAB_INTERNAL_URL;
        else process.env.COLLAB_INTERNAL_URL = savedInternalUrl;
        await collab.stop();
        await new Promise<void>((r) => internal.close(() => r()));
        await resetDatabase(prisma);
    });

    it('a save records the projection and the state, encrypted, with its creator and contributors; the read answers the records', async () => {
        const page = await createPage(ctx('olive'), { projectId: null, title: 'Saved canvas', kind: 'CANVAS' });
        const a = await canvasClient('mia', page.id);
        put(a, NOTE, GEO);
        await waitFor(async () => (await storedIds(page.id)).includes(GEO.id), 'the first store');

        const saved = await savePageVersion(ctx('max'), page.id, { name: 'First board' });
        expect(saved.version).toMatchObject({ number: 1 });
        const list = await listPageVersions(ctx('vic'), page.id);
        expect(list.page.kind).toBe('CANVAS');
        expect(list.versions[0]).toMatchObject({ origin: 'SAVED', name: 'First board', createdByUserId: ctx('max').userId, contributorIds: [ctx('mia').userId] });
        expect(list.affordances).toEqual({ save: false, restore: false });
        expect(list.readsWorkItems).toBe(true);

        const content = await getPageVersionContent(ctx('vic'), page.id, saved.version!.id);
        expect(recordIds(content.canvas?.records)).toEqual([GEO.id, NOTE.id].sort());
        // The shapes' texts, as the export reads them.
        expect(content.markdown).toContain('A sticky');

        const [raw] = await prisma.$queryRaw<Array<{ state: string | null; contentJson: string }>>`
            SELECT "state", "contentJson" FROM "PageVersion" WHERE "id" = ${saved.version!.id}`;
        expect(raw!.state).toMatch(/^v\d+:/);
        expect(raw!.contentJson).toMatch(/^v\d+:/);
        expect(`${raw!.state}${raw!.contentJson}`).not.toContain('shape:note1');

        await expect(savePageVersion(ctx('vic'), page.id, {})).rejects.toMatchObject({ status: 403 });
        await expect(restorePageVersion(ctx('vic'), page.id, saved.version!.id)).rejects.toMatchObject({ status: 403 });
    });

    it('a restore records what the canvas held, and the live editor sees the version, which the next store keeps', async () => {
        const page = await createPage(ctx('olive'), { projectId: null, title: 'Restored canvas', kind: 'CANVAS' });
        const a = await canvasClient('mia', page.id);
        put(a, NOTE, GEO, ARROW, BINDING_START, BINDING_END);
        await waitFor(async () => (await storedIds(page.id)).includes(BINDING_END.id), 'the first store');
        const one = await savePageVersion(ctx('max'), page.id, { name: 'One' });

        // Later: the note moved, the geo's text changed, the connector removed, a text added.
        a.store.remove([ARROW.id]);
        put(a, { ...NOTE, x: 900 }, { ...GEO, props: { ...GEO.props, richText: richText('Changed') } }, TEXT);
        await waitFor(async () => (await storedIds(page.id)).includes(TEXT.id), 'the second store');

        const restored = await restorePageVersion(ctx('max'), page.id, one.version!.id);
        expect(restored.version).toEqual(one.version);
        expect(restored.beforeRestoreVersion).toMatchObject({ number: 2 });
        await waitFor(() => a.store.has(ARROW.id) && !a.store.has(TEXT.id), 'the live editor');
        expect((a.store.get(NOTE.id) as unknown as { x: number }).x).toBe(NOTE.x);
        await waitFor(async () => !(await storedIds(page.id)).includes(TEXT.id), 'the store after the restore');
        expect((await storedIds(page.id)).sort()).toEqual([ARROW.id, BINDING_END.id, BINDING_START.id, DOCUMENT.id, GEO.id, NOTE.id, PAGE.id].sort());

        const before = await getPageVersionContent(ctx('max'), page.id, restored.beforeRestoreVersion!.id);
        expect(recordIds(before.canvas?.records)).toEqual([GEO.id, NOTE.id, TEXT.id].sort());
        const [beforeRow] = await prisma.$queryRaw<Array<{ state: string | null }>>`SELECT "state" FROM "PageVersion" WHERE "id" = ${restored.beforeRestoreVersion!.id}`;
        expect(beforeRow!.state).not.toBeNull();
        expect((await listPageVersions(ctx('max'), page.id)).versions.map((v) => v.origin)).toEqual(['BEFORE_RESTORE', 'SAVED']);

        // The editor goes on editing from the restored canvas.
        put(a, TEXT);
        await waitFor(async () => (await storedIds(page.id)).includes(TEXT.id), 'the next store');

        const entries = await prisma.auditLog.findMany({ where: { tenantId, action: 'PAGE_VERSION_RESTORED', entityId: page.id } });
        expect(entries).toHaveLength(1);
        expect(entries[0]!.metadataJson).toMatchObject({ versionId: one.version!.id, versionNumber: 1, beforeRestoreVersionId: restored.beforeRestoreVersion!.id });
        expect(JSON.stringify(entries.map((e) => [e.details, e.detailsJson, e.metadataJson]))).not.toMatch(/sticky|Changed|shape:/);
    });

    it('a restore with nobody in the canvas writes the stored canvas back', async () => {
        const page = await createPage(ctx('olive'), { projectId: null, title: 'Closed canvas', kind: 'CANVAS' });
        await storeCanvasContent({ tenantId, pageId: page.id, state: stateOf(NOTE), auditFor: [] });
        const one = await savePageVersion(ctx('max'), page.id, {});
        await storeCanvasContent({ tenantId, pageId: page.id, state: stateOf(NOTE, GEO, TEXT), auditFor: [] });
        await restorePageVersion(ctx('max'), page.id, one.version!.id);
        await waitFor(async () => !(await storedIds(page.id)).includes(GEO.id), 'the restored store');
        expect((await storedIds(page.id)).sort()).toEqual([DOCUMENT.id, NOTE.id, PAGE.id].sort());
    });

    it("the store path's quiet and hourly versions keep the state", async () => {
        const page = await createPage(ctx('olive'), { projectId: null, title: 'Sessions', kind: 'CANVAS' });
        const T0 = new Date('2027-01-10T09:00:00Z');
        const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
        const store = (minutes: number, ...records: Array<{ id: string }>) =>
            storeCanvasContent({ tenantId, pageId: page.id, state: stateOf(...records), auditFor: [ctx('mia').userId], contributors: [ctx('mia').userId], now: at(minutes) });
        await store(0, NOTE);
        await store(5, NOTE, GEO);
        expect((await listPageVersions(ctx('max'), page.id)).versions).toEqual([]);
        const quiet = await store(25, NOTE, GEO, TEXT);
        expect(quiet.versions).toEqual([expect.objectContaining({ origin: 'AUTOMATIC', number: 1 })]);
        const [version] = (await listPageVersions(ctx('max'), page.id)).versions;
        expect(version).toMatchObject({ createdAt: at(5).toISOString(), contributorIds: [ctx('mia').userId] });
        // The quiet version is the canvas as the session left it: its state is the previous store's.
        const content = await getPageVersionContent(ctx('max'), page.id, version!.id);
        expect(recordIds(content.canvas?.records)).toEqual([GEO.id, NOTE.id].sort());
        const [row] = await prisma.$queryRaw<Array<{ state: string | null }>>`SELECT "state" FROM "PageVersion" WHERE "id" = ${version!.id}`;
        expect(row!.state).toMatch(/^v\d+:/);
        const hourly = await store(86, NOTE);
        expect(hourly.versions).toEqual([expect.objectContaining({ origin: 'AUTOMATIC', number: 2 })]);
    });

    it("the store writes the canvas's body vector, and a search finds the canvas by a shape's text", async () => {
        const page = await createPage(ctx('olive'), { projectId: null, title: 'Harbour board', kind: 'CANVAS' });
        await storeCanvasContent({ tenantId, pageId: page.id, state: stateOf({ ...NOTE, props: { ...NOTE.props, richText: richText('quayside lanterns') } }), auditFor: [] });
        const vectors = await prisma.pageSearchVector.findMany({ where: { pageId: page.id }, select: { commentId: true } });
        expect(vectors).toEqual([{ commentId: null }]);
        const found = await searchPages(ctx('vic'), 'lanterns');
        expect(found.hits.map((h) => h.id)).toContain(page.id);
        // A store that changed nothing leaves the vector as it was; a changed text replaces it.
        await storeCanvasContent({ tenantId, pageId: page.id, state: stateOf({ ...NOTE, props: { ...NOTE.props, richText: richText('harbour cranes') } }), auditFor: [] });
        expect((await searchPages(ctx('vic'), 'lanterns')).hits.map((h) => h.id)).not.toContain(page.id);
        expect((await searchPages(ctx('vic'), 'cranes')).hits.map((h) => h.id)).toContain(page.id);
    });

    it('is write-once: the rotations re-wrap the state or the content alone, anything else is refused', async () => {
        const page = await createPage(ctx('olive'), { projectId: null, title: 'Write once', kind: 'CANVAS' });
        await storeCanvasContent({ tenantId, pageId: page.id, state: stateOf(NOTE), auditFor: [] });
        const id = (await savePageVersion(ctx('max'), page.id, {})).version!.id;
        const [row] = await prisma.$queryRaw<Array<{ state: string; contentJson: string }>>`SELECT "state", "contentJson" FROM "PageVersion" WHERE "id" = ${id}`;
        expect(await prisma.$executeRaw`UPDATE "PageVersion" SET "state" = ${`${row!.state}rewrapped`} WHERE "id" = ${id}`).toBe(1);
        expect(await prisma.$executeRaw`UPDATE "PageVersion" SET "contentJson" = ${`${row!.contentJson}rewrapped`} WHERE "id" = ${id}`).toBe(1);
        await expect(prisma.$executeRaw`UPDATE "PageVersion" SET "state" = 'plain' WHERE "id" = ${id}`).rejects.toThrow();
        await expect(prisma.$executeRaw`UPDATE "PageVersion" SET "state" = NULL WHERE "id" = ${id}`).rejects.toThrow(/never changed/);
        await expect(
            prisma.$executeRaw`UPDATE "PageVersion" SET "state" = ${`${row!.state}x`}, "contentJson" = ${`${row!.contentJson}x`} WHERE "id" = ${id}`,
        ).rejects.toThrow(/never changed/);
        await expect(prisma.$executeRaw`DELETE FROM "PageVersion" WHERE "id" = ${id}`).rejects.toThrow();
    });

    it("the workspace's audit chain verifies", async () => {
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });
});
