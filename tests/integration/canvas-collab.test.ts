/**
 * Editing a canvas against a real collaboration server and a real Postgres
 * (sub-phase 4.2b; `docs/canvas.md`, "Collaboration"; `docs/porting/maps/4.2.md`,
 * "Collaboration (4.2b)" and "Concurrent saves (H4)"; ADR 0016 §3; owner
 * decisions 387 to 390 and 397). The server runs in this process; each
 * client is Hocuspocus's own provider over `ws` with the canvas binding over
 * a headless tldraw store (`@tldraw/store` and tldraw 3.15.6's own schemas),
 * driven as the editor's store drives it.
 *
 *   - two clients converge (same shapes, positions and bindings) after
 *     interleaved edits, and after one of them was offline;
 *   - the store writes the state and the projections encrypted: the
 *     validated records sorted by id, the shapes' texts in reading order,
 *     the schema revision, one `PAGE_EDITED` per person, never the text; a
 *     forged record never reaches a projection;
 *   - a server-side write (the private port's `canvas` change, as the acting
 *     person) reaches a live editor and survives the next store; a refused
 *     operation set changes nothing; a canvas takes no text change (a save
 *     since 4.2d) and a text page no canvas change;
 *   - a client on a different tldraw schema cannot write;
 *   - a canvas past its shapes cap is not stored: its editors are told
 *     (`canvas-full`) and closed;
 *   - a canvas's awareness carries the person, idle, and a sanitised pointer
 *     and selection only;
 *   - (4.2c) the items its item shapes name are recorded on each store
 *     (`PageItemMention`) and listed on the item as canvases, and a document
 *     stored at revision 1 is carried to the current revision on load;
 *   - (4.6a) an electrical design canvas: two editors converge on symbols,
 *     conductors and their terminal bindings; the store keeps what its kind
 *     admits and drops the rest (a sticky), a whiteboard drops the electrical
 *     set; a forged symbol (a field outside its symbol, a value out of
 *     bounds) never reaches the store or another editor; the private port's
 *     canvas change is held to the canvas's kind; and the setting turned off
 *     keeps every symbol stored (decision 411); (4.6h) a multi-line
 *     drawing's line style and core bindings converge and are stored, a
 *     whole-terminal binding on it dropped.
 */
import type { PrismaClient } from '@prisma/client';

import type { RequestContext } from '@/app-layer/types';
import { setElectricalDesignSettings } from '@/app-layer/usecases/electrical-design-settings';
import { createPage } from '@/app-layer/usecases/page';
import { printPage } from '@/app-layer/usecases/page-version';
import { createProject } from '@/app-layer/usecases/project';
import { createTeam } from '@/app-layer/usecases/team';
import { createWorkItem } from '@/app-layer/usecases/work-item';
import { listPagesMentioningItem } from '@/app-layer/usecases/work-item-refs';
import { createWorkItemType } from '@/app-layer/usecases/work-item-type';
import { mintCollaborationToken } from '@/app-layer/usecases/page-collaboration';
import { createCollabServer, type CollabServer } from '@/collab/server';
import { createInternalServer } from '@/collab/internal-server';
import { verifyAuditChain } from '@/lib/audit';
import { type CanvasKind } from '@/lib/canvas/kind';
import { CANVAS_LIMITS, CANVAS_META_MAP, CANVAS_META_REVISION, CANVAS_META_TLDRAW_SCHEMA, CANVAS_RECORDS_MAP, CANVAS_SCHEMA_REVISION } from '@/lib/canvas/schema';
import { bindCanvas, type CanvasBinding, type CanvasBindingStatus, type CanvasRecordLike, type CanvasStoreLike } from '@/lib/canvas/yjs-binding';
import { signInternalRequest } from '@/lib/collab/internal';
import { pageDocumentName } from '@/lib/collab/token';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { ARRAY_LAYOUT, ARROW, ASSET, BINDING_END, BINDING_START, CONDUCTOR, CONDUCTOR_MINUS, CONDUCTOR_PLUS, DOCUMENT, IMAGE, FRAME, GEO, INVERTER, LISTS_NOTE, LISTS_PLAIN_TEXT, MULTI_LINE_DOCUMENT, NOTE, PAGE, PV_STRING, richText, TERMINAL_END, TERMINAL_MINUS_END, TERMINAL_MINUS_START, TERMINAL_PLUS_END, TERMINAL_PLUS_START, TERMINAL_START, TEXT, TITLE_BLOCK, WORK_ITEM } from '../fixtures/canvas/records';
import { headlessCanvasStore, type HeadlessCanvasStore } from '../helpers/canvas-store';
import { connectClient, waitFor, type CollabClient } from '../helpers/collab-client';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `cvc${Date.now().toString(36)}`;
const ORIGIN = 'http://app.canvas.test';

interface CanvasClient extends CollabClient {
    store: HeadlessCanvasStore;
    binding: CanvasBinding;
    status: () => CanvasBindingStatus | null;
}

const put = (c: CanvasClient, ...records: ReadonlyArray<Record<string, unknown>>) => c.store.put(records as unknown as CanvasRecordLike[]);

/** A store whose tldraw schema says another version (a sequence moved on), as a client on another release would. */
function otherVersionStore(): HeadlessCanvasStore {
    const store = headlessCanvasStore();
    const real = store.schema;
    const schema = {
        serialize: () => {
            const s = real.serialize() as { schemaVersion: number; sequences: Record<string, number> };
            return { ...s, sequences: { ...s.sequences, 'com.tldraw.shape.note': (s.sequences['com.tldraw.shape.note'] ?? 0) + 1 } };
        },
        validateRecord: real.validateRecord.bind(real),
    };
    return new Proxy(store, {
        get(target, prop) {
            if (prop === 'schema') return schema;
            const value = Reflect.get(target, prop, target) as unknown;
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
    });
}

describeFn('editing a canvas (4.2b)', () => {
    let prisma: PrismaClient;
    let collab: CollabServer;
    let internal: ReturnType<typeof createInternalServer>;
    let url = '';
    let internalUrl = '';
    let tenantId = '';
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

    const mint = (name: string, pageId: string) => mintCollaborationToken(people[name]!.ctx, pageId, people[name]!.session);

    /** A provider with no binding: writes straight into the document, as a forged client would. */
    function raw(name: string, pageId: string): CollabClient {
        const client = connectClient({
            url,
            documentName: pageDocumentName(tenantId, pageId),
            token: async () => (await mint(name, pageId)).token,
            origin: ORIGIN,
        });
        clients.push(client);
        return client;
    }

    /** A provider with the binding over a headless tldraw store, once synced (the editor mounts after the first sync). */
    async function canvasClient(name: string, pageId: string, store: HeadlessCanvasStore = headlessCanvasStore(), kind: CanvasKind = 'whiteboard'): Promise<CanvasClient> {
        const client = raw(name, pageId);
        await waitFor(() => client.provider.isSynced, `${name} synced`);
        let status: CanvasBindingStatus | null = null;
        const binding = bindCanvas({ doc: client.doc, store: store as CanvasStoreLike, editable: true, kind, onStatus: (s) => (status = s) });
        bindings.push(binding);
        return { ...client, store, binding, status: () => status };
    }

    const content = (pageId: string) =>
        runInTenantContext(people.olive!.ctx, async (db) => {
            const row = await db.pageContent.findFirst({ where: { pageId } });
            if (!row) throw new Error('no content row');
            return row;
        });
    const storedIds = async (pageId: string): Promise<string[]> => {
        const json = (await content(pageId)).contentJson;
        if (!json) return [];
        return (JSON.parse(json) as { records: Array<{ id: string }> }).records.map((r) => r.id);
    };

    const post = async (pageId: string, body: unknown) => {
        const text = JSON.stringify(body);
        return fetch(`${internalUrl}/internal/pages/${pageId}/apply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...signInternalRequest(text) },
            body: text,
        });
    };

    beforeAll(async () => {
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        tenantId = (await createTenantWithDek({ name: TAG, slug: TAG })).id;
        await person('OWNER', 'olive');
        await person('MEMBER', 'max');
        await person('MEMBER', 'mia');
        await person('VIEWER', 'vic');
        // Every client here connects from 127.0.0.1, and the suite opens more than the
        // per-address 30 upgrades a minute (4.6e's case passed the bound); the limit is
        // not what this suite tests (tests/unit/collab/limits.test.ts holds it), so it is
        // lifted as presence.test.ts and the E2E collaboration server lift it (decision 504).
        collab = createCollabServer({ allowedOrigin: ORIGIN, port: 0, debounceMs: 50, maxDebounceMs: 300, sweepMs: 100, upgradesPerIpPerMinute: null });
        await collab.server.listen();
        url = `ws://127.0.0.1:${collab.server.address.port}`;
        internal = createInternalServer(collab);
        await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
        const addr = internal.address();
        internalUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    });

    afterEach(() => {
        for (const b of bindings.splice(0)) b.destroy();
        for (const c of clients.splice(0)) c.destroy();
    });

    afterAll(async () => {
        await collab.stop();
        await new Promise<void>((r) => internal.close(() => r()));
        await resetDatabase(prisma);
    });

    it('mints write for an editor and read for a viewer, naming the page a canvas', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Tokens', kind: 'CANVAS' });
        expect((await mint('max', page.id)).access).toBe('write');
        expect((await mint('vic', page.id)).access).toBe('read');
    });

    it('two clients converge after interleaved edits; the store writes the projections encrypted, one PAGE_EDITED each, never the text', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Converge', kind: 'CANVAS' });
        const a = await canvasClient('max', page.id);
        const b = await canvasClient('mia', page.id);
        // Each adds its own shapes at once; then each moves a shape the other added.
        put(a, NOTE, GEO);
        put(b, TEXT, ARROW, FRAME);
        await waitFor(() => a.store.has(ARROW.id) && b.store.has(NOTE.id), 'both adds');
        put(a, BINDING_START, BINDING_END);
        put(b, { ...NOTE, x: 640, y: 320 });
        put(a, { ...GEO, x: 12 });
        await waitFor(() => JSON.stringify(a.store.drawing()) === JSON.stringify(b.store.drawing()) && a.store.drawing().length === 7, 'convergence');
        expect((a.store.get(NOTE.id) as unknown as { x: number }).x).toBe(640);
        expect((b.store.get(GEO.id) as unknown as { x: number }).x).toBe(12);

        const expected = ['binding:b1', 'binding:b2', 'document:document', 'page:page', 'shape:arrow1', 'shape:frame1', 'shape:geo1', 'shape:note1', 'shape:text1'];
        await waitFor(async () => JSON.stringify(await storedIds(page.id)) === JSON.stringify(expected), 'the store');
        const row = await content(page.id);
        expect(row.schemaRevision).toBe(CANVAS_SCHEMA_REVISION);
        expect(row.stateBytes).toBeGreaterThan(0);
        const json = JSON.parse(row.contentJson!) as { revision: number; schema: unknown; records: Array<{ id: string; x?: number }> };
        expect(json.revision).toBe(CANVAS_SCHEMA_REVISION);
        expect(json.schema).not.toBeNull();
        expect(json.records.find((r) => r.id === NOTE.id)?.x).toBe(640);
        // The shapes' texts in reading order: top to bottom, then left to right, a frame before what follows it, the connectors' labels last.
        expect(row.plainText).toBe(['Hello', 'Box', 'Plan', 'A sticky', 'next'].join('\n'));

        // Encrypted at rest.
        const [rawRow] = await prisma.$queryRaw<Array<{ state: string; contentJson: string; plainText: string }>>`
            SELECT "state", "contentJson", "plainText" FROM "PageContent" WHERE "pageId" = ${page.id}`;
        for (const value of [rawRow!.state, rawRow!.contentJson, rawRow!.plainText]) {
            expect(value).toMatch(/^v[12]:/);
            expect(value).not.toContain('shape:note1');
        }
        expect((await prisma.page.findUniqueOrThrow({ where: { id: page.id } })).contentUpdatedAt).not.toBeNull();

        await waitFor(async () => (await prisma.auditLog.count({ where: { tenantId, action: 'PAGE_EDITED', entityId: page.id } })) === 2, 'the edit entries');
        const entries = await prisma.auditLog.findMany({ where: { tenantId, action: 'PAGE_EDITED', entityId: page.id } });
        expect(entries.map((e) => e.userId).sort()).toEqual([people.max!.ctx.userId, people.mia!.ctx.userId].sort());
        for (const e of entries) expect(JSON.stringify(e)).not.toMatch(/Sticky|Plan|Hello/);
        // One session: the quiet version waits for the next session to start (4.2d, as a text page's).
        expect(await prisma.pageVersion.count({ where: { pageId: page.id } })).toBe(0);
        expect((await verifyAuditChain(tenantId)).valid).toBe(true);
    });

    it('a client offline while both edit rejoins and converges', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Offline', kind: 'CANVAS' });
        const a = await canvasClient('max', page.id);
        const b = await canvasClient('mia', page.id);
        put(a, NOTE, GEO, FRAME);
        await waitFor(() => b.store.drawing().length === 3, 'the first shapes');

        b.socket.disconnect();
        await waitFor(() => b.socket.status !== 'connected', 'b offline');
        // Each changes records the other does not (a record is one value: two
        // writes to one record keep one of them, the same on every client).
        put(a, { ...NOTE, x: 1, y: 2 }, TEXT);
        a.store.remove([FRAME.id]);
        put(b, { ...GEO, props: { ...GEO.props, richText: richText('Changed offline') } });
        put(b, ARROW, BINDING_START);
        await new Promise((r) => setTimeout(r, 300));
        expect(a.store.has(ARROW.id)).toBe(false);

        b.socket.connect();
        await waitFor(() => JSON.stringify(a.store.drawing()) === JSON.stringify(b.store.drawing()) && a.store.has(ARROW.id) && b.store.has(TEXT.id), 'the rejoin');
        const note = a.store.get(NOTE.id) as unknown as { x: number; y: number };
        expect([note.x, note.y]).toEqual([1, 2]);
        expect(a.store.has(FRAME.id)).toBe(false);
        await waitFor(async () => (await storedIds(page.id)).includes(ARROW.id) && (await content(page.id)).plainText?.includes('Changed offline') === true, 'the store after the rejoin');
    });

    it('a server-side write reaches a live editor as the person and survives the next store', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Server write', kind: 'CANVAS' });
        const a = await canvasClient('mia', page.id);
        put(a, NOTE);
        await waitFor(async () => (await storedIds(page.id)).includes(NOTE.id), 'the first store');

        const res = await post(page.id, {
            tenantId,
            pageId: page.id,
            actorUserId: people.max!.ctx.userId,
            change: { kind: 'canvas', operations: [{ op: 'add', records: [GEO] }, { op: 'setProps', id: NOTE.id, props: { color: 'blue' } }] },
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ applied: true });
        await waitFor(() => a.store.has(GEO.id) && (a.store.get(NOTE.id) as unknown as { props: { color: string } }).props.color === 'blue', 'the live editor');
        await waitFor(async () => (await storedIds(page.id)).includes(GEO.id), 'the stored write');

        put(a, TEXT);
        await waitFor(async () => (await storedIds(page.id)).includes(TEXT.id), 'the next store');
        expect(await storedIds(page.id)).toEqual(expect.arrayContaining([GEO.id, NOTE.id, TEXT.id]));
        const entries = await prisma.auditLog.findMany({ where: { tenantId, action: 'PAGE_EDITED', entityId: page.id } });
        expect(entries.map((e) => e.userId)).toContain(people.max!.ctx.userId);
    });

    it('a refused operation set changes nothing; a canvas takes no text change, a text page no canvas change, a viewer nothing', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Refused', kind: 'CANVAS' });
        const a = await canvasClient('mia', page.id);
        put(a, NOTE);
        await waitFor(async () => (await storedIds(page.id)).includes(NOTE.id), 'the first store');
        const base = { tenantId, pageId: page.id, actorUserId: people.max!.ctx.userId };

        // One bad operation refuses the whole set, before anything is written.
        const missing = await post(page.id, { ...base, change: { kind: 'canvas', operations: [{ op: 'add', records: [GEO] }, { op: 'remove', ids: ['shape:nope'] }] } });
        expect(missing.status).toBe(422);
        expect(await missing.json()).toMatchObject({ error: 'canvas', reason: 'NOT_FOUND' });
        const forged = await post(page.id, { ...base, change: { kind: 'canvas', operations: [{ op: 'add', records: [{ ...GEO, id: 'shape:geo9', props: { ...GEO.props, url: 'javascript:alert(1)' } }] }] } });
        expect(forged.status).toBe(422);
        expect(await forged.json()).toMatchObject({ reason: 'INVALID_RECORD' });
        await new Promise((r) => setTimeout(r, 200));
        expect(a.store.has(GEO.id)).toBe(false);

        expect((await post(page.id, { ...base, change: { kind: 'replace', contentJson: { type: 'doc', content: [] } } })).status).toBe(400);
        // Since 4.2d a canvas takes a save (decision 395; `canvas-versions.test.ts`).
        expect((await post(page.id, { ...base, change: { kind: 'saveVersion', name: null } })).status).toBe(200);
        const text = await createPage(people.olive!.ctx, { projectId: null, title: 'A text page' });
        expect((await post(text.id, { ...base, pageId: text.id, change: { kind: 'canvas', operations: [{ op: 'add', records: [GEO] }] } })).status).toBe(400);
        expect((await post(page.id, { ...base, actorUserId: people.vic!.ctx.userId, change: { kind: 'canvas', operations: [{ op: 'add', records: [GEO] }] } })).status).toBe(403);
        expect(await storedIds(page.id)).not.toContain(GEO.id);
    });

    it('a forged record never reaches the projections, nor another editor', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Forged', kind: 'CANVAS' });
        const a = await canvasClient('mia', page.id);
        put(a, NOTE);
        const f = raw('max', page.id);
        await waitFor(() => f.provider.isSynced && f.doc.getMap(CANVAS_RECORDS_MAP).has(NOTE.id), 'the forger synced');
        f.doc.transact(() => {
            const map = f.doc.getMap(CANVAS_RECORDS_MAP);
            map.set('shape:evil', { ...GEO, id: 'shape:evil', props: { ...GEO.props, url: 'javascript:alert(1)' } });
            map.set('shape:script', { ...NOTE, id: 'shape:script', type: 'html', props: { html: '<script>alert(1)</script>' } });
            map.set('shape:mismatch', { ...TEXT });
            map.set(TEXT.id, { ...TEXT, props: { ...TEXT.props, richText: richText('A good one') } });
        });
        await waitFor(async () => (await storedIds(page.id)).includes(TEXT.id), 'the store');
        const ids = await storedIds(page.id);
        expect(ids).not.toEqual(expect.arrayContaining(['shape:evil']));
        expect(ids).not.toContain('shape:script');
        expect(ids).not.toContain('shape:mismatch');
        expect((await content(page.id)).contentJson).not.toMatch(/javascript:|<\s*script\b/i);
        await waitFor(() => a.store.has(TEXT.id), 'the good record');
        expect(a.store.has('shape:evil' as never)).toBe(false);
        expect(a.store.has('shape:script' as never)).toBe(false);
    });

    it("a sticky's lists cross between editors and are stored with their text; a list nested past three is refused everywhere (decision 505)", async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Lists', kind: 'CANVAS' });
        const a = await canvasClient('mia', page.id);
        const b = await canvasClient('max', page.id);
        put(a, LISTS_NOTE);
        await waitFor(() => b.store.has(LISTS_NOTE.id), 'the lists at the other editor');
        expect(b.store.get(LISTS_NOTE.id)).toEqual(a.store.get(LISTS_NOTE.id));
        await waitFor(async () => (await storedIds(page.id)).includes(LISTS_NOTE.id), 'the store');
        expect((await content(page.id)).plainText).toBe(LISTS_PLAIN_TEXT);

        // Four lists deep: the server refuses the operation, and a forged client's record is dropped.
        const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
        const nest = (levels: number): Record<string, unknown> =>
            ({ type: 'bulletList', content: [{ type: 'listItem', content: levels > 1 ? [p(`level ${levels}`), nest(levels - 1)] : [p('leaf')] }] });
        const tooDeep = { ...NOTE, id: 'shape:toodeep', props: { ...NOTE.props, richText: { type: 'doc', content: [nest(4)] } } };
        const res = await post(page.id, {
            tenantId, pageId: page.id, actorUserId: people.max!.ctx.userId,
            change: { kind: 'canvas', operations: [{ op: 'add', records: [tooDeep] }] },
        });
        expect(res.status).toBe(422);
        expect(await res.json()).toMatchObject({ reason: 'INVALID_RECORD' });
        const f = raw('max', page.id);
        await waitFor(() => f.provider.isSynced && f.doc.getMap(CANVAS_RECORDS_MAP).has(LISTS_NOTE.id), 'the forger synced');
        f.doc.transact(() => {
            const map = f.doc.getMap(CANVAS_RECORDS_MAP);
            map.set(tooDeep.id, tooDeep);
            map.set(TEXT.id, TEXT);
        });
        await waitFor(async () => (await storedIds(page.id)).includes(TEXT.id), 'the next store');
        expect(await storedIds(page.id)).not.toContain(tooDeep.id);
        await waitFor(() => a.store.has(TEXT.id), 'the good record');
        expect(a.store.has(tooDeep.id as never)).toBe(false);
    });

    it('a client on a different tldraw schema cannot write, and says so', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Other version', kind: 'CANVAS' });
        const a = await canvasClient('max', page.id);
        put(a, NOTE);
        await waitFor(async () => (await storedIds(page.id)).includes(NOTE.id), 'the first store');
        const b = await canvasClient('mia', page.id, otherVersionStore());
        await waitFor(() => b.status()?.mode === 'otherVersion', 'read only on another version');
        put(b, GEO);
        await new Promise((r) => setTimeout(r, 300));
        expect(a.store.has(GEO.id)).toBe(false);
        expect(b.doc.getMap(CANVAS_RECORDS_MAP).has(GEO.id)).toBe(false);
        expect(b.doc.getMap(CANVAS_META_MAP).toJSON()).toEqual(a.doc.getMap(CANVAS_META_MAP).toJSON());
    });

    it('a canvas past its shapes cap is not stored; its editors are told the cap and closed', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Full', kind: 'CANVAS' });
        const a = await canvasClient('mia', page.id);
        put(a, NOTE);
        await waitFor(async () => (await storedIds(page.id)).includes(NOTE.id), 'the first store');
        const before = (await content(page.id)).contentJson;
        // A forged client adds raw records past the cap, in batches each message can carry.
        const f = raw('max', page.id);
        await waitFor(() => f.provider.isSynced, 'the forger synced');
        const over = CANVAS_LIMITS.shapes + 1;
        for (let start = 0; start < over; start += 500) {
            f.doc.transact(() => {
                const map = f.doc.getMap(CANVAS_RECORDS_MAP);
                for (let i = start; i < Math.min(over, start + 500); i++) map.set(`shape:x${i}`, { typeName: 'shape', id: `shape:x${i}` });
            });
        }
        await waitFor(() => a.stateless.some((s) => s.includes('canvas-full')), 'the notice');
        const notice = JSON.parse(a.stateless.find((s) => s.includes('canvas-full'))!) as Record<string, unknown>;
        expect(notice).toEqual({ type: 'canvas-full', cap: 'shapes', count: over + 1, limit: CANVAS_LIMITS.shapes });
        await waitFor(() => a.closed()?.reason === 'page-too-large', 'the close');
        expect((await content(page.id)).contentJson).toBe(before);
        // Once its editors are gone the document unloads; the next load is what was stored, without the forged records.
        await waitFor(() => !collab.hocuspocus.documents.has(pageDocumentName(tenantId, page.id)), 'the unload');
        const again = await canvasClient('mia', page.id);
        await waitFor(() => again.store.has(NOTE.id), 'the reload');
        expect(again.doc.getMap(CANVAS_RECORDS_MAP).has('shape:x0')).toBe(false);
        expect(again.status()?.mode).toBe('editing');
    });

    it("a canvas's awareness carries the person, idle and a sanitised pointer and selection, nothing else", async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Presence', kind: 'CANVAS' });
        const a = raw('max', page.id);
        const b = raw('mia', page.id);
        await waitFor(() => a.provider.isSynced && b.provider.isSynced, 'both synced');
        a.provider.setAwarenessField('user', { id: people.olive!.ctx.userId, name: 'Not max' });
        a.provider.setAwarenessField('canvas', { cursor: { x: 10, y: 20 }, selected: ['shape:note1', 'shape:note1', 'not a shape', 'shape:geo1'], extra: 1 });
        a.provider.setAwarenessField('doing', 'editing');
        a.provider.setAwarenessField('secret', 'leak');
        await waitFor(
            () => [...b.provider.awareness!.getStates().entries()].some(([id, s]) => id === a.doc.clientID && (s as { canvas?: unknown }).canvas !== undefined),
            'the awareness relayed',
        );
        const state = b.provider.awareness!.getStates().get(a.doc.clientID) as Record<string, unknown>;
        expect(Object.keys(state).sort()).toEqual(['canvas', 'idle', 'user']);
        expect((state.user as { id: string }).id).toBe(people.max!.ctx.userId);
        expect(state.canvas).toEqual({ cursor: { x: 10, y: 20 }, selected: ['shape:note1', 'shape:geo1'] });
    });

    it('the work items its item shapes name are recorded on each store and listed on the item as canvases (4.2c, decision 392)', async () => {
        const olive = people.olive!.ctx;
        const team = await createTeam(olive, { name: `Canvas ${TAG}` });
        const project = await createProject(olive, { teamId: team.id, name: 'Canvas items', keyPrefix: 'CVI' });
        const type = await createWorkItemType(olive, { name: `Task ${TAG}` });
        const one = await createWorkItem(olive, { projectId: project.id, typeId: type.id, title: 'On the canvas' });
        const two = await createWorkItem(olive, { projectId: project.id, typeId: type.id, title: 'Also on it' });
        const page = await createPage(olive, { projectId: project.id, title: 'With items', kind: 'CANVAS' });
        const a = await canvasClient('max', page.id);
        const shapeOf = (id: string, workItemId: string, x: number) => ({ ...WORK_ITEM, id, x, props: { ...WORK_ITEM.props, workItemId } });
        put(a, shapeOf('shape:one', one.id, 0), shapeOf('shape:onetoo', one.id, 300), shapeOf('shape:two', two.id, 600), NOTE);
        const named = async () => (await prisma.pageItemMention.findMany({ where: { pageId: page.id }, orderBy: { workItemId: 'asc' } })).map((r) => r.workItemId);
        await waitFor(async () => (await named()).length === 2, 'the mentions');
        expect(await named()).toEqual([one.id, two.id].sort());
        // The item lists the canvas, by kind; a reader of the item sees it.
        const listed = await listPagesMentioningItem(people.mia!.ctx, one.id);
        expect(listed.pages).toEqual([expect.objectContaining({ id: page.id, kind: 'CANVAS', projectId: project.id })]);
        // The item shape holds no text: the canvas's plain text never names the item.
        expect((await content(page.id)).plainText).toBe('A sticky');
        // Removing an item's last shape removes its row on the next store; an item still shown keeps its first sighting.
        const firstSeen = (await prisma.pageItemMention.findFirstOrThrow({ where: { pageId: page.id, workItemId: one.id } })).firstSeenAt;
        a.store.remove(['shape:two' as never, 'shape:onetoo' as never]);
        await waitFor(async () => JSON.stringify(await named()) === JSON.stringify([one.id]), 'the removal');
        expect((await prisma.pageItemMention.findFirstOrThrow({ where: { pageId: page.id, workItemId: one.id } })).firstSeenAt).toEqual(firstSeen);
        expect((await listPagesMentioningItem(people.mia!.ctx, two.id)).pages).toEqual([]);
        // A shape naming an item the editor cannot see is stored as an id (its viewers see "No access"); a deleted
        // item's shape stays. Neither is ever removed by the server.
        put(a, shapeOf('shape:ghost', 'cmnosuchitem0000000000000', 900));
        await waitFor(async () => (await storedIds(page.id)).includes('shape:ghost'), 'the ghost stored');
        expect(await named()).toEqual([one.id]);
    });

    it('a document stored at revision 1 is carried to the current revision when the server loads it, and edits on (decision 387)', async () => {
        const page = await createPage(people.olive!.ctx, { projectId: null, title: 'Upgrade', kind: 'CANVAS' });
        // A 4.2b client's document: its records and revision 1 with that client's tldraw schema.
        const old = raw('max', page.id);
        await waitFor(() => old.provider.isSynced, 'the old client synced');
        old.doc.transact(() => {
            const records = old.doc.getMap(CANVAS_RECORDS_MAP);
            for (const r of [DOCUMENT, PAGE, NOTE]) records.set(r.id, r);
            const meta = old.doc.getMap(CANVAS_META_MAP);
            meta.set(CANVAS_META_REVISION, 1);
            meta.set(CANVAS_META_TLDRAW_SCHEMA, { schemaVersion: 2, sequences: { 'com.tldraw.shape.note': 9 } });
        });
        await waitFor(async () => (await storedIds(page.id)).includes(NOTE.id), 'the old store');
        for (const c of clients.splice(0)) c.destroy();
        await waitFor(() => !collab.hocuspocus.documents.has(pageDocumentName(tenantId, page.id)), 'the unload');

        const a = await canvasClient('mia', page.id);
        expect(a.doc.getMap(CANVAS_META_MAP).get(CANVAS_META_REVISION)).toBe(CANVAS_SCHEMA_REVISION);
        await waitFor(() => a.store.has(NOTE.id), 'the records');
        expect(a.status()?.mode).toBe('editing');
        put(a, GEO);
        await waitFor(async () => (await storedIds(page.id)).includes(GEO.id), 'the store at the current revision');
        const json = JSON.parse((await content(page.id)).contentJson!) as { revision: number; schema: { sequences: Record<string, number> } };
        expect(json.revision).toBe(CANVAS_SCHEMA_REVISION);
        expect(json.schema.sequences['com.tldraw.shape.workItem']).toBeDefined();
    });
    describe('an electrical design canvas (4.6a, decisions 401, 403 and 411)', () => {
        const electrical = async (title: string) => {
            await setElectricalDesignSettings(people.olive!.ctx, { enabled: true });
            const before = await prisma.tenantElectricalDesignSettings.findUnique({ where: { tenantId } });
            expect(before?.enabled).toBe(true);
            return createPage(people.olive!.ctx, { projectId: null, title, kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' });
        };
        afterEach(async () => {
            const row = await prisma.tenantElectricalDesignSettings.findUnique({ where: { tenantId } });
            if (row) await setElectricalDesignSettings(people.olive!.ctx, { enabled: false });
        });

        it('two editors converge on symbols, a conductor and its terminal bindings; the store keeps them and drops what the kind does not admit', async () => {
            const page = await electrical('Single line');
            expect(page.canvasKind).toBe('ELECTRICAL_DESIGN');
            const a = await canvasClient('max', page.id, headlessCanvasStore(), 'electricalDesign');
            const b = await canvasClient('mia', page.id, headlessCanvasStore(), 'electricalDesign');
            put(a, PV_STRING, TEXT);
            put(b, INVERTER, FRAME);
            await waitFor(() => a.store.has(INVERTER.id) && b.store.has(PV_STRING.id), 'both symbols');
            put(a, CONDUCTOR, TERMINAL_START, TERMINAL_END);
            put(b, { ...INVERTER, x: 0, y: 40, props: { ...INVERTER.props, ratedAcPowerKw: 6 } });
            await waitFor(
                () => JSON.stringify(a.store.drawing()) === JSON.stringify(b.store.drawing()) && b.store.has(TERMINAL_END.id) && a.store.drawing().length === 7,
                'convergence',
            );
            expect((a.store.get(INVERTER.id) as unknown as { props: { ratedAcPowerKw: number } }).props.ratedAcPowerKw).toBe(6);

            // A sticky written straight into the document (the editor offers none here) reaches neither the other editor nor the store.
            const f = raw('max', page.id);
            await waitFor(() => f.provider.isSynced && f.doc.getMap(CANVAS_RECORDS_MAP).has(INVERTER.id), 'the forger synced');
            f.doc.transact(() => {
                const map = f.doc.getMap(CANVAS_RECORDS_MAP);
                map.set(NOTE.id, NOTE);
                // A symbol carrying another symbol's field, and one out of its bounds.
                map.set('shape:pv9', { ...PV_STRING, id: 'shape:pv9', props: { ...PV_STRING.props, mpptInputs: 2 } });
                map.set('shape:pv8', { ...PV_STRING, id: 'shape:pv8', props: { ...PV_STRING.props, modulesInSeries: 100_000 } });
            });
            const expected = ['binding:t1', 'binding:t2', 'document:document', 'page:page', 'shape:frame1', 'shape:inv1', 'shape:pv1', 'shape:text1', 'shape:w1'];
            await waitFor(async () => JSON.stringify(await storedIds(page.id)) === JSON.stringify(expected), 'the store');
            expect(a.store.has(NOTE.id as never)).toBe(false);
            expect(a.store.has('shape:pv9' as never)).toBe(false);
            expect(a.store.has('shape:pv8' as never)).toBe(false);
            const row = await content(page.id);
            expect(row.schemaRevision).toBe(CANVAS_SCHEMA_REVISION);
            expect(row.plainText).toContain('PV1');
            expect(row.plainText).toContain('INV1');
            expect(row.plainText).not.toContain('A sticky');
        });

        it("a whiteboard stores no electrical symbol, and the private port holds a change to the canvas's kind", async () => {
            const board = await createPage(people.olive!.ctx, { projectId: null, title: 'Board', kind: 'CANVAS' });
            expect(board.canvasKind).toBe('WHITEBOARD');
            const w = await canvasClient('mia', board.id);
            put(w, NOTE);
            const f = raw('max', board.id);
            await waitFor(() => f.provider.isSynced && f.doc.getMap(CANVAS_RECORDS_MAP).has(NOTE.id), 'the forger synced');
            f.doc.transact(() => f.doc.getMap(CANVAS_RECORDS_MAP).set(PV_STRING.id, PV_STRING));
            put(w, GEO);
            await waitFor(async () => (await storedIds(board.id)).includes(GEO.id), 'the store');
            expect(await storedIds(board.id)).not.toContain(PV_STRING.id);
            expect(w.store.has(PV_STRING.id as never)).toBe(false);

            const base = { tenantId, actorUserId: people.max!.ctx.userId };
            const onBoard = await post(board.id, { ...base, pageId: board.id, change: { kind: 'canvas', operations: [{ op: 'add', records: [PV_STRING] }] } });
            expect(onBoard.status).toBe(422);
            expect(await onBoard.json()).toMatchObject({ reason: 'KIND' });

            const design = await electrical('Port');
            const e = await canvasClient('mia', design.id, headlessCanvasStore(), 'electricalDesign');
            put(e, TEXT);
            await waitFor(async () => (await storedIds(design.id)).includes(TEXT.id), 'the first store');
            const sticky = await post(design.id, { ...base, pageId: design.id, change: { kind: 'canvas', operations: [{ op: 'add', records: [NOTE] }] } });
            expect(sticky.status).toBe(422);
            expect(await sticky.json()).toMatchObject({ reason: 'KIND' });
            const ok = await post(design.id, { ...base, pageId: design.id, change: { kind: 'canvas', operations: [{ op: 'add', records: [PV_STRING, INVERTER] }] } });
            expect(ok.status).toBe(200);
            await waitFor(() => e.store.has(INVERTER.id), 'the server write reaches the editor');
            await waitFor(async () => (await storedIds(design.id)).includes(INVERTER.id), 'the server write stored');
        });

        it("a symbol's linked work item is one of the canvas's item mentions, and the print view reads the tables from the stored records (4.6d, decisions 408 and 409)", async () => {
            const olive = people.olive!.ctx;
            const team = await createTeam(olive, { name: `Design ${TAG}` });
            const project = await createProject(olive, { teamId: team.id, name: 'Design items', keyPrefix: 'DSI' });
            const type = await createWorkItemType(olive, { name: `Install ${TAG}` });
            const item = await createWorkItem(olive, { projectId: project.id, typeId: type.id, title: 'Install the inverter' });
            const page = await electrical('Linked');
            const a = await canvasClient('max', page.id, headlessCanvasStore(), 'electricalDesign');
            const pv = { ...PV_STRING, props: { ...PV_STRING.props, vocV: 49.5, tempCoeffVocPctPerK: -0.3 } };
            put(a, pv, { ...INVERTER, props: { ...INVERTER.props, workItemId: item.id } }, CONDUCTOR, TERMINAL_START, TERMINAL_END, TITLE_BLOCK);
            put(a, { ...DOCUMENT, meta: { designBasis: { minDesignTempC: -10 }, billOfMaterials: { conductorMarginPct: 10 } } });
            const named = async () => (await prisma.pageItemMention.findMany({ where: { pageId: page.id } })).map((r) => r.workItemId);
            await waitFor(async () => (await named()).includes(item.id), 'the link recorded');
            expect((await listPagesMentioningItem(people.mia!.ctx, item.id)).pages).toEqual([expect.objectContaining({ id: page.id, kind: 'CANVAS' })]);
            await waitFor(async () => (await storedIds(page.id)).includes(TITLE_BLOCK.id) && (await content(page.id)).contentJson?.includes('billOfMaterials') === true, 'the title block and the margin stored');
            // The designer's name is the title block's, never the canvas's searchable text.
            expect((await content(page.id)).plainText).toContain('House roof Sofia B');
            expect((await content(page.id)).plainText).not.toContain('Ana');
            const printed = await printPage(people.mia!.ctx, page.id);
            expect(printed.electrical).not.toBeNull();
            const tables = printed.electrical!.tables;
            expect(tables.titleBlock).toEqual(TITLE_BLOCK.props);
            expect(tables.stringTable.map((r) => [r.id, r.inputs.map((i) => i.terminalId), r.modulesInSeries])).toEqual([[PV_STRING.id, ['mppt-1'], 12]]);
            expect(tables.stringTable[0]!.vocMaxV).toBeGreaterThan(12 * 49.5);
            expect(tables.billOfMaterials.conductorMarginPct).toBe(10);
            expect(tables.billOfMaterials.lines.find((l) => l.kind === 'conductor')).toMatchObject({ lengthM: 18, orderLengthM: 20 });
            expect(printed.electrical!.records.map((r) => r.id)).toContain(INVERTER.id);
            // With the setting off the print view is the canvas's text, as before 4.6d.
            await setElectricalDesignSettings(olive, { enabled: false });
            expect((await printPage(people.mia!.ctx, page.id)).electrical).toBeNull();
        });

        it("an array layout and the drawing's scale are stored; an underlay naming no image of the page is dropped; the print view reads each string's modules on its layouts (4.6e, decision 414)", async () => {
            const page = await electrical('Roof');
            const a = await canvasClient('max', page.id, headlessCanvasStore(), 'electricalDesign');
            put(a, PV_STRING, ARRAY_LAYOUT);
            put(a, { ...DOCUMENT, meta: { scale: { unitsPerMetre: 50 } } });
            // An underlay written straight into the document, its asset naming an attachment of no page here: the store path drops it and its image (4.4c's rule).
            const f = raw('max', page.id);
            await waitFor(() => f.provider.isSynced && f.doc.getMap(CANVAS_RECORDS_MAP).has(ARRAY_LAYOUT.id), 'the forger synced');
            f.doc.transact(() => {
                const map = f.doc.getMap(CANVAS_RECORDS_MAP);
                map.set(ASSET.id, ASSET);
                map.set(IMAGE.id, IMAGE);
            });
            await waitFor(
                async () => (await storedIds(page.id)).includes(ARRAY_LAYOUT.id) && (await content(page.id)).contentJson?.includes('unitsPerMetre') === true,
                'the layout and the scale stored',
            );
            const ids = await storedIds(page.id);
            expect(ids).not.toContain(ASSET.id);
            expect(ids).not.toContain(IMAGE.id);
            const row = await content(page.id);
            expect(row.schemaRevision).toBe(CANVAS_SCHEMA_REVISION);
            expect(row.plainText).toContain('Roof A');
            const printed = await printPage(people.mia!.ctx, page.id);
            const [string] = printed.electrical!.tables.stringTable;
            expect(string).toMatchObject({ id: PV_STRING.id, placedModules: 3, layouts: [{ id: ARRAY_LAYOUT.id, designation: 'Roof A', modules: 3 }] });
            expect(printed.electrical!.records.find((r) => r.id === ARRAY_LAYOUT.id)).toBeDefined();
        });

        it("a multi-line drawing's line style and its core bindings converge and are stored; a whole-terminal binding on it is dropped; the print view reads its strings at their inputs (4.6h, decision 404)", async () => {
            const page = await electrical('Multi line');
            const a = await canvasClient('max', page.id, headlessCanvasStore(), 'electricalDesign');
            const b = await canvasClient('mia', page.id, headlessCanvasStore(), 'electricalDesign');
            put(a, MULTI_LINE_DOCUMENT, PV_STRING, INVERTER);
            await waitFor(() => b.store.has(INVERTER.id), 'the symbols');
            put(b, CONDUCTOR_PLUS, CONDUCTOR_MINUS, TERMINAL_PLUS_START, TERMINAL_PLUS_END, TERMINAL_MINUS_START, TERMINAL_MINUS_END);
            await waitFor(() => a.store.has(TERMINAL_MINUS_END.id), 'the core bindings');
            // A single-line binding written straight into the document: the multi-line drawing's symbols have no `dc` terminal.
            const f = raw('max', page.id);
            await waitFor(() => f.provider.isSynced && f.doc.getMap(CANVAS_RECORDS_MAP).has(TERMINAL_MINUS_END.id), 'the forger synced');
            f.doc.transact(() => {
                const map = f.doc.getMap(CANVAS_RECORDS_MAP);
                map.set(CONDUCTOR.id, CONDUCTOR);
                map.set(TERMINAL_START.id, TERMINAL_START);
            });
            const bindings = [TERMINAL_MINUS_START.id, TERMINAL_MINUS_END.id, TERMINAL_PLUS_START.id, TERMINAL_PLUS_END.id].sort();
            await waitFor(async () => {
                const ids = await storedIds(page.id);
                return ids.includes(CONDUCTOR.id) && bindings.every((id) => ids.includes(id));
            }, 'the store');
            const ids = await storedIds(page.id);
            expect(ids).not.toContain(TERMINAL_START.id);
            const row = await content(page.id);
            expect(row.schemaRevision).toBe(CANVAS_SCHEMA_REVISION);
            expect(row.contentJson).toContain('"lineStyle":"multiLine"');
            const printed = await printPage(people.mia!.ctx, page.id);
            const [string] = printed.electrical!.tables.stringTable;
            expect(string!.inputs.map((i) => i.terminalId)).toEqual(['mppt-1']);
            expect(string!.cables.map((c) => c.id).sort()).toEqual([CONDUCTOR_MINUS.id, CONDUCTOR_PLUS.id]);
        });

        it('turning the setting off keeps every symbol stored and edited on (decision 411); a new electrical canvas is refused', async () => {
            const page = await electrical('Kept');
            const a = await canvasClient('max', page.id, headlessCanvasStore(), 'electricalDesign');
            put(a, PV_STRING);
            await waitFor(async () => (await storedIds(page.id)).includes(PV_STRING.id), 'the first store');
            await setElectricalDesignSettings(people.olive!.ctx, { enabled: false });
            put(a, INVERTER);
            await waitFor(async () => (await storedIds(page.id)).includes(INVERTER.id), 'the store with the setting off');
            expect(await storedIds(page.id)).toContain(PV_STRING.id);
            await expect(createPage(people.olive!.ctx, { projectId: null, title: 'Refused', kind: 'CANVAS', canvasKind: 'ELECTRICAL_DESIGN' })).rejects.toMatchObject({
                details: { reason: 'ELECTRICAL_DESIGN_OFF' },
            });
        });
    });
});
