/**
 * Jira Cloud import, end to end against a real Postgres and a fake Jira site
 * (sub-phase 5.5b; docs/imports.md, "Jira Cloud"; owner decisions 719 to
 * 736; Hardening H5 on Jira). The site is `tests/fixtures/import/jira-site.ts`
 * served at `safeFetch` by `tests/helpers/fake-import-provider.ts`: no test
 * reaches a real host. The chain's jobs run as the worker runs them, the
 * queue replaced by a recorder.
 *
 * What it holds:
 *
 *   - connecting checks the site and the token (a classic token on the
 *     site, a scoped one on Atlassian's gateway), stores neither in clear,
 *     and a refused token stores nothing;
 *   - the dry run reads the site a page at a time (a throttled page waits
 *     and is read again), the comments the search did not carry and the
 *     changelogs in bulk, and its counts equal the import's, kind by kind
 *     and outcome by outcome, for items, comments, the project, the cycle,
 *     the milestone, labels, relations and attachments, every refused row
 *     by its code;
 *   - the attachments come through the one media hop without the source's
 *     credential, through 4.4's path, the file check queued;
 *   - import again changes nothing (all UNCHANGED);
 *   - a refused credential, an unreadable answer, a redirect elsewhere and
 *     a removed source each stop the import with their code;
 *   - the daily expiry removes an unused source and keeps one in use.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { PrismaClient } from '@prisma/client';

import { buildTenantSystemJobContext } from '@/app-layer/context-system';
import { checkUpload } from '@/app-layer/usecases/file-check';
import { connectJiraSource, createJiraImport, listImportSources, processImportSourceExpiry, readImportSourceCatalogue, removeImportSource } from '@/app-layer/usecases/import/import-source';
import { processImportDryRun, processImportWrite } from '@/app-layer/usecases/import/import-run';
import { getWorkImport, listImportPeople, requestDryRun, resumeImport, setImportMapping, setImportPeople, startImport, stopImport } from '@/app-layer/usecases/import/work-import';
import { listWorkItemTypes } from '@/app-layer/usecases/work-item-type';
import { verifyAuditChain } from '@/lib/audit';
import { FakeScanner } from '@/lib/files/fake-scanner';
import { sameCounts } from '@/lib/import/counts';
import { suggestJiraLinks, suggestJiraPriorities, suggestJiraStatuses, suggestJiraTypes, type JiraMapping } from '@/lib/import/jira-mapping';
import type { WorkImportDto } from '@/lib/import/types';
import { resetStorageProviders } from '@/lib/storage';

import { buildJiraSite, expectedJira, jiraFixtureSize, LINK, type JiraFixtureSite } from '../fixtures/import/jira-site';
import { prismaTestClient, resetDatabase } from '../helpers/db';
import { FakeJiraSite } from '../helpers/fake-import-provider';
import { createWorkItemWorkspace, type WorkItemWorkspace } from '../helpers/work-item-workspace';

import { DB_AVAILABLE } from './db-helper';

const enqueued: Array<{ name: string; data: unknown; opts?: unknown }> = [];
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async (name: string, data: unknown, opts?: unknown) => {
        enqueued.push({ name, data, opts });
        return { id: `job-${enqueued.length}` };
    },
}));

// Every request the import sends goes to the fake site; nothing else is reachable.
const mockJira: { current: FakeJiraSite | null } = { current: null };
jest.mock('@/app-layer/automation/webhook-safety', () => ({
    ...jest.requireActual('@/app-layer/automation/webhook-safety'),
    safeFetch: (url: string, init?: RequestInit) => {
        if (!mockJira.current) throw new Error('no fake Jira installed');
        return mockJira.current.safeFetch(url, init);
    },
}));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'import-jira-'));
process.env.FILE_UPLOAD_STAGING_PATH = path.join(root, 'staging');
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const N = jiraFixtureSize(process.env.JIRA_FIXTURE_ISSUES);
/**
 * A test that walks the whole site gets six times the project's 30 s at 2,000
 * issues, and as much more per issue at night: a Jira chunk writes an item's
 * description, comments, labels, cycle, milestone and imported changes
 * (measured: about 35 ms an item on the development machine).
 */
const scaled = (ms = 30_000) => Math.ceil(ms * (N / 2_000) * 6);
const TAG = `impjira${Date.now().toString(36)}`;

const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['STORAGE_PROVIDER', 'FILE_STORAGE_PATH', 'NEXT_TEST_MODE', 'FILE_CHECK_FAKE_SCANNER', 'CLAMAV_HOST', 'IMPORTS', 'IMPORT_JIRA'];

describeFn('Jira Cloud import (5.5b, H5 on Jira)', () => {
    let prisma: PrismaClient;
    let ws: WorkItemWorkspace;
    let site: JiraFixtureSite;
    let fake: FakeJiraSite;
    let sourceId = '';

    beforeAll(async () => {
        for (const k of ENV_KEYS) saved[k] = process.env[k];
        process.env.STORAGE_PROVIDER = 'local';
        process.env.FILE_STORAGE_PATH = path.join(root, 'store');
        process.env.NEXT_TEST_MODE = '1';
        process.env.FILE_CHECK_FAKE_SCANNER = '1';
        delete process.env.CLAMAV_HOST;
        delete process.env.IMPORTS;
        delete process.env.IMPORT_JIRA;
        resetStorageProviders();
        prisma = prismaTestClient();
        await resetDatabase(prisma);
        ws = await createWorkItemWorkspace(prisma, TAG);
        const emails = await prisma.user.findMany({ where: { id: { in: [ws.owner.userId, ws.memberUserId] } }, select: { id: true, email: true } });
        const byId = new Map(emails.map((u) => [u.id, u.email!]));
        site = buildJiraSite(N, { emails: [byId.get(ws.owner.userId)!, byId.get(ws.memberUserId)!, 'stranger@example.invalid'] });
        fake = new FakeJiraSite(site);
        mockJira.current = fake;
    });

    afterAll(async () => {
        mockJira.current = null;
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        resetStorageProviders();
        if (!process.env.KEEP_DB) await resetDatabase(prisma);
        fs.rmSync(root, { recursive: true, force: true });
    });

    const reason = async (p: Promise<unknown>) => {
        try {
            await p;
            return 'fulfilled';
        } catch (err) {
            const e = err as { status?: number; details?: { reason?: string } };
            return `${e.status} ${e.details?.reason}`;
        }
    };

    async function suggestedMapping(imp: WorkImportDto, keyPrefix: string, name: string): Promise<JiraMapping> {
        const cat = imp.jira!.catalogue;
        const states = Object.entries(ws.states).map(([n, s]) => ({ id: s.id, name: n, category: s.category }));
        const types = (await listWorkItemTypes(ws.owner)).map((t) => ({ id: t.id, name: t.name }));
        return {
            version: 1,
            kind: 'jira',
            target: { kind: 'new', teamId: ws.teamId, name, keyPrefix },
            statuses: suggestJiraStatuses(cat.statuses, states),
            types: suggestJiraTypes(cat.types, types),
            defaultTypeId: ws.typeId,
            priorities: suggestJiraPriorities(cat.priorities),
            // Clones are not imported; Duplicate is read as Relates (the suggestion).
            links: { ...suggestJiraLinks(cat.linkTypes), [LINK.cloners]: 'ignore' },
            defaults: {},
        };
    }

    async function dryRunUntilDone(id: string): Promise<WorkImportDto> {
        for (let i = 0; i < 20; i++) {
            const r = await processImportDryRun({ tenantId: ws.tenantId, importId: id });
            if (r.outcome !== 'waiting') break;
        }
        return getWorkImport(ws.owner, id);
    }

    async function runChunks(id: string, chunks = 10_000): Promise<WorkImportDto> {
        for (let i = 0; i < chunks; i++) {
            const row = await prisma.workImport.findUniqueOrThrow({ where: { id }, select: { status: true, cursorJson: true } });
            if (row.status !== 'IMPORTING') break;
            const cursor = row.cursorJson as { phase?: string; ordinal?: number } | null;
            await processImportWrite({ tenantId: ws.tenantId, importId: id, ordinal: cursor?.phase === 'items' ? (cursor.ordinal ?? 0) : -1 });
        }
        return getWorkImport(ws.owner, id);
    }

    // ── Connecting (decision 720) ────────────────────────────────────────────

    it('refuses a site that is not <name>.atlassian.net and a token Jira refuses, storing nothing', async () => {
        expect(await reason(connectJiraSource(ws.owner, { site: 'jira.example.com', email: site.email, token: site.token }))).toBe('400 SITE_INVALID');
        expect(await reason(connectJiraSource(ws.owner, { site: site.site, email: site.email, token: 'wrong-token' }))).toBe('400 SOURCE_REFUSED');
        expect(await prisma.importSource.count({ where: { tenantId: ws.tenantId } })).toBe(0);
        // No request left for any host but the named site.
        expect(fake.requests.every((r) => new URL(r.url).hostname === site.site || new URL(r.url).hostname === 'api.atlassian.com')).toBe(true);
    });

    it('a member who does not import may not connect a source', async () => {
        expect(await reason(connectJiraSource(ws.member, { site: site.site, email: site.email, token: site.token }))).toMatch(/^403/);
    });

    it('connects with a classic token on the site; the token is stored encrypted and shown by its last four characters', async () => {
        const dto = await connectJiraSource(ws.owner, { site: `https://${site.site.toUpperCase()}/`, email: site.email, token: site.token });
        sourceId = dto.id;
        expect(dto).toMatchObject({ kind: 'JIRA', site: site.site, credentialHint: site.token.slice(-4), refused: false });
        const row = await prisma.importSource.findUniqueOrThrow({ where: { id: dto.id } });
        expect(row.sourceWorkspaceId).toBe(site.cloudId);
        expect(row.credentialEncrypted).toMatch(/^v[12]:/);
        expect(row.credentialEncrypted).not.toContain(site.token);
        expect((await listImportSources(ws.owner)).map((s) => s.id)).toEqual([dto.id]);
        const catalogue = await readImportSourceCatalogue(ws.owner, dto.id);
        expect(catalogue.projects.map((p) => p.key)).toEqual(['ALP', 'OTH']);
    });

    // ── The dry run and the import, at N issues ──────────────────────────────

    let imp: WorkImportDto;
    const want = expectedJira(N);

    it(`reads ${N} issues a page at a time (a throttled page read again), and counts what the import will do`, async () => {
        imp = await createJiraImport(ws.owner, { sourceId, projectKey: 'ALP' });
        expect(imp.status).toBe('MAPPING');
        expect(imp.jira!.catalogue.project.key).toBe('ALP');
        expect(imp.jira!.catalogue.fields).toEqual({ sprint: 'customfield_10020', storyPoints: 'customfield_10016', startDate: 'customfield_10015' });
        expect(await reason(setImportMapping(ws.owner, imp.id, { ...(await suggestedMapping(imp, 'ALP', 'Alpine')), statuses: { nope: ws.states.Todo!.id } }, imp.version))).toBe('400 MAPPING_INVALID');
        imp = await setImportMapping(ws.owner, imp.id, await suggestedMapping(imp, 'ALP', 'Alpine'), imp.version);
        imp = await requestDryRun(ws.owner, imp.id, imp.version);

        // The second search page answers 429: the job ends and is queued again after Retry-After.
        fake.throttle = 1;
        fake.throttleOn = /search\/jql/;
        fake.pageSize = 100;
        enqueued.length = 0;
        let first = await processImportDryRun({ tenantId: ws.tenantId, importId: imp.id });
        expect(first.outcome).toBe('waiting');
        expect(enqueued).toEqual([expect.objectContaining({ name: 'import-dry-run', opts: expect.objectContaining({ delay: 7_000 }) })]);
        first = await processImportDryRun({ tenantId: ws.tenantId, importId: imp.id });
        imp = await getWorkImport(ws.owner, imp.id);
        expect(imp.status).toBe('CHECKED');
        // Every comment read once: the search carried 20, the comment route the rest.
        expect(fake.count(/\/issue\/\d+\/comment/)).toBeGreaterThan(0);
        expect(fake.count(/changelog\/bulkfetch/)).toBeGreaterThanOrEqual(Math.ceil(N / 100));

        // People: two addresses match members (suggestions), the rest nobody.
        const people = await listImportPeople(ws.owner, imp.id);
        expect(people.filter((p) => p.suggestedUserId !== null).map((p) => p.suggestedUserId).sort()).toEqual([ws.owner.userId, ws.memberUserId].sort());
        imp = await setImportPeople(ws.owner, imp.id, people.map((p) => ({ sourceUserId: p.sourceUserId, userId: p.suggestedUserId })), imp.version);
        imp = await requestDryRun(ws.owner, imp.id, imp.version);
        const searches = fake.count(/search\/jql/);
        imp = await dryRunUntilDone(imp.id);
        // A second dry run plans from the staged copy: the site is not read again.
        expect(fake.count(/search\/jql/)).toBe(searches);
        expect(imp.status).toBe('CHECKED');

        const dry = imp.dryRun!;
        expect(dry.rows).toBe(N);
        expect(dry.counts.WORK_ITEM).toEqual({ CREATED: want.written, REFUSED: want.refused });
        expect(dry.counts.COMMENT).toEqual({ CREATED: want.commentsOnWritten });
        expect(dry.counts.PROJECT).toEqual({ CREATED: 1 });
        expect(dry.counts.CYCLE).toEqual({ CREATED: 1 });
        expect(dry.counts.MILESTONE).toEqual({ CREATED: 1 });
        // ui, backend, API, "Sprint: Sprint 1" and "Version: v2.0".
        expect(dry.counts.LABEL).toEqual({ CREATED: 5 });
        const relRefused = Object.values(want.linkRefused).reduce((a, b) => a + b, 0);
        expect(dry.counts.RELATION).toEqual({ CREATED: want.relations.BLOCKS + want.relations.RELATES, REFUSED: relRefused });
        const attRefused = want.attachments - want.attachmentsOnWritten;
        expect(dry.counts.ATTACHMENT).toEqual({ CREATED: want.attachmentsOnWritten, ...(attRefused ? { REFUSED: attRefused } : {}) });
        expect(dry.refused).toEqual({
            ...want.refusedByCode,
            ...Object.fromEntries(Object.entries(want.linkRefused).filter(([, v]) => v > 0)),
            ...(attRefused ? { ITEM_NOT_IMPORTED: attRefused } : {}),
        });
        if (want.parentRefused > 0) expect(dry.notes.PARENT_REFUSED).toBe(want.parentRefused);
        expect(dry.keys).toEqual({ kept: want.written, renumbered: 0 });
        expect(dry.changes).toBe(want.changes);
        expect(dry.notImported).toEqual({ worklogs: want.worklogs, votes: want.votes, comments: want.commentsBeyond, links: want.cloners });
        expect(dry.attachmentBytes).toBeGreaterThan(0);
    }, scaled());

    it('imports: the counts equal the dry run kind by kind, outcome by outcome', async () => {
        imp = await startImport(ws.owner, imp.id, imp.version);
        enqueued.length = 0;
        // Stopped between chunks and resumed: every issue is written once.
        imp = await runChunks(imp.id, 3);
        imp = await stopImport(ws.owner, imp.id, imp.version);
        expect(imp.status).toBe('STOPPED');
        imp = await resumeImport(ws.owner, imp.id, imp.version);
        // The first attachment fetch is throttled: its chunk waits and is read again.
        fake.throttle = 1;
        fake.throttleOn = /attachment\/content/;
        imp = await runChunks(imp.id);
        expect(imp.status).toBe('COMPLETED');
        expect(imp.outcome!.counts).toEqual(imp.dryRun!.counts);
        expect(sameCounts(imp.outcome!.counts, imp.dryRun!.counts)).toBe(true);
        expect(imp.outcome!.refused).toEqual(imp.dryRun!.refused);
        expect(enqueued.some((e) => e.name === 'import-write' && (e.opts as { delay?: number } | undefined)?.delay === 7_000)).toBe(true);
    }, scaled());

    it('writes what Jira held: keys, parents, states, the cycle, the milestone, labels, relations, comments and changes', async () => {
        const projectId = imp.project!.id;
        const items = await prisma.workItem.findMany({
            where: { tenantId: ws.tenantId, projectId, deletedAt: null },
            select: { id: true, number: true, title: true, parentId: true, stateCategory: true, cycleId: true, milestoneId: true, assigneeId: true, descriptionJson: true },
        });
        expect(items).toHaveLength(want.written);
        const byNumber = new Map(items.map((i) => [i.number, i]));
        // Keys kept; a sub-task under the issue before it, a task under its epic.
        expect(byNumber.get(8)!.parentId).toBe(byNumber.get(1)!.id);
        expect(byNumber.get(14)!.parentId).toBe(byNumber.get(13)!.id);
        // Statuses by category: To Do, In Progress, Done and Won't Do (Done).
        expect(byNumber.get(2)!.stateCategory).toBe('UNSTARTED');
        expect(byNumber.get(1)!.stateCategory).toBe('STARTED');
        expect(byNumber.get(5)!.stateCategory).toBe('DONE');
        expect(byNumber.get(4)!.stateCategory).toBe('DONE');
        // The future sprint became the cycle of the even issues; v1.0 the milestone.
        const cycles = await prisma.cycle.findMany({ where: { tenantId: ws.tenantId, teamId: ws.teamId } });
        expect(cycles.map((c) => c.name)).toEqual(['Sprint 2']);
        expect(byNumber.get(2)!.cycleId).toBe(cycles[0]!.id);
        expect(byNumber.get(3)!.cycleId).toBeNull();
        const milestones = await prisma.milestone.findMany({ where: { tenantId: ws.tenantId, projectId } });
        expect(milestones.map((m) => m.name)).toEqual(['v1.0']);
        expect(byNumber.get(16)!.milestoneId).toBe(milestones[0]!.id);
        // Assigned to the member an exact address matched; nobody for the rest.
        expect(byNumber.get(1)!.assigneeId).toBe(ws.memberUserId);
        expect(byNumber.get(4)!.assigneeId).toBeNull();
        // The description is item text from ADF; a javascript: link is not kept.
        expect(JSON.stringify(byNumber.get(19)!.descriptionJson)).not.toContain('javascript:');
        const labels = await prisma.label.findMany({ where: { tenantId: ws.tenantId }, select: { name: true } });
        expect(labels.map((l) => l.name).sort()).toEqual(['API', 'Sprint: Sprint 1', 'Version: v2.0', 'backend', 'ui'].sort((a, b) => a.localeCompare(b)).sort());
        const ids = items.map((i) => i.id);
        const relations = await prisma.workItemRelation.findMany({ where: { tenantId: ws.tenantId, fromId: { in: ids } }, select: { type: true } });
        expect(relations.filter((r) => r.type === 'BLOCKS')).toHaveLength(want.relations.BLOCKS);
        expect(relations.filter((r) => r.type === 'RELATES')).toHaveLength(want.relations.RELATES);
        expect(await prisma.comment.count({ where: { tenantId: ws.tenantId, workItemId: { in: ids }, deletedAt: null } })).toBe(want.commentsOnWritten);
        expect(await prisma.importedChange.count({ where: { tenantId: ws.tenantId, workItemId: { in: ids } } })).toBe(want.changes);
    }, scaled());

    it('fetched each attachment through the one media hop without the credential, bound through the file check', async () => {
        const media = fake.requests.filter((r) => r.url.startsWith('https://api.media.atlassian.com/'));
        expect(media.length).toBeGreaterThanOrEqual(want.attachmentsOnWritten);
        expect(media.every((r) => !r.authorized)).toBe(true);
        // Nothing but the site and the media hop was asked for.
        // Nothing but the site, the media hop and (when a token was checked) the gateway's `myself` was asked for.
        const gatewayMyself = `https://api.atlassian.com/ex/jira/${site.cloudId}/rest/api/3/myself`;
        expect(fake.requests.filter((r) => !['alpine-test.atlassian.net', 'api.media.atlassian.com'].includes(new URL(r.url).hostname)).every((r) => r.url === gatewayMyself)).toBe(true);
        const checks = enqueued.filter((e) => e.name === 'file-check');
        expect(checks).toHaveLength(want.attachmentsOnWritten);
        const system = await buildTenantSystemJobContext({ tenantId: ws.tenantId, job: 'file-check' });
        for (const c of checks) await checkUpload(system, (c.data as { uploadId: string }).uploadId, { scanner: new FakeScanner() });
        const attachments = await prisma.attachment.findMany({ where: { tenantId: ws.tenantId, workItem: { projectId: imp.project!.id } }, select: { storedFile: { select: { check: true } } } });
        expect(attachments).toHaveLength(want.attachmentsOnWritten);
        expect(attachments.every((a) => a.storedFile.check === 'CLEAN')).toBe(true);
        // The staging volume holds nothing the import left behind.
        expect(fs.readdirSync(path.join(root, 'staging')).filter((n) => n.startsWith('import-'))).toEqual([]);
    }, scaled());

    it('import again with nothing changed in Jira changes nothing', async () => {
        let again = await createJiraImport(ws.owner, { sourceId, projectKey: 'ALP', previousImportId: imp.id });
        expect(again.jira!.mapping).toEqual(imp.jira!.mapping);
        again = await requestDryRun(ws.owner, again.id, again.version);
        again = await dryRunUntilDone(again.id);
        const people = await listImportPeople(ws.owner, again.id);
        if (people.some((p) => !p.decided)) {
            again = await setImportPeople(ws.owner, again.id, people.map((p) => ({ sourceUserId: p.sourceUserId, userId: p.suggestedUserId })), again.version);
            again = await requestDryRun(ws.owner, again.id, again.version);
            again = await dryRunUntilDone(again.id);
        }
        const c = again.dryRun!.counts;
        expect(c.WORK_ITEM).toEqual({ UNCHANGED: want.written, REFUSED: want.refused });
        expect(c.COMMENT).toEqual({ UNCHANGED: want.commentsOnWritten });
        expect(c.CYCLE).toEqual({ UNCHANGED: 1 });
        expect(c.MILESTONE).toEqual({ UNCHANGED: 1 });
        expect(c.RELATION!.UNCHANGED).toBe(want.relations.BLOCKS + want.relations.RELATES);
        expect(c.ATTACHMENT!.UNCHANGED).toBe(want.attachmentsOnWritten);
        let run = await startImport(ws.owner, again.id, again.version);
        run = await runChunks(run.id);
        expect(run.status).toBe('COMPLETED');
        expect(run.outcome!.counts).toEqual(again.dryRun!.counts);
        expect(await prisma.workItem.count({ where: { tenantId: ws.tenantId, projectId: imp.project!.id, deletedAt: null } })).toBe(want.written);
        expect(await prisma.attachment.count({ where: { tenantId: ws.tenantId, workItem: { projectId: imp.project!.id } } })).toBe(want.attachmentsOnWritten);
    }, scaled());

    // ── Refusals ─────────────────────────────────────────────────────────────

    /** A small site in its own workspace, so each refusal runs alone. */
    async function smallImport(tag: string, setup: (f: FakeJiraSite) => void, opts: { jql?: string } = {}): Promise<{ w: WorkItemWorkspace; f: FakeJiraSite; imp: WorkImportDto; source: string }> {
        const w = await createWorkItemWorkspace(prisma, `${TAG}${tag}`);
        const s = buildJiraSite(200, { seed: 11 });
        const f = new FakeJiraSite(s);
        mockJira.current = f;
        const source = (await connectJiraSource(w.owner, { site: s.site, email: s.email, token: s.token })).id;
        let i = await createJiraImport(w.owner, { sourceId: source, projectKey: 'ALP', jql: opts.jql ?? null });
        const states = Object.entries(w.states).map(([n, st]) => ({ id: st.id, name: n, category: st.category }));
        const cat = i.jira!.catalogue;
        i = await setImportMapping(
            w.owner,
            i.id,
            {
                version: 1,
                kind: 'jira',
                target: { kind: 'new', teamId: w.teamId, name: 'Small', keyPrefix: 'ALP' },
                statuses: suggestJiraStatuses(cat.statuses, states),
                types: {},
                defaultTypeId: w.typeId,
                priorities: {},
                links: suggestJiraLinks(cat.linkTypes),
                defaults: {},
            },
            i.version,
        );
        setup(f);
        i = await requestDryRun(w.owner, i.id, i.version);
        await processImportDryRun({ tenantId: w.tenantId, importId: i.id });
        return { w, f, imp: await getWorkImport(w.owner, i.id), source };
    }

    afterEach(() => {
        mockJira.current = fake;
    });

    it('a credential refused during the dry run stops it SOURCE_REFUSED and marks the source', async () => {
        const { w, imp: failed, source } = await smallImport('ref', (f) => {
            f.refuse = true;
        });
        expect(failed.status).toBe('FAILED');
        expect(failed.failureCode).toBe('SOURCE_REFUSED');
        expect((await listImportSources(w.owner)).find((s) => s.id === source)!.refused).toBe(true);
    });

    it('an answer Islestone cannot read stops the dry run SOURCE_UNREADABLE', async () => {
        const { imp: failed } = await smallImport('ugl', (f) => {
            f.garbleSearch = true;
        });
        expect(failed.failureCode).toBe('SOURCE_UNREADABLE');
    });

    it('a JQL filter is sent as given, and an issue it brings from another project is refused OUTSIDE_PROJECT', async () => {
        const { f, imp: checked } = await smallImport(
            'jql',
            (fk) => {
                fk.extraIssues = [{ ...fk.fixture.issues[1]!, id: '99002', key: 'OTH-2' }];
            },
            { jql: 'project = ALP AND labels = backend ORDER BY key' },
        );
        expect(checked.status).toBe('CHECKED');
        expect(checked.dryRun!.refused.OUTSIDE_PROJECT).toBe(1);
        const search = f.requests.find((r) => r.url.includes('/search/jql'))!;
        expect(new URL(search.url).searchParams.get('jql')).toBe('project = ALP AND labels = backend ORDER BY key');
    });

    it('a scoped token is answered on the gateway: the source keeps the route and reads there', async () => {
        const w = await createWorkItemWorkspace(prisma, `${TAG}gw`);
        const s = buildJiraSite(200);
        const f = new FakeJiraSite(s);
        f.scopedOnly = true;
        mockJira.current = f;
        const dto = await connectJiraSource(w.owner, { site: s.site, email: s.email, token: s.token });
        const before = f.requests.length;
        await readImportSourceCatalogue(w.owner, dto.id);
        const after = f.requests.slice(before);
        expect(after.length).toBeGreaterThan(0);
        expect(after.every((r) => r.url.startsWith(`https://api.atlassian.com/ex/jira/${s.cloudId}/`))).toBe(true);
    });

    it('an attachment redirected anywhere but the media origin stops the import SOURCE_EGRESS_REFUSED', async () => {
        const { w, f, imp: checked } = await smallImport('egr', () => undefined);
        expect(checked.status).toBe('CHECKED');
        f.mediaRedirectTo = () => 'https://169.254.169.254/latest/meta-data/';
        const people = await listImportPeople(w.owner, checked.id);
        let i = checked;
        if (people.some((p) => !p.decided)) {
            i = await setImportPeople(w.owner, i.id, people.map((p) => ({ sourceUserId: p.sourceUserId, userId: null })), i.version);
            i = await requestDryRun(w.owner, i.id, i.version);
            await processImportDryRun({ tenantId: w.tenantId, importId: i.id });
            i = await getWorkImport(w.owner, i.id);
        }
        i = await startImport(w.owner, i.id, i.version);
        for (let k = 0; k < 200; k++) {
            const row = await prisma.workImport.findUniqueOrThrow({ where: { id: i.id }, select: { status: true, cursorJson: true } });
            if (row.status !== 'IMPORTING') break;
            const cursor = row.cursorJson as { phase?: string; ordinal?: number } | null;
            await processImportWrite({ tenantId: w.tenantId, importId: i.id, ordinal: cursor?.phase === 'items' ? (cursor.ordinal ?? 0) : -1 });
        }
        i = await getWorkImport(w.owner, i.id);
        expect(i.status).toBe('FAILED');
        expect(i.failureCode).toBe('SOURCE_EGRESS_REFUSED');
        expect(f.requests.some((r) => r.url.startsWith('https://169.254.169.254'))).toBe(false);
    });

    it('a removed source destroys its credential; an import of it stops SOURCE_REMOVED; the expiry removes only an unused source', async () => {
        const { w, imp: checked, source } = await smallImport('rem', () => undefined);
        await removeImportSource(w.owner, source);
        const row = await prisma.importSource.findUniqueOrThrow({ where: { id: source } });
        expect(row.removedAt).not.toBeNull();
        expect(row.credentialEncrypted).toBeNull();
        expect(await reason(readImportSourceCatalogue(w.owner, source))).toMatch(/^404/);
        let again = await requestDryRun(w.owner, checked.id, checked.version, { fresh: true });
        await processImportDryRun({ tenantId: w.tenantId, importId: again.id });
        again = await getWorkImport(w.owner, again.id);
        expect(again.failureCode).toBe('SOURCE_REMOVED');

        // The expiry: one source unused for 31 days goes; the main one, just used, stays.
        const s2 = buildJiraSite(200);
        const f2 = new FakeJiraSite({ ...s2, site: 'other-test.atlassian.net', cloudId: '9e1c1f6a-6ab1-4ce5-9b8c-6a4d2b3c1d01' });
        mockJira.current = f2;
        const unused = (await connectJiraSource(w.owner, { site: 'other-test.atlassian.net', email: s2.email, token: s2.token })).id;
        await prisma.importSource.update({ where: { id: unused }, data: { lastUsedAt: new Date(Date.now() - 31 * 86_400_000), createdAt: new Date(Date.now() - 40 * 86_400_000) } });
        const result = await processImportSourceExpiry({ tenantId: w.tenantId });
        expect(result.removed).toBe(1);
        expect((await prisma.importSource.findUniqueOrThrow({ where: { id: unused } })).credentialEncrypted).toBeNull();
        expect((await prisma.importSource.findUniqueOrThrow({ where: { id: sourceId } })).removedAt).toBeNull();
    });

    it('keeps the audit chain whole', async () => {
        expect((await verifyAuditChain(ws.tenantId)).valid).toBe(true);
    });
});
