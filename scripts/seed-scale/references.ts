/**
 * The scale seed's page references and canvases (issue #137; owner decisions
 * 447 and 512; `docs/porting/maps/4.2.md`, "Performance"), so "Mentioned in
 * pages and canvases" (`PageItemMentionRepository.pagesNaming`) and the
 * chips' reads (`GET /work-items/refs`, `GET /pages/refs`) meet real volume:
 *
 *   - **Text pages' references**: about 30 % of the live text pages name one
 *     to four work items (`PageItemMention`, as the store path records a
 *     page's item mentions: a project's page names items of its project, a
 *     workspace page items of any), first seen after the page was made; about
 *     10 % mention one or two people (`Mention` rows with `pageId`, each a
 *     writer other than the page's author, as `recordPageMentions` admits).
 *     Written in bulk as the superuser, as 4.1a's pages are; the bodies' text
 *     is unchanged (the rows are the authority, decision 129).
 *   - **Canvases**: 50 per 10,000 items of the workspace (500 at 100k), each
 *     at the top level of a project's tree in turn, each holding 200 shapes:
 *     20 work item shapes (19 of its project's live items and the workspace's
 *     "hot" item, the project `AA`'s first live item, which every canvas
 *     names), 20 connectors joining shapes with their bindings, and 160
 *     stickies, rectangles and text shapes with words. The page and its empty
 *     content row are written in bulk as a create writes them; the drawing is
 *     stored through the collaboration server's store path
 *     (`storeCanvasContent`): the state, the validated projection, the
 *     `PageItemMention` rows and the body's search vector, all as an editor's
 *     store writes them.
 *
 * Every part reads its own random stream, so the rows 4.1a and 4.1f seeded
 * are the ones they were. `verify.ts` counts them on every run.
 *
 * Written fresh for Islestone.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import * as Y from 'yjs';

import { keysBetween } from '../../src/app-layer/domain/fractional-index';
import { storeCanvasContent } from '../../src/app-layer/usecases/page-collaboration';
import { CANVAS_META_MAP, CANVAS_META_REVISION, CANVAS_RECORDS_MAP, CANVAS_SCHEMA_REVISION } from '../../src/lib/canvas/schema';

import { stream, type Rng } from './random';
import { shortText, title } from './text';
import type { SeedEnv, SeedWorkspace } from './workspace';
import { DAY_MS } from './workspace';

export const REFERENCE_RATIOS = {
    /** Share of live text pages naming work items, one to four each. */
    namingItems: 0.3,
    /** Share of live text pages mentioning people, one or two each. */
    mentioningPeople: 0.1,
    /** Canvases per 10,000 items of the workspace (decision 512: 50 at 10k). */
    canvasesPer10k: 50,
    /** Shapes on each canvas, of which work item shapes and connectors. */
    canvasShapes: 200,
    canvasItemShapes: 20,
    canvasConnectors: 20,
} as const;

/** How many canvases a workspace of `items` items holds: at least one. */
export function canvasCount(items: number): number {
    return Math.max(1, Math.round((items * REFERENCE_RATIOS.canvasesPer10k) / 10_000));
}

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** tldraw's fractional index for the i-th shape (1-based): `b` and two digits, an integer key in tldraw's format. */
const shapeIndex = (i: number) => `b${DIGITS[Math.floor(i / 62)]}${DIGITS[i % 62]}`;

const richText = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const base = (id: string, i: number, x: number, y: number) => ({ id, typeName: 'shape', x, y, rotation: 0, index: shapeIndex(i), parentId: 'page:page', isLocked: false, opacity: 1, meta: {} });

/** One canvas's records: 200 shapes on a grid, 20 of them work items, 20 connectors with their bindings. */
export function canvasRecords(rng: Rng, itemIds: readonly string[]): Array<Record<string, unknown>> {
    const { canvasShapes, canvasItemShapes, canvasConnectors } = REFERENCE_RATIOS;
    const drawn = canvasShapes - canvasConnectors;
    const records: Array<Record<string, unknown>> = [
        { id: 'document:document', typeName: 'document', gridSize: 10, name: '', meta: {} },
        { id: 'page:page', typeName: 'page', name: 'Page 1', index: 'a1', meta: {}  },
    ];
    const ids: string[] = [];
    for (let i = 0; i < drawn; i++) {
        const x = (i % 15) * 300;
        const y = Math.floor(i / 15) * 220;
        if (i < canvasItemShapes) {
            const id = `shape:item${i}`;
            records.push({ ...base(id, i + 1, x, y), type: 'workItem', props: { workItemId: itemIds[i % itemIds.length]!, w: 240, h: 96 } });
            ids.push(id);
            continue;
        }
        const kind = rng.int(0, 2);
        const text = shortText(rng).slice(0, 200);
        const id = `shape:s${i}`;
        if (kind === 0) {
            records.push({
                ...base(id, i + 1, x, y),
                type: 'note',
                props: { color: 'yellow', labelColor: 'black', size: 'm', font: 'draw', fontSizeAdjustment: 0, align: 'middle', verticalAlign: 'middle', growY: 0, url: '', richText: richText(text), scale: 1 },
            });
        } else if (kind === 1) {
            records.push({
                ...base(id, i + 1, x, y),
                type: 'geo',
                props: {
                    geo: 'rectangle', dash: 'draw', url: '', w: 200, h: 120, growY: 0, scale: 1, labelColor: 'black',
                    color: 'black', fill: 'none', size: 'm', font: 'draw', align: 'middle', verticalAlign: 'middle', richText: richText(text),
                },
            });
        } else {
            records.push({
                ...base(id, i + 1, x, y),
                type: 'text',
                props: { color: 'black', size: 'm', font: 'draw', textAlign: 'start', w: 200, richText: richText(text), scale: 1, autoSize: true },
            });
        }
        ids.push(id);
    }
    for (let c = 0; c < canvasConnectors; c++) {
        const id = `shape:arrow${c}`;
        const from = ids[rng.int(0, ids.length - 1)]!;
        let to = ids[rng.int(0, ids.length - 1)]!;
        if (to === from) to = ids[(ids.indexOf(from) + 1) % ids.length]!;
        records.push({
            ...base(id, drawn + c + 1, 0, 0),
            type: 'arrow',
            props: {
                kind: 'arc', labelColor: 'black', color: 'black', fill: 'none', dash: 'draw', size: 'm', arrowheadStart: 'none',
                arrowheadEnd: 'arrow', font: 'draw', start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, bend: 0, text: '',
                labelPosition: 0.5, scale: 1, elbowMidPoint: 0.5,
            },
        });
        for (const [terminal, toId] of [['start', from], ['end', to]] as const) {
            records.push({
                id: `binding:${c}${terminal}`, typeName: 'binding', type: 'arrow', fromId: id, toId,
                props: { terminal, normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: 'none' }, meta: {},
            });
        }
    }
    return records;
}

/** A canvas document's encoded state holding `records` at the current revision. */
function canvasState(records: ReadonlyArray<Record<string, unknown>>): Uint8Array {
    const doc = new Y.Doc();
    try {
        doc.transact(() => {
            const map = doc.getMap(CANVAS_RECORDS_MAP);
            for (const r of records) map.set(r.id as string, r);
            doc.getMap(CANVAS_META_MAP).set(CANVAS_META_REVISION, CANVAS_SCHEMA_REVISION);
        });
        return Y.encodeStateAsUpdate(doc);
    } finally {
        doc.destroy();
    }
}

interface LivePage {
    id: string;
    projectId: string | null;
    createdAt: Date;
    createdByUserId: string;
}

/** Every page reference and canvas of one workspace (module docblock). */
export async function seedPageReferences(env: SeedEnv, bulk: PrismaClient, ws: SeedWorkspace): Promise<void> {
    const rng = stream(env.seed, `${ws.slug}:page-references`);
    // Each project's live items in key order, at most 2,000 (the references draw from them).
    const itemsByProject = new Map<string, string[]>();
    for (const project of ws.projects) {
        // guardrail-allow: n+1 — one bounded read per project, bounded by the workspace's projects.
        const rows = await bulk.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "WorkItem" WHERE "tenantId" = ${ws.tenantId} AND "projectId" = ${project.id} AND "deletedAt" IS NULL
            ORDER BY "number" LIMIT 2000`;
        itemsByProject.set(project.id, rows.map((r) => r.id));
    }
    const allItems = [...itemsByProject.values()].flat();
    const hotItem = itemsByProject.get(ws.projects[0]!.id)![0]!;

    // Text pages' references and mentions.
    const pages = await bulk.$queryRaw<LivePage[]>`
        SELECT "id", "projectId", "createdAt", "createdByUserId" FROM "Page"
        WHERE "tenantId" = ${ws.tenantId} AND "deletedAt" IS NULL AND "kind" = 'TEXT' ORDER BY "id"`;
    const mentions: Prisma.PageItemMentionCreateManyInput[] = [];
    const people: Prisma.MentionCreateManyInput[] = [];
    const seenAt = (p: LivePage) => new Date(Math.min(env.anchor.getTime(), p.createdAt.getTime() + rng.int(0, 20) * DAY_MS));
    for (const p of pages) {
        if (rng.chance(REFERENCE_RATIOS.namingItems)) {
            const pool = p.projectId ? itemsByProject.get(p.projectId)! : allItems;
            for (const workItemId of rng.sample(pool, Math.min(pool.length, rng.int(1, 4)))) {
                mentions.push({ tenantId: ws.tenantId, pageId: p.id, workItemId, firstSeenAt: seenAt(p) });
            }
        }
        if (rng.chance(REFERENCE_RATIOS.mentioningPeople)) {
            const others = ws.writers.filter((m) => m.userId !== p.createdByUserId);
            for (const m of rng.sample(others, Math.min(others.length, rng.int(1, 2)))) {
                people.push({ id: rng.id(), tenantId: ws.tenantId, pageId: p.id, mentionedUserId: m.userId, mentionedById: p.createdByUserId, createdAt: seenAt(p) });
            }
        }
    }
    await bulk.$transaction(
        async (tx) => {
            for (let i = 0; i < mentions.length; i += 5_000) await tx.pageItemMention.createMany({ data: mentions.slice(i, i + 5_000) });
            for (let i = 0; i < people.length; i += 5_000) await tx.mention.createMany({ data: people.slice(i, i + 5_000) });
        },
        { timeout: 120_000 },
    );

    // Canvases: one per project in turn, at the top level of its tree after its pages.
    const total = canvasCount(ws.projects.reduce((n, p) => n + p.size, 0));
    const perProject = new Map<string, number>();
    for (let c = 0; c < total; c++) {
        const id = ws.projects[c % ws.projects.length]!.id;
        perProject.set(id, (perProject.get(id) ?? 0) + 1);
    }
    const canvases: Array<{ id: string; projectId: string }> = [];
    const rows: Prisma.PageCreateManyInput[] = [];
    const contents: Prisma.PageContentCreateManyInput[] = [];
    for (const [projectId, n] of perProject) {
        // guardrail-allow: n+1 — one bounded read per project, bounded by the workspace's projects.
        const [last] = await bulk.$queryRaw<Array<{ key: string | null }>>`
            SELECT max("sortKey" COLLATE "C") AS "key" FROM "Page" WHERE "tenantId" = ${ws.tenantId} AND "projectId" = ${projectId} AND "parentId" IS NULL`;
        const keys = keysBetween(last?.key ?? null, null, n);
        for (const sortKey of keys) {
            const createdAt = new Date(env.anchor.getTime() - rng.int(5, 200) * DAY_MS);
            const page = { id: rng.id(), projectId };
            canvases.push(page);
            rows.push({
                id: page.id,
                tenantId: ws.tenantId,
                projectId,
                parentId: null,
                sortKey,
                title: `Board: ${title(rng)}`.slice(0, 200),
                kind: 'CANVAS',
                createdByUserId: rng.pick(ws.writers).userId,
                createdAt,
                updatedAt: createdAt,
            });
            contents.push({ id: rng.id(), pageId: page.id, tenantId: ws.tenantId, updatedAt: createdAt });
        }
    }
    await bulk.$transaction(async (tx) => {
        await tx.page.createMany({ data: rows });
        await tx.pageContent.createMany({ data: contents });
    });
    let stored = 0;
    for (const canvas of canvases) {
        const pool = itemsByProject.get(canvas.projectId)!.filter((id) => id !== hotItem);
        const items = [hotItem, ...rng.sample(pool, Math.min(pool.length, REFERENCE_RATIOS.canvasItemShapes - 1))];
        // guardrail-allow: n+1 — one store per canvas, as an editor's store writes it; bounded by canvasCount.
        const outcome = await storeCanvasContent({ tenantId: ws.tenantId, pageId: canvas.id, state: canvasState(canvasRecords(rng, items)), auditFor: [] });
        const dropped = Object.values(outcome.drops).reduce((n, d) => n + d, 0);
        if (!outcome.stored || dropped > 0) throw new Error(`seed: a canvas was not stored whole (${JSON.stringify(outcome.over ?? outcome.drops)})`);
        stored += 1;
    }
    env.log(`${ws.slug}: ${mentions.length} page item references, ${people.length} page mentions, ${stored} canvases`);
}

