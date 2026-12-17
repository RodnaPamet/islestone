/**
 * Checklist records, their check results and sign-offs (sub-phase 4.5b;
 * docs/porting/maps/4.5.md, "The model (4.5a, 4.5b)" and "The triggers on a
 * record"; ADR 0018). Every query filters by `tenantId` (RLS also scopes
 * it). `app_user` holds no DELETE on the three tables: a record is
 * cancelled, never deleted.
 *
 * - Every record write takes the record's row `FOR UPDATE` first
 *   ({@link ChecklistRecordRepository.lock}), so the triggers never race
 *   the usecases' own checks.
 * - The only writers of a result's content are {@link insertResult} and
 *   {@link updateResult}, called by `recordCheckResult` alone; the only
 *   writers that repoint or remove one, and the only caller of
 *   {@link setMoveMarker}, are the move's
 *   (`tests/guards/checklist-result-seam.test.ts`,
 *   `checklist-record-move-seam.test.ts`).
 * - Every writer records the record's change notice (4.3a, decision 427).
 *
 * Written fresh for Islestone.
 */
import { Prisma, type CheckResultValue, type ChecklistRecordStatus, type FileCheck } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import { CHECKLIST_CHECKS_MAX, CHECKLIST_SECTIONS_MAX } from '@/lib/checklists/types';
import { ATTACHMENTS_PER_CHECK_RESULT, ITEM_RECORDS_TAKE, type EvidenceCounts } from '@/lib/checklists/record-types';
import { recordNotice } from '@/lib/live/collector';
import { isHeldKey } from '@/lib/storage/keys';

import type { ProjectVisibility } from '../policies/project-visibility';
import type { RequestContext } from '../types';

type Ctx = Pick<RequestContext, 'tenantId' | 'userId'>;

/** A record keeps every result a move removed: far beyond what moves leave behind. */
export const RECORD_RESULTS_TAKE = CHECKLIST_CHECKS_MAX * 8;
/** The PDF sweep's two pages (4.5c), each at most this many records. */
export const PDF_SWEEP_PAGE = 100;
/**
 * How far back the PDF sweep looks (4.5c): a day of retries after a
 * completion, and an hour more. A record whose PDF could not be made in that
 * time is left without one and its page says so; nothing is retried for ever.
 */
export const PDF_SWEEP_WINDOW_MS = 25 * 60 * 60 * 1000;
/**
 * How long after its cut the sweep keeps asking for a send without the PDF
 * (owner decision 554): a week of quarter hours. A record the sweep could not
 * reach in that time (a worker down for a week) is not sent; its page still
 * says no PDF was made.
 */
export const PDF_SEND_WITHOUT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
/** Sign-off rows of one record, superseded ones included. */
export const RECORD_SIGN_OFFS_TAKE = CHECKLIST_SECTIONS_MAX * 16;

/** A record with what its lists and its page name of its checklist, version and project. */
export interface ChecklistRecordHeader {
    id: string;
    projectId: string;
    checklistId: string;
    versionId: string;
    workItemId: string | null;
    name: string | null;
    status: ChecklistRecordStatus;
    recipientListId: string | null;
    startedByUserId: string;
    startedAt: Date;
    completedByUserId: string | null;
    completedAt: Date | null;
    cancelledByUserId: string | null;
    cancelledAt: Date | null;
    contentHash: string | null;
    supersedesChecklistRecordId: string | null;
    version: number;
    versionNumber: number;
    versionContentHash: string;
    checklistName: string;
    checklistCurrentVersionNumber: number;
    checklistProjectId: string | null;
    projectName: string;
    projectKeyPrefix: string;
    projectArchivedAt: Date | null;
}

const HEADER_COLUMNS = Prisma.sql`
    w."id", w."projectId", w."checklistId", w."versionId", w."workItemId", w."name", w."status", w."recipientListId",
    w."startedByUserId", w."startedAt", w."completedByUserId", w."completedAt", w."cancelledByUserId", w."cancelledAt",
    w."contentHash", w."supersedesChecklistRecordId", w."version",
    v."number" AS "versionNumber", v."contentHash" AS "versionContentHash",
    c."name" AS "checklistName", c."currentVersionNumber" AS "checklistCurrentVersionNumber", c."projectId" AS "checklistProjectId",
    p."name" AS "projectName", p."keyPrefix" AS "projectKeyPrefix", p."archivedAt" AS "projectArchivedAt"`;

const HEADER_FROM = Prisma.sql`
    FROM "ChecklistRecord" w
    JOIN "ChecklistVersion" v ON v."id" = w."versionId" AND v."tenantId" = w."tenantId"
    JOIN "Checklist" c ON c."id" = w."checklistId" AND c."tenantId" = w."tenantId"
    JOIN "Project" p ON p."id" = w."projectId" AND p."tenantId" = w."tenantId"`;

/** The record's project is visible to the caller: live, and granted when grants apply. */
function visible(v: ProjectVisibility): Prisma.Sql {
    return v.kind === 'ALL' ? Prisma.sql`p."deletedAt" IS NULL` : Prisma.sql`p."deletedAt" IS NULL AND p."id" = ANY(${[...v.projectIds]}::text[])`;
}

function headerOf(row: ChecklistRecordHeader): ChecklistRecordHeader {
    return { ...row, version: Number(row.version), versionNumber: Number(row.versionNumber), checklistCurrentVersionNumber: Number(row.checklistCurrentVersionNumber) };
}

export interface ChecklistRecordListFilters {
    projectId?: string;
    checklistId?: string;
    status?: ChecklistRecordStatus;
    startedByUserId?: string;
    workItemId?: string;
    startedFrom?: Date;
    startedBefore?: Date;
}

export interface ChecklistRecordCursor {
    startedAt: Date;
    id: string;
}

const sectionSelect = {
    id: true,
    sectionKey: true,
    position: true,
    title: true,
    signOffRequired: true,
    defaultSignerUserId: true,
    contentHash: true,
} satisfies Prisma.ChecklistSectionSelect;

const checkSelect = {
    id: true,
    sectionId: true,
    checkKey: true,
    position: true,
    title: true,
    guidance: true,
    evidenceRequired: true,
    failNeedsWorkItem: true,
    notApplicableAllowed: true,
    workItemTypeId: true,
} satisfies Prisma.ChecklistCheckSelect;

export type ChecklistRecordSectionRow = Prisma.ChecklistSectionGetPayload<{ select: typeof sectionSelect }>;
export type ChecklistRecordCheckRow = Prisma.ChecklistCheckGetPayload<{ select: typeof checkSelect }>;

const resultSelect = {
    id: true,
    recordId: true,
    versionId: true,
    checkId: true,
    removedInVersionNumber: true,
    value: true,
    remark: true,
    workItemId: true,
    workItemOpenedHere: true,
    recordedByUserId: true,
    recordedAt: true,
    version: true,
} satisfies Prisma.CheckResultSelect;

export type CheckResultRow = Prisma.CheckResultGetPayload<{ select: typeof resultSelect }>;

const signOffSelect = {
    id: true,
    recordId: true,
    versionId: true,
    sectionId: true,
    signerUserId: true,
    signedByUserId: true,
    signedAt: true,
    resultsHash: true,
    supersededAt: true,
    carriedFromSignOffId: true,
} satisfies Prisma.ChecklistSignOffSelect;

export type SignOffRow = Prisma.ChecklistSignOffGetPayload<{ select: typeof signOffSelect }>;

/** What a writer names so its notice is complete: the record's project and current version token. */
export interface NoticedChecklistRecord {
    id: string;
    projectId: string;
    version: number;
}

function noticeOfRecord(w: NoticedChecklistRecord) {
    return { kind: 'checklistRecord' as const, op: 'upsert' as const, id: w.id, projectId: w.projectId, version: w.version };
}

/** How a stored file counts as evidence (rule 7): only an available one counts. */
export function evidenceStateOf(file: { check: FileCheck; allowedAt: Date | null; storageKey: string | null }): keyof EvidenceCounts {
    if (file.check === 'PENDING' || !file.storageKey) return 'checking';
    if (isHeldKey(file.storageKey)) return 'held';
    if (file.check === 'CLEAN' || file.allowedAt) return 'available';
    return 'held';
}

export class ChecklistRecordRepository {
    // ─── The record ────────────────────────────────────────────

    /** Lock the record's row for this transaction: the first statement of every record write. */
    static async lock(db: PrismaTx, ctx: Ctx, id: string): Promise<boolean> {
        const rows = await db.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "ChecklistRecord" WHERE "id" = ${id} AND "tenantId" = ${ctx.tenantId} FOR UPDATE`;
        return rows.length === 1;
    }

    /** One record whose project the caller sees (archived projects included), in one statement. */
    static async header(db: PrismaTx, ctx: Ctx, v: ProjectVisibility, id: string): Promise<ChecklistRecordHeader | null> {
        const rows = await db.$queryRaw<ChecklistRecordHeader[]>(Prisma.sql`
            SELECT ${HEADER_COLUMNS} ${HEADER_FROM}
             WHERE w."tenantId" = ${ctx.tenantId} AND w."id" = ${id} AND ${visible(v)}`);
        return rows[0] ? headerOf(rows[0]) : null;
    }

    /** A cancelled record's reason (decrypted by the client's extension). */
    static async cancelReasonOf(db: PrismaTx, ctx: Ctx, id: string): Promise<string | null> {
        const row = await db.checklistRecord.findFirst({ where: { id, tenantId: ctx.tenantId }, select: { cancelReason: true } });
        return row?.cancelReason ?? null;
    }

    /**
     * Checklist records of visible projects, newest first, one page past `take`
     * left to the caller. By project and status on
     * `ChecklistRecord_tenantId_projectId_status_startedAt_idx`, by
     * checklist on `…_checklistId_startedAt_idx`, by item on `…_workItemId_idx`.
     */
    static async list(db: PrismaTx, ctx: Ctx, v: ProjectVisibility, filters: ChecklistRecordListFilters, take: number, cursor?: ChecklistRecordCursor): Promise<ChecklistRecordHeader[]> {
        const where: Prisma.Sql[] = [Prisma.sql`w."tenantId" = ${ctx.tenantId}`, visible(v)];
        if (filters.projectId) where.push(Prisma.sql`w."projectId" = ${filters.projectId}`);
        if (filters.checklistId) where.push(Prisma.sql`w."checklistId" = ${filters.checklistId}`);
        if (filters.status) where.push(Prisma.sql`w."status" = ${filters.status}::"ChecklistRecordStatus"`);
        if (filters.startedByUserId) where.push(Prisma.sql`w."startedByUserId" = ${filters.startedByUserId}`);
        if (filters.workItemId) where.push(Prisma.sql`w."workItemId" = ${filters.workItemId}`);
        if (filters.startedFrom) where.push(Prisma.sql`w."startedAt" >= ${filters.startedFrom}`);
        if (filters.startedBefore) where.push(Prisma.sql`w."startedAt" < ${filters.startedBefore}`);
        if (cursor) where.push(Prisma.sql`(w."startedAt", w."id") < (${cursor.startedAt}, ${cursor.id})`);
        const rows = await db.$queryRaw<ChecklistRecordHeader[]>(Prisma.sql`
            SELECT ${HEADER_COLUMNS} ${HEADER_FROM}
             WHERE ${Prisma.join(where, ' AND ')}
             ORDER BY w."startedAt" DESC, w."id" DESC
             LIMIT ${take}`);
        return rows.map(headerOf);
    }

    /** How many records were run against an item, whatever their project's visibility says (the item is visible). */
    static async countForItem(db: PrismaTx, ctx: Ctx, workItemId: string): Promise<number> {
        return db.checklistRecord.count({ where: { tenantId: ctx.tenantId, workItemId } });
    }

    /**
     * Each record's counts in two grouped statements: its live results
     * by value, and its version's checks.
     */
    static async countsFor(db: PrismaTx, ctx: Ctx, records: ReadonlyArray<{ id: string; versionId: string }>) {
        const out = new Map<string, { checks: number; passed: number; failed: number; notApplicable: number }>();
        if (records.length === 0) return out;
        const ids = records.map((w) => w.id);
        const versionIds = [...new Set(records.map((w) => w.versionId))];
        const [results, checks] = await Promise.all([
            db.checkResult.groupBy({
                by: ['recordId', 'value'],
                where: { tenantId: ctx.tenantId, recordId: { in: ids }, removedInVersionNumber: null },
                _count: { _all: true },
            }),
            db.checklistCheck.groupBy({ by: ['versionId'], where: { tenantId: ctx.tenantId, versionId: { in: versionIds } }, _count: { _all: true } }),
        ]);
        const checkCount = new Map(checks.map((c) => [c.versionId, c._count._all]));
        for (const w of records) out.set(w.id, { checks: checkCount.get(w.versionId) ?? 0, passed: 0, failed: 0, notApplicable: 0 });
        for (const r of results) {
            const row = out.get(r.recordId);
            if (!row) continue;
            if (r.value === 'PASSED') row.passed = r._count._all;
            else if (r.value === 'FAILED') row.failed = r._count._all;
            else row.notApplicable = r._count._all;
        }
        return out;
    }

    static async create(
        db: PrismaTx,
        ctx: Ctx,
        data: {
            projectId: string;
            checklistId: string;
            versionId: string;
            workItemId: string | null;
            name: string | null;
            recipientListId: string | null;
            supersedesChecklistRecordId: string | null;
        },
    ): Promise<{ id: string; version: number }> {
        const row = await db.checklistRecord.create({
            data: { tenantId: ctx.tenantId, ...data, startedByUserId: ctx.userId },
            select: { id: true, version: true },
        });
        recordNotice(db, ctx.tenantId, noticeOfRecord({ id: row.id, projectId: data.projectId, version: row.version }));
        return row;
    }

    /**
     * A write of the record's own row: only while Started and at the
     * version the caller read. Answers how many rows it changed (0: another
     * write won).
     */
    static async updateStarted(
        db: PrismaTx,
        ctx: Ctx,
        w: NoticedChecklistRecord,
        data: Prisma.ChecklistRecordUncheckedUpdateManyInput,
    ): Promise<number> {
        const r = await db.checklistRecord.updateMany({
            where: { id: w.id, tenantId: ctx.tenantId, status: 'STARTED', version: w.version },
            data: { ...data, version: { increment: 1 } },
        });
        if (r.count > 0) recordNotice(db, ctx.tenantId, noticeOfRecord({ ...w, version: w.version + 1 }));
        return r.count;
    }

    /** A completed record of this checklist and project (rule 9's target). */
    static async completedOf(db: PrismaTx, ctx: Ctx, id: string, checklistId: string, projectId: string): Promise<boolean> {
        const row = await db.checklistRecord.findFirst({
            where: { id, tenantId: ctx.tenantId, checklistId, projectId, status: 'COMPLETED' },
            select: { id: true },
        });
        return row !== null;
    }

    /** The records that name this one as the one they correct (rule 9: both show it). */
    static async correctionsOf(db: PrismaTx, ctx: Ctx, id: string): Promise<string[]> {
        const rows = await db.checklistRecord.findMany({
            where: { tenantId: ctx.tenantId, supersedesChecklistRecordId: id },
            orderBy: { startedAt: 'desc' },
            take: 20,
            select: { id: true },
        });
        return rows.map((r) => r.id);
    }

    /**
     * The move marker (decision 468): transaction-local, naming the one
     * record this transaction moves. Called by `moveChecklistRecordToVersion`
     * alone (`tests/guards/checklist-record-move-seam.test.ts`).
     */
    static async setMoveMarker(db: PrismaTx, recordId: string): Promise<void> {
        await db.$executeRaw`SELECT set_config('app.checklist_record_move', ${recordId}, true)`;
    }

    // ─── A version's content ────────────────────────────────────────

    static async versionByNumber(db: PrismaTx, ctx: Ctx, checklistId: string, number: number) {
        return db.checklistVersion.findFirst({
            where: { tenantId: ctx.tenantId, checklistId, number },
            select: { id: true, number: true, contentHash: true },
        });
    }

    /** One version's sections, in order (at most 30). */
    static async versionSections(db: PrismaTx, ctx: Ctx, versionId: string): Promise<ChecklistRecordSectionRow[]> {
        return db.checklistSection.findMany({
            where: { tenantId: ctx.tenantId, versionId },
            orderBy: { position: 'asc' },
            take: CHECKLIST_SECTIONS_MAX,
            select: sectionSelect,
        });
    }

    /** One version's checks, in order (at most 300). */
    static async versionChecks(db: PrismaTx, ctx: Ctx, versionId: string): Promise<ChecklistRecordCheckRow[]> {
        return db.checklistCheck.findMany({
            where: { tenantId: ctx.tenantId, versionId },
            orderBy: { position: 'asc' },
            take: CHECKLIST_CHECKS_MAX,
            select: checkSelect,
        });
    }

    /** The checks some removed results still point at, with their sections' titles. */
    static async checksByIds(db: PrismaTx, ctx: Ctx, ids: readonly string[]) {
        if (ids.length === 0) return [];
        return db.checklistCheck.findMany({
            where: { tenantId: ctx.tenantId, id: { in: [...ids] } },
            take: ids.length,
            select: { id: true, checkKey: true, title: true, section: { select: { title: true } } },
        });
    }

    // ─── Results ────────────────────────────────────────────────────

    /** A record's results, the ones a move removed included. */
    static async results(db: PrismaTx, ctx: Ctx, recordId: string): Promise<CheckResultRow[]> {
        return db.checkResult.findMany({
            where: { tenantId: ctx.tenantId, recordId },
            orderBy: { id: 'asc' },
            take: RECORD_RESULTS_TAKE,
            select: resultSelect,
        });
    }

    static async resultOf(db: PrismaTx, ctx: Ctx, recordId: string, checkId: string): Promise<CheckResultRow | null> {
        return db.checkResult.findFirst({ where: { tenantId: ctx.tenantId, recordId, checkId }, select: resultSelect });
    }

    static async resultById(db: PrismaTx, ctx: Ctx, id: string): Promise<CheckResultRow | null> {
        return db.checkResult.findFirst({ where: { tenantId: ctx.tenantId, id }, select: resultSelect });
    }

    /** A check's first result. Called by `recordCheckResult` alone. */
    static async insertResult(
        db: PrismaTx,
        ctx: Ctx,
        w: NoticedChecklistRecord & { versionId: string },
        data: { checkId: string; value: CheckResultValue; remark: string | null; workItemId: string | null; workItemOpenedHere: boolean; recordedAt: Date },
    ): Promise<CheckResultRow> {
        const row = await db.checkResult.create({
            data: { tenantId: ctx.tenantId, recordId: w.id, versionId: w.versionId, recordedByUserId: ctx.userId, ...data },
            select: resultSelect,
        });
        recordNotice(db, ctx.tenantId, noticeOfRecord(w));
        return row;
    }

    /** A changed result, at the version the caller read; 0 when another write won. Called by `recordCheckResult` alone. */
    static async updateResult(
        db: PrismaTx,
        ctx: Ctx,
        w: NoticedChecklistRecord,
        id: string,
        expectedVersion: number,
        data: { value: CheckResultValue; remark: string | null; workItemId: string | null; workItemOpenedHere: boolean; recordedAt: Date },
    ): Promise<number> {
        const r = await db.checkResult.updateMany({
            where: { id, tenantId: ctx.tenantId, recordId: w.id, version: expectedVersion, removedInVersionNumber: null },
            data: { ...data, recordedByUserId: ctx.userId, version: { increment: 1 } },
        });
        if (r.count > 0) recordNotice(db, ctx.tenantId, noticeOfRecord(w));
        return r.count;
    }

    /** The move: carried results repointed to the new version's checks, in one statement. */
    static async repointResults(db: PrismaTx, ctx: Ctx, w: NoticedChecklistRecord, toVersionId: string, moves: ReadonlyArray<{ resultId: string; toCheckId: string }>): Promise<number> {
        if (moves.length === 0) return 0;
        const pairs = Prisma.join(moves.map((m) => Prisma.sql`(${m.resultId}, ${m.toCheckId})`));
        const n = await db.$executeRaw(Prisma.sql`
            UPDATE "CheckResult" r
               SET "versionId" = ${toVersionId}, "checkId" = m."toCheckId"
              FROM (VALUES ${pairs}) AS m("resultId", "toCheckId")
             WHERE r."tenantId" = ${ctx.tenantId} AND r."recordId" = ${w.id} AND r."id" = m."resultId" AND r."removedInVersionNumber" IS NULL`);
        recordNotice(db, ctx.tenantId, noticeOfRecord(w));
        return n;
    }

    /** The move: the results whose check the new version lacks, kept on their version and marked. */
    static async markResultsRemoved(db: PrismaTx, ctx: Ctx, w: NoticedChecklistRecord, resultIds: readonly string[], removedInVersionNumber: number): Promise<number> {
        if (resultIds.length === 0) return 0;
        const r = await db.checkResult.updateMany({
            where: { tenantId: ctx.tenantId, recordId: w.id, id: { in: [...resultIds] }, removedInVersionNumber: null },
            data: { removedInVersionNumber },
        });
        recordNotice(db, ctx.tenantId, noticeOfRecord(w));
        return r.count;
    }

    /** The results that name a work item: the item's "Opened from" read, on `CheckResult_tenantId_workItemId_idx`. */
    static async resultsNamingItem(db: PrismaTx, ctx: Ctx, workItemId: string) {
        return db.checkResult.findMany({
            where: { tenantId: ctx.tenantId, workItemId, workItemOpenedHere: true },
            orderBy: { recordedAt: 'asc' },
            take: 1,
            select: { id: true, recordId: true, check: { select: { title: true } } },
        });
    }

    // ─── Sign-offs ──────────────────────────────────────────────────

    /** A record's sign-off rows; `live` leaves out the ones a move superseded. */
    static async signOffs(db: PrismaTx, ctx: Ctx, recordId: string, opts: { live: boolean }): Promise<SignOffRow[]> {
        return db.checklistSignOff.findMany({
            where: { tenantId: ctx.tenantId, recordId, ...(opts.live ? { supersededAt: null } : {}) },
            orderBy: { id: 'asc' },
            take: RECORD_SIGN_OFFS_TAKE,
            select: signOffSelect,
        });
    }

    /** One row per section that asks for a sign-off; a carried one (the move's) arrives signed. */
    static async insertSignOffs(
        db: PrismaTx,
        ctx: Ctx,
        w: NoticedChecklistRecord & { versionId: string },
        rows: ReadonlyArray<{
            sectionId: string;
            signerUserId: string | null;
            carried?: { fromSignOffId: string; signedByUserId: string; signedAt: Date; resultsHash: string };
        }>,
    ): Promise<number> {
        if (rows.length === 0) return 0;
        const r = await db.checklistSignOff.createMany({
            data: rows.map((s) => ({
                tenantId: ctx.tenantId,
                recordId: w.id,
                versionId: w.versionId,
                sectionId: s.sectionId,
                signerUserId: s.signerUserId,
                ...(s.carried
                    ? { carriedFromSignOffId: s.carried.fromSignOffId, signedByUserId: s.carried.signedByUserId, signedAt: s.carried.signedAt, resultsHash: s.carried.resultsHash }
                    : {}),
            })),
        });
        recordNotice(db, ctx.tenantId, noticeOfRecord(w));
        return r.count;
    }

    /** Name (or clear) the signer of a live, unsigned sign-off; 0 when it was signed meanwhile. */
    static async setSigner(db: PrismaTx, ctx: Ctx, w: NoticedChecklistRecord, signOffId: string, signerUserId: string | null): Promise<number> {
        const r = await db.checklistSignOff.updateMany({
            where: { id: signOffId, tenantId: ctx.tenantId, recordId: w.id, signedAt: null, supersededAt: null },
            data: { signerUserId },
        });
        if (r.count > 0) recordNotice(db, ctx.tenantId, noticeOfRecord(w));
        return r.count;
    }

    /** The named signer signs; 0 when the row is no longer theirs to sign. */
    static async sign(db: PrismaTx, ctx: Ctx, w: NoticedChecklistRecord, signOffId: string, signedAt: Date, resultsHash: string): Promise<number> {
        const r = await db.checklistSignOff.updateMany({
            where: { id: signOffId, tenantId: ctx.tenantId, recordId: w.id, signerUserId: ctx.userId, signedAt: null, supersededAt: null },
            data: { signedByUserId: ctx.userId, signedAt, resultsHash },
        });
        if (r.count > 0) recordNotice(db, ctx.tenantId, noticeOfRecord(w));
        return r.count;
    }

    /** The move: every live row of the version the record leaves becomes history. */
    static async supersedeSignOffs(db: PrismaTx, ctx: Ctx, w: NoticedChecklistRecord, ids: readonly string[], at: Date): Promise<number> {
        if (ids.length === 0) return 0;
        const r = await db.checklistSignOff.updateMany({
            where: { tenantId: ctx.tenantId, recordId: w.id, id: { in: [...ids] }, supersededAt: null },
            data: { supersededAt: at },
        });
        recordNotice(db, ctx.tenantId, noticeOfRecord(w));
        return r.count;
    }

    /**
     * Rule 11: a removed member's name cleared from the live, unsigned
     * sign-offs of Started records, in ONE statement that takes only the
     * sign-off rows (never a record's lock: a record write that
     * waits for the membership would otherwise deadlock the removal).
     */
    static async clearSignerOf(db: PrismaTx, ctx: Ctx, userId: string) {
        const rows = await db.$queryRaw<Array<{ id: string; recordId: string; sectionId: string; projectId: string; version: number; startedByUserId: string }>>`
            UPDATE "ChecklistSignOff" o
               SET "signerUserId" = NULL
              FROM "ChecklistRecord" w
             WHERE o."tenantId" = ${ctx.tenantId} AND o."signerUserId" = ${userId} AND o."signedAt" IS NULL AND o."supersededAt" IS NULL
               AND w."id" = o."recordId" AND w."tenantId" = o."tenantId" AND w."status" = 'STARTED'
         RETURNING o."id", o."recordId", o."sectionId", w."projectId", w."version", w."startedByUserId"`;
        const seen = new Set<string>();
        for (const row of rows) {
            if (seen.has(row.recordId)) continue;
            seen.add(row.recordId);
            recordNotice(db, ctx.tenantId, noticeOfRecord({ id: row.recordId, projectId: row.projectId, version: Number(row.version) }));
        }
        return rows.map((r) => ({ ...r, version: Number(r.version) }));
    }

    /** The titles a sign-off bell names: its section's, and its record's header parts. */
    static async signOffFacts(db: PrismaTx, ctx: Ctx, signOffIds: readonly string[]) {
        if (signOffIds.length === 0) return [];
        return db.$queryRaw<Array<{ id: string; recordId: string; signerUserId: string | null; startedByUserId: string; sectionTitle: string; recordName: string | null; checklistName: string; projectName: string }>>`
            SELECT o."id", o."recordId", o."signerUserId", w."startedByUserId", s."title" AS "sectionTitle", w."name" AS "recordName",
                   c."name" AS "checklistName", p."name" AS "projectName"
              FROM "ChecklistSignOff" o
              JOIN "ChecklistRecord" w ON w."id" = o."recordId" AND w."tenantId" = o."tenantId"
              JOIN "ChecklistSection" s ON s."id" = o."sectionId" AND s."tenantId" = o."tenantId"
              JOIN "Checklist" c ON c."id" = w."checklistId" AND c."tenantId" = w."tenantId"
              JOIN "Project" p ON p."id" = w."projectId" AND p."tenantId" = w."tenantId"
             WHERE o."tenantId" = ${ctx.tenantId} AND o."id" = ANY(${[...signOffIds]}::text[])`;
    }

    /** The workspace's slug, for a bell's link when the context carries none (a job's). */
    /** The workspace's name and slug (a checklist record's PDF names the workspace and links to the record). */
    static async workspaceOf(db: PrismaTx, ctx: Ctx): Promise<{ name: string; slug: string } | null> {
        return db.tenant.findFirst({ where: { id: ctx.tenantId }, select: { name: true, slug: true } });
    }

    static async tenantSlug(db: PrismaTx, ctx: Ctx): Promise<string | null> {
        return (await db.tenant.findFirst({ where: { id: ctx.tenantId }, select: { slug: true } }))?.slug ?? null;
    }

    /** The project of a check result's record (an evidence file's read asks its visibility). */
    static async evidenceProjectOf(db: PrismaTx, ctx: Ctx, checkResultId: string) {
        const rows = await db.$queryRaw<Array<{ recordId: string; projectId: string; projectLive: boolean }>>`
            SELECT w."id" AS "recordId", w."projectId", (p."deletedAt" IS NULL) AS "projectLive"
              FROM "CheckResult" r
              JOIN "ChecklistRecord" w ON w."id" = r."recordId" AND w."tenantId" = r."tenantId"
              JOIN "Project" p ON p."id" = w."projectId" AND p."tenantId" = w."tenantId"
             WHERE r."tenantId" = ${ctx.tenantId} AND r."id" = ${checkResultId}`;
        return rows[0] ?? null;
    }

    /** The project of a checklist record (its PDF's read asks its visibility, 4.5c). */
    static async recordProjectOf(db: PrismaTx, ctx: Ctx, recordId: string) {
        const rows = await db.$queryRaw<Array<{ projectId: string; projectLive: boolean }>>`
            SELECT w."projectId", (p."deletedAt" IS NULL) AS "projectLive"
              FROM "ChecklistRecord" w
              JOIN "Project" p ON p."id" = w."projectId" AND p."tenantId" = w."tenantId"
             WHERE w."tenantId" = ${ctx.tenantId} AND w."id" = ${recordId}`;
        return rows[0] ?? null;
    }

    /**
     * Every live evidence file of a record, by result, with what the
     * file check says and (for the hashes) its SHA-256: one statement on
     * `Attachment_tenantId_checkResultId_idx` under the record's results.
     * The results' ids are an array taken first (`= ANY (ARRAY(…))`, an
     * init plan on `CheckResult_tenantId_recordId_idx`, bounded and ordered as
     * `results` reads them), so the attachment index is probed by
     * `checkResultId`: an `IN (SELECT …)` let the planner walk it by its
     * `tenantId` prefix over the whole workspace's evidence and merge-join
     * (issue #219, as `evidenceFilesOf`).
     */
    static async evidenceOf(db: PrismaTx, ctx: Ctx, recordId: string) {
        const rows = await db.$queryRaw<Array<{ checkResultId: string; check: FileCheck; allowedAt: Date | null; storageKey: string | null; sha256: string | null }>>`
            SELECT a."checkResultId", f."check", f."allowedAt", f."storageKey", f."sha256"
              FROM "Attachment" a
              JOIN "StoredFile" f ON f."id" = a."storedFileId" AND f."tenantId" = a."tenantId"
             WHERE a."tenantId" = ${ctx.tenantId} AND a."deletedAt" IS NULL AND a."parent" = 'CHECK_RESULT'
               AND a."checkResultId" = ANY (ARRAY(
                   SELECT r."id" FROM "CheckResult" r
                    WHERE r."tenantId" = ${ctx.tenantId} AND r."recordId" = ${recordId}
                    ORDER BY r."id"
                    LIMIT ${RECORD_RESULTS_TAKE}))`;
        const counts = new Map<string, EvidenceCounts>();
        const hashes = new Map<string, string[]>();
        for (const row of rows) {
            const c = counts.get(row.checkResultId) ?? { available: 0, checking: 0, held: 0 };
            const state = evidenceStateOf(row);
            c[state]++;
            counts.set(row.checkResultId, c);
            if (state === 'available' && row.sha256) hashes.set(row.checkResultId, [...(hashes.get(row.checkResultId) ?? []), row.sha256]);
        }
        return { counts, hashes };
    }

    /** How many files a result holds, with uploads on their way to it (the per-result cap). */
    static async countEvidence(db: PrismaTx, ctx: Ctx, checkResultId: string, now: Date): Promise<number> {
        const [attached, inFlight] = await Promise.all([
            db.attachment.count({ where: { tenantId: ctx.tenantId, checkResultId, parent: 'CHECK_RESULT', deletedAt: null } }),
            db.fileUpload.count({ where: { tenantId: ctx.tenantId, checkResultId, parent: 'CHECK_RESULT', storedFileId: null, failure: null, expiresAt: { gt: now } } }),
        ]);
        return attached + inFlight;
    }

    /**
     * Whether evidence may be added to or removed from a result now: its
     * record Started, the result live, its section open and not signed.
     * The record's row is locked first, so the answer holds until the
     * caller's write (the trigger `check_result_attachment_frozen` holds the
     * same rule). `null` when the result is gone.
     */
    static async lockEvidenceTarget(db: PrismaTx, ctx: Ctx, checkResultId: string) {
        const found = await db.$queryRaw<Array<{ recordId: string }>>`
            SELECT "recordId" FROM "CheckResult" WHERE "tenantId" = ${ctx.tenantId} AND "id" = ${checkResultId}`;
        if (!found[0]) return null;
        if (!(await ChecklistRecordRepository.lock(db, ctx, found[0].recordId))) return null;
        const rows = await db.$queryRaw<
            Array<{ recordId: string; projectId: string; version: number; status: ChecklistRecordStatus; checkId: string; removed: boolean; signed: boolean; waiting: boolean; projectLive: boolean; projectArchived: boolean }>
        >`
            SELECT w."id" AS "recordId", w."projectId", w."version", w."status", r."checkId",
                   (r."removedInVersionNumber" IS NOT NULL) AS "removed",
                   EXISTS (SELECT 1 FROM "ChecklistSignOff" o
                            WHERE o."recordId" = w."id" AND o."sectionId" = c."sectionId"
                              AND o."supersededAt" IS NULL AND o."signedAt" IS NOT NULL) AS "signed",
                   EXISTS (SELECT 1 FROM "ChecklistSignOff" o
                             JOIN "ChecklistSection" s2 ON s2."id" = o."sectionId"
                            WHERE o."recordId" = w."id" AND o."supersededAt" IS NULL AND o."signedAt" IS NULL
                              AND s2."position" < s."position") AS "waiting",
                   (p."deletedAt" IS NULL) AS "projectLive",
                   (p."archivedAt" IS NOT NULL) AS "projectArchived"
              FROM "CheckResult" r
              JOIN "ChecklistRecord" w ON w."id" = r."recordId"
              JOIN "ChecklistCheck" c ON c."id" = r."checkId" AND c."versionId" = r."versionId"
              JOIN "ChecklistSection" s ON s."id" = c."sectionId"
              JOIN "Project" p ON p."id" = w."projectId" AND p."tenantId" = w."tenantId"
             WHERE r."tenantId" = ${ctx.tenantId} AND r."id" = ${checkResultId}`;
        const row = rows[0];
        if (!row) return null;
        return {
            ...row,
            version: Number(row.version),
            writable: row.status === 'STARTED' && !row.removed && !row.signed && !row.waiting && row.projectLive && !row.projectArchived,
        };
    }

    /** The record's notice after its evidence changed (the attachment's own writer records the item part's). */
    static touched(db: PrismaTx, ctx: Ctx, w: NoticedChecklistRecord): void {
        recordNotice(db, ctx.tenantId, noticeOfRecord(w));
    }
    // ─── The PDF (4.5c) ─────────────────────────────────────────────

    /** Whether a record is there and completed (a PDF upload's parent, checked when the file check claims it). */
    static async isCompleted(db: PrismaTx, ctx: Ctx, id: string): Promise<boolean> {
        const row = await db.checklistRecord.findFirst({ where: { id, tenantId: ctx.tenantId }, select: { status: true } });
        return row?.status === 'COMPLETED';
    }

    /**
     * A record's PDFs, the removed one of a re-render included (at most
     * `PDF_RENDERS_MAX`), oldest first, on `Attachment_tenantId_checklistRecordId_idx`.
     */
    static async generatedPdfsOf(db: PrismaTx, ctx: Ctx, recordId: string) {
        return db.attachment.findMany({
            where: { tenantId: ctx.tenantId, checklistRecordId: recordId, parent: 'CHECKLIST_RECORD', placement: 'GENERATED' },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: 10,
            select: {
                id: true,
                deletedAt: true,
                createdAt: true,
                storedFile: { select: { id: true, check: true, allowedAt: true, storageKey: true, byteCount: true, sha256: true } },
            },
        });
    }

    /**
     * Every live evidence file of a record's results, the removed results'
     * included, with its decrypted name (the PDF lists each), bounded by the
     * results' own bound times the per-result cap. Two reads, so the read
     * follows the record and not the workspace (issue #219): the record's
     * result ids on `CheckResult_tenantId_recordId_idx` (the same rows
     * `results` reads), then their attachments by those ids, each probed on
     * `Attachment_tenantId_checkResultId_idx`. A relation filter
     * (`checkResult: { recordId }`) let the planner walk that index by its
     * `tenantId` prefix over every result's attachment in the workspace and
     * merge-join, which grew about tenfold from the 10k seed to the 100k.
     */
    static async evidenceFilesOf(db: PrismaTx, ctx: Ctx, recordId: string) {
        const results = await db.checkResult.findMany({
            where: { tenantId: ctx.tenantId, recordId },
            orderBy: { id: 'asc' },
            take: RECORD_RESULTS_TAKE,
            select: { id: true },
        });
        if (results.length === 0) return [];
        return db.attachment.findMany({
            where: { tenantId: ctx.tenantId, parent: 'CHECK_RESULT', deletedAt: null, checkResultId: { in: results.map((r) => r.id) } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: RECORD_RESULTS_TAKE * ATTACHMENTS_PER_CHECK_RESULT,
            select: {
                id: true,
                checkResultId: true,
                storedFile: {
                    select: { id: true, fileName: true, byteCount: true, sha256: true, check: true, allowedAt: true, storageKey: true, contentType: true, previewKey: true, provider: true },
                },
            },
        });
    }

    /**
     * The PDF sweep's page, across live workspaces (as the drain's login role):
     * completed records with no live PDF since `completedBefore`, oldest first,
     * and live PDFs whose check could not finish, not allowed, rendered once
     * (the sweep renders each again once), both no older than `since`
     * (`PDF_SWEEP_WINDOW_MS`). Bounded by `PDF_SWEEP_PAGE` each; each half
     * walks its own partial index (`ChecklistRecord_pdf_sweep`,
     * `Attachment_generated_pdfs`), so a quarter hour's sweep never reads a
     * workspace's older records or files.
     */
    static async pdfSweepPage(db: PrismaTx, completedBefore: Date, since: Date): Promise<Array<{ tenantId: string; recordId: string; rerender: boolean }>> {
        return db.$queryRaw<Array<{ tenantId: string; recordId: string; rerender: boolean }>>`
            (SELECT w."tenantId", w."id" AS "recordId", false AS "rerender"
               FROM "ChecklistRecord" w
               JOIN "Tenant" t ON t."id" = w."tenantId" AND t."deletedAt" IS NULL
              WHERE w."status" = 'COMPLETED' AND w."completedAt" <= ${completedBefore} AND w."completedAt" >= ${since}
                AND NOT EXISTS (SELECT 1 FROM "Attachment" a
                                 WHERE a."tenantId" = w."tenantId" AND a."checklistRecordId" = w."id"
                                   AND a."placement" = 'GENERATED' AND a."deletedAt" IS NULL)
              ORDER BY w."completedAt"
              LIMIT ${PDF_SWEEP_PAGE})
            UNION ALL
            (SELECT a."tenantId", a."checklistRecordId" AS "recordId", true AS "rerender"
               FROM "Attachment" a
               JOIN "StoredFile" f ON f."id" = a."storedFileId" AND f."tenantId" = a."tenantId"
               JOIN "Tenant" t ON t."id" = a."tenantId" AND t."deletedAt" IS NULL
              WHERE a."placement" = 'GENERATED' AND a."deletedAt" IS NULL AND a."checklistRecordId" IS NOT NULL
                AND a."createdAt" >= ${since}
                AND f."check" = 'UNCHECKED' AND f."allowedAt" IS NULL
                AND NOT EXISTS (SELECT 1 FROM "Attachment" b
                                 WHERE b."tenantId" = a."tenantId" AND b."checklistRecordId" = a."checklistRecordId"
                                   AND b."placement" = 'GENERATED' AND b."id" <> a."id")
              ORDER BY a."createdAt"
              LIMIT ${PDF_SWEEP_PAGE})`;
    }

    /**
     * The sweep's sends without the PDF (owner decision 554), across live
     * workspaces (as the drain's login role): completed records with no live
     * PDF, completed at or before `completedBefore` (the window's end, or ten
     * minutes after completion when the deployment has no store) and no
     * earlier than `since`, that were not sent (no `CHECKLIST_RECORD_SENT` in
     * their audit trail, on `AuditLog_tenantId_entityId_createdAt_idx`), oldest
     * first, at most `PDF_SWEEP_PAGE`. Walks `ChecklistRecord_pdf_sweep`.
     */
    static async sendWithoutPdfPage(db: PrismaTx, completedBefore: Date, since: Date): Promise<Array<{ tenantId: string; recordId: string }>> {
        return db.$queryRaw<Array<{ tenantId: string; recordId: string }>>`
            SELECT w."tenantId", w."id" AS "recordId"
              FROM "ChecklistRecord" w
              JOIN "Tenant" t ON t."id" = w."tenantId" AND t."deletedAt" IS NULL
             WHERE w."status" = 'COMPLETED' AND w."completedAt" <= ${completedBefore} AND w."completedAt" >= ${since}
               AND NOT EXISTS (SELECT 1 FROM "Attachment" a
                                WHERE a."tenantId" = w."tenantId" AND a."checklistRecordId" = w."id"
                                  AND a."placement" = 'GENERATED' AND a."deletedAt" IS NULL)
               AND NOT EXISTS (SELECT 1 FROM "AuditLog" l
                                WHERE l."tenantId" = w."tenantId" AND l."entityId" = w."id" AND l."action" = 'CHECKLIST_RECORD_SENT')
             ORDER BY w."completedAt"
             LIMIT ${PDF_SWEEP_PAGE}`;
    }

    /**
     * Serialise the sends of one record for this transaction, then say whether
     * it was sent already (`CHECKLIST_RECORD_SENT` in its audit trail, on
     * `AuditLog_tenantId_entityId_createdAt_idx`): a completed record is sent
     * once, however often its PDF's check is asked again.
     */
    static async lockSendAndCheck(db: PrismaTx, ctx: Ctx, recordId: string): Promise<{ sent: boolean }> {
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`checklist-record-send:${ctx.tenantId}:${recordId}`}))`;
        const rows = await db.$queryRaw<Array<{ one: number }>>`
            SELECT 1 AS "one" FROM "AuditLog"
             WHERE "tenantId" = ${ctx.tenantId} AND "entityId" = ${recordId} AND "action" = 'CHECKLIST_RECORD_SENT'
             LIMIT 1`;
        return { sent: rows.length > 0 };
    }

    /** The record's notice: its PDF was filed or its check changed (the record's page shows it). */
    static touchedPdf(db: PrismaTx, ctx: Ctx, w: NoticedChecklistRecord): void {
        recordNotice(db, ctx.tenantId, noticeOfRecord(w));
    }
}

export { ITEM_RECORDS_TAKE };
