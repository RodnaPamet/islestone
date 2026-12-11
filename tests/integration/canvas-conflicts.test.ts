/**
 * Concurrent saves of one canvas that CONFLICT (Hardening H4, "Conflict tests
 * for concurrent canvas saves"; docs/porting/maps/H4.md, line 4;
 * docs/porting/maps/4.2.md, "Concurrent saves (H4)"; ADR 0016 §3; owner
 * decisions 387 and 389).
 *
 * `canvas-collab.test.ts` holds two editors converging when each changes
 * records the other does not (interleaved, and with one offline). Here both
 * change the SAME records in the same instant, before either has heard the
 * other, against a real collaboration server and Postgres, each client the
 * canvas binding over a headless tldraw store:
 *
 *   - both write one shape: every client and the store hold one of the two
 *     writes, the same one everywhere;
 *   - one removes a shape while the other moves it: the two agree;
 *   - one removes a shape while the other draws a connector bound to it: the
 *     two show the same drawing, and the store keeps no binding naming a shape
 *     it does not hold (the shared document may keep one; the store path
 *     drops it as `dangling`);
 *   - on an electrical design canvas, both change one inverter's values and
 *     one removes the PV string while the other wires a conductor to it: the
 *     two agree, the store keeps no terminal binding to a removed symbol, and
 *     the print view's tables, read from the stored records on the server,
 *     equal the tables of what both editors show.
 */
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import { setElectricalDesignSettings } from '@/app-layer/usecases/electrical-design-settings';
import { createPage } from '@/app-layer/usecases/page';
import { mintCollaborationToken } from '@/app-layer/usecases/page-collaboration';
import { printPage } from '@/app-layer/usecases/page-version';
import { createCollabServer, type CollabServer } from '@/collab/server';
import type { CanvasKind } from '@/lib/canvas/kind';
import { bindCanvas, type CanvasBinding, type CanvasRecordLike, type CanvasStoreLike } from '@/lib/canvas/yjs-binding';
import { pageDocumentName } from '@/lib/collab/token';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { electricalTablesOf } from '@/lib/electrical/tables';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { ARROW, BINDING_END, BINDING_START, CONDUCTOR, DOCUMENT, GEO, INVERTER, NOTE, PAGE, PV_STRING, TERMINAL_END, TERMINAL_START, TEXT } from '../fixtures/canvas/records';
import { headlessCanvasStore, type HeadlessCanvasStore } from '../helpers/canvas-store';
import { connectClient, waitFor, type CollabClient } from '../helpers/collab-client';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `cvx${Date.now().toString(36)}`;
const ORIGIN = 'http://app.canvas-conflicts.test';

interface Editor {
    client: CollabClient;
    store: HeadlessCanvasStore;
}

type StoredRecord = CanvasRecordLike & { typeName: string; fromId?: string; toId?: string; props?: Record<string, unknown> };

const put = (e: Editor, ...records: ReadonlyArray<Record<string, unknown>>) => e.store.put(records as unknown as CanvasRecordLike[]);
/**
 * What an editor shows: its shapes and the bindings whose two shapes it holds.
 * tldraw's editor removes a binding whose shape is deleted (its own integrity
 * rule, run for remote changes too); the headless store has no editor, so a
 * binding drawn against a shape removed at the same moment stays in it, and in
 * the shared document, naming nothing. The store path drops it (`dangling`).
 */
const visible = (e: Editor) => {
    const records = e.store.drawing() as unknown as StoredRecord[];
    const shapes = new Set(records.filter((r) => r.typeName === 'shape').map((r) => r.id));
    return records.filter((r) => r.typeName === 'shape' || (shapes.has(r.fromId!) && shapes.has(r.toId!)));
};
const drawn = (e: Editor) => JSON.stringify(visible(e));

describeFn('concurrent canvas saves that conflict (H4)', () => {
    let prisma: PrismaClient;
    let collab: CollabServer;
    let url = '';
    let tenantId = '';
    const people: Record<string, { ctx: RequestContext; session: { userSessionId: string; sessionVersion: number } }> = {};
    const clients: CollabClient[] = [];
    const bindings: CanvasBinding[] = [];

    async function person(role: 'OWNER' | 'MEMBER', name: string) {
        const u = await prisma.user.create({ data: { email: `${name}-${TAG}@example.test`, name } });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role } });
        const sessionId = `${name}${TAG}session`.replace(/[^A-Za-z0-9]/g, '');
        await prisma.userSession.create({ data: { sessionId, userId: u.id, tenantId, expiresAt: new Date(Date.now() + 3_600_000) } });
        people[name] = { ctx: makeRequestContext(role, { tenantId, userId: u.id, tenantSlug: TAG, requestId: `${TAG}-${name}` }), session: { userSessionId: sessionId, sessionVersion: 0 } };
    }

    async function editor(name: string, pageId: string, kind: CanvasKind = 'whiteboard'): Promise<Editor> {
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
        bindings.push(bindCanvas({ doc: client.doc, store: store as CanvasStoreLike, editable: true, kind }));
        return { client, store };
    }

    const storedRecords = async (pageId: string): Promise<StoredRecord[]> => {
        const json = await runInTenantContext(people.olive!.ctx, async (db) => (await db.pageContent.findFirst({ where: { pageId } }))?.contentJson ?? null);
        return json ? (JSON.parse(json) as { records: StoredRecord[] }).records : [];
    };
    /** The stored shapes and bindings, as the editors' `drawing()` lists them. */
    const storedDrawing = async (pageId: string) =>
        (await storedRecords(pageId)).filter((r) => r.typeName === 'shape' || r.typeName === 'binding').map((r) => r.id);
    /** No stored binding names a shape the store does not hold. */
    const danglingStored = async (pageId: string) => {
        const records = await storedRecords(pageId);
        const shapes = new Set(records.filter((r) => r.typeName === 'shape').map((r) => r.id));
        return records.filter((r) => r.typeName === 'binding' && (!shapes.has(r.fromId!) || !shapes.has(r.toId!))).map((r) => r.id);
    };
    /** Both editors agree, and the store holds what they show. */
    async function converged(a: Editor, b: Editor, pageId: string, what: string) {
        await waitFor(() => drawn(a) === drawn(b), `${what}: the editors agree`);
        const ids = visible(a).map((r) => r.id);
        await waitFor(async () => JSON.stringify(await storedDrawing(pageId)) === JSON.stringify(ids), `${what}: the store agrees`);
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        await person('OWNER', 'olive');
        await person('MEMBER', 'max');
        await person('MEMBER', 'mia');
        // Every client here shares one address; the upgrade limit has its own suite (collab-upgrade-rate).
        collab = createCollabServer({ allowedOrigin: ORIGIN, port: 0, debounceMs: 50, maxDebounceMs: 300, sweepMs: 100, upgradesPerIpPerMinute: null });
        await collab.server.listen();
        url = `ws://127.0.0.1:${collab.server.address.port}`;
    });

    afterEach(() => {
        for (const b of bindings.splice(0)) b.destroy();
        for (const c of clients.splice(0)) c.destroy();
    });

    afterAll(async () => {
        await collab.stop();
        await resetDatabase(prisma);
    });

    it('both write one shape at once: one of the two writes wins, the same on both editors and in the store', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Same shape', kind: 'CANVAS' });
        const a = await editor('max', page.id);
        const b = await editor('mia', page.id);
        put(a, NOTE);
        await waitFor(() => b.store.has(NOTE.id), 'the shape reached both');

        // In one tick: neither has heard the other.
        put(a, { ...NOTE, x: 111, props: { ...NOTE.props, color: 'blue' } });
        put(b, { ...NOTE, x: 222, props: { ...NOTE.props, color: 'red' } });
        await converged(a, b, page.id, 'the same shape');
        const winner = a.store.get(NOTE.id) as unknown as { x: number; props: { color: string } };
        expect([[111, 'blue'], [222, 'red']]).toContainEqual([winner.x, winner.props.color]);
        // A record is one value: never a mix of the two writes.
        const stored = (await storedRecords(page.id)).find((r) => r.id === NOTE.id) as unknown as { x: number; props: { color: string } };
        expect([stored.x, stored.props.color]).toEqual([winner.x, winner.props.color]);
    });

    it('one removes a shape while the other moves it: the editors and the store agree', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Remove and move', kind: 'CANVAS' });
        const a = await editor('max', page.id);
        const b = await editor('mia', page.id);
        put(a, NOTE, GEO);
        await waitFor(() => b.store.has(GEO.id), 'the shapes reached both');

        a.store.remove([GEO.id as never]);
        put(b, { ...GEO, x: 500, y: 500 });
        await converged(a, b, page.id, 'remove and move');
        expect(a.store.has(NOTE.id)).toBe(true);
    });

    it('one removes a shape while the other binds a connector to it: they agree, and no stored binding names a missing shape', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Remove and bind', kind: 'CANVAS' });
        const a = await editor('max', page.id);
        const b = await editor('mia', page.id);
        put(a, NOTE, GEO, TEXT);
        await waitFor(() => b.store.has(TEXT.id), 'the shapes reached both');

        a.store.remove([NOTE.id as never]);
        put(b, ARROW, BINDING_START, BINDING_END);
        await converged(a, b, page.id, 'remove and bind');
        expect(await danglingStored(page.id)).toEqual([]);
    });

    describe('an electrical design canvas (4.6)', () => {
        afterEach(async () => {
            if (await prisma.tenantElectricalDesignSettings.findUnique({ where: { tenantId } })) await setElectricalDesignSettings(people.olive!.ctx, { enabled: false });
        });

        it("both change one inverter, and one removes the PV string while the other wires it: they agree, no stored terminal binding is left hanging, and the print view's tables are the editors'", async () => {
            await setElectricalDesignSettings(people.olive!.ctx, { enabled: true });
            const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Electrical conflict', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' });
            const a = await editor('max', page.id, 'electricalDesign');
            const b = await editor('mia', page.id, 'electricalDesign');
            put(a, PV_STRING, INVERTER);
            await waitFor(() => b.store.has(INVERTER.id) && b.store.has(PV_STRING.id), 'the symbols reached both');

            put(a, { ...INVERTER, props: { ...INVERTER.props, ratedAcPowerKw: 6 } });
            put(b, { ...INVERTER, props: { ...INVERTER.props, ratedAcPowerKw: 8 } });
            a.store.remove([PV_STRING.id as never]);
            put(b, CONDUCTOR, TERMINAL_START, TERMINAL_END);
            await converged(a, b, page.id, 'the electrical conflict');

            const power = (a.store.get(INVERTER.id) as unknown as { props: { ratedAcPowerKw: number } }).props.ratedAcPowerKw;
            expect([6, 8]).toContain(power);
            expect(await danglingStored(page.id)).toEqual([]);

            const printed = await printPage(people.mia!.ctx, page.id);
            expect(printed.electrical).not.toBeNull();
            const shown = [DOCUMENT, PAGE, ...visible(a)] as unknown as Parameters<typeof electricalTablesOf>[0];
            expect(printed.electrical!.tables).toEqual(electricalTablesOf(shown));
            expect(printed.electrical!.records.find((r) => r.id === INVERTER.id)).toMatchObject({ props: { ratedAcPowerKw: power } });
        });
    });
});
