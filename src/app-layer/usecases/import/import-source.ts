/**
 * Connected sources and making a Jira import (sub-phase 5.5b;
 * docs/imports.md, "Connected sources"; docs/porting/maps/5.5.md,
 * "Connecting a source"; owner decisions 720 to 723).
 *
 *   - Connect: an Owner's or Admin's act (`admin.manage`, a person), the
 *     site's address checked against `JIRA_SITE_PATTERN` before any request,
 *     the token checked with `myself` (on the site, else Atlassian's gateway
 *     for a scoped token), then stored encrypted under the workspace's key
 *     (`ImportSource.credentialEncrypted`, the manifest). Connecting a site
 *     the workspace already holds replaces its token.
 *   - Remove: the credential destroyed at once; the row kept for the imports
 *     that name it. Nothing is revoked at Atlassian: an API token is its
 *     person's to revoke there (Settings says so).
 *   - The daily `import-source-expiry` removes a source unused for 30 days
 *     once no import of it is checking, importing or undoing (decision 722).
 *   - A Jira import is made from a source and one project of it (and a JQL
 *     filter), the project's catalogue read once, bounded, and stored
 *     encrypted in the import's scope.
 *
 * Neither the credential nor a host's path reaches a log, an audit entry or
 * an answer (the hint is its last four characters).
 *
 * Written fresh for Islestone.
 */
import { logEvent } from '../../events/audit';
import { buildTenantSystemJobContext } from '../../context-system';
import { IntegrationAuthError, IntegrationRateLimitedError } from '../../integrations/http-errors';
import { connectJira, JiraScopeTooLargeError, JiraUnreadableError, listJiraProjects, readJiraCatalogue, type JiraConnection } from '../../integrations/providers/import/jira';
import { ImportEgressRefusedError, ImportSourceHttpError, ImportSourceUnreachableError } from '../../integrations/providers/import/provider-http';
import { ImportSourceRepository, WorkImportRepository, type ImportSourceRow } from '../../repositories/ImportRepository';
import { MembershipRepository } from '../../repositories/MembershipRepository';
import type { RequestContext } from '../../types';
import { assertCanImport, assertJiraImportsOpen, getWorkImport, parseJiraMapping, parseJiraScope, type JiraScope } from './work-import';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { AppError, badRequest, ConflictError, notFound } from '@/lib/errors/types';
import { normaliseJiraSite } from '@/lib/import/jira-site';
import type { ImportSourceDto, WorkImportDto } from '@/lib/import/types';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { isImportOpen } from '@/lib/import/switch';

/** A source unused this long is removed by the daily expiry (decision 722). */
export const IMPORT_SOURCE_UNUSED_DAYS = 30;
/** A workspace's live sources, at most (Settings lists them all). */
const SOURCES_SHOWN = 50;

/** The stored credential (encrypted as one value). */
interface StoredJiraCredential {
    kind: 'jira';
    email: string;
    token: string;
    route: 'site' | 'gateway';
}

/** A source's failure, as a code the import and the person read (never the source's body). */
export function sourceFailureCode(err: unknown): string | null {
    if (err instanceof IntegrationAuthError) return 'SOURCE_REFUSED';
    if (err instanceof IntegrationRateLimitedError) return 'SOURCE_RATE_LIMITED';
    if (err instanceof ImportEgressRefusedError) return 'SOURCE_EGRESS_REFUSED';
    if (err instanceof ImportSourceUnreachableError) return 'SOURCE_UNREACHABLE';
    if (err instanceof ImportSourceHttpError) return err.status >= 500 ? 'SOURCE_UNREACHABLE' : err.status === 404 ? 'SOURCE_NOT_FOUND' : 'SOURCE_UNREADABLE';
    if (err instanceof JiraUnreadableError) return 'SOURCE_UNREADABLE';
    if (err instanceof JiraScopeTooLargeError) return 'IMPORT_SCOPE_TOO_LARGE';
    return null;
}

const FAILURE_MESSAGES: Record<string, string> = {
    SOURCE_REFUSED: 'Jira refused the email and API token.',
    SOURCE_RATE_LIMITED: 'Jira asked Islestone to slow down. Try again in a minute.',
    SOURCE_EGRESS_REFUSED: 'That address is not a Jira Cloud site Islestone may reach.',
    SOURCE_UNREACHABLE: 'Jira did not answer. Try again later.',
    SOURCE_NOT_FOUND: 'Jira has no such project, or the account cannot see it.',
    SOURCE_UNREADABLE: 'Jira answered in a form Islestone cannot read.',
    IMPORT_SCOPE_TOO_LARGE: 'The Jira project holds more than an import reads.',
};

/** A source failure met while a person waits: a 400 (or 422 for a scope too large) with its code. */
function personFacing(err: unknown): never {
    const code = sourceFailureCode(err);
    if (!code) throw err;
    if (err instanceof JiraScopeTooLargeError) throw new AppError(FAILURE_MESSAGES[code]!, 'UNPROCESSABLE_ENTITY', 422, true, { reason: code, what: err.what, count: err.count });
    throw badRequest(FAILURE_MESSAGES[code]!, { reason: code });
}

function toDto(row: ImportSourceRow, people: ReadonlyMap<string, string | null>): ImportSourceDto {
    return {
        id: row.id,
        kind: row.kind,
        site: row.sourceHost,
        label: row.label,
        credentialHint: row.credentialHint,
        credentialExpiresAt: row.credentialExpiresAt?.toISOString() ?? null,
        refused: row.refusedAt !== null,
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        connectedBy: row.connectedByUserId ? { id: row.connectedByUserId, name: people.get(row.connectedByUserId) ?? null } : null,
    };
}

async function dtoOf(db: PrismaTx, ctx: RequestContext, rows: readonly ImportSourceRow[]): Promise<ImportSourceDto[]> {
    const ids = [...new Set(rows.flatMap((r) => (r.connectedByUserId ? [r.connectedByUserId] : [])))];
    const people = new Map((await MembershipRepository.partiesOf(db, ctx, ids)).map((p) => [p.userId, p.name]));
    return rows.map((r) => toDto(r, people));
}

export async function listImportSources(ctx: RequestContext): Promise<ImportSourceDto[]> {
    await assertCanImport(ctx);
    return runInTenantContext(ctx, async (db) => dtoOf(db, ctx, await ImportSourceRepository.listLive(db, ctx, SOURCES_SHOWN)));
}

/**
 * Connect a Jira Cloud site (decision 720). The request is checked before
 * anything is stored; a site already connected takes the new token.
 */
export async function connectJiraSource(ctx: RequestContext, input: { site: string; email: string; token: string; label?: string | null }): Promise<ImportSourceDto> {
    await assertCanImport(ctx);
    assertJiraImportsOpen();
    const site = normaliseJiraSite(input.site);
    if (!site) throw badRequest('Give the site as <name>.atlassian.net.', { reason: 'SITE_INVALID' });
    const email = input.email.trim();
    const token = input.token.trim();
    let checked: Awaited<ReturnType<typeof connectJira>>;
    try {
        checked = await connectJira(site, { email, token });
    } catch (err) {
        logger.info('import source check refused', { component: 'import', sourceKind: 'JIRA', code: sourceFailureCode(err) ?? 'ERROR' });
        personFacing(err);
    }
    const label = sanitizePlainText(input.label?.trim() || site).trim().slice(0, 100) || site;
    const stored: StoredJiraCredential = { kind: 'jira', email, token, route: checked.route };
    const credential = { credentialEncrypted: JSON.stringify(stored), credentialHint: token.slice(-4), credentialExpiresAt: null, connectedByUserId: ctx.userId };
    return runInTenantContext(ctx, async (db) => {
        const existing = await ImportSourceRepository.liveOf(db, ctx, 'JIRA', checked.cloudId);
        let id: string;
        if (existing) {
            await ImportSourceRepository.lock(db, ctx, existing.id);
            if (!(await ImportSourceRepository.replaceCredential(db, ctx, existing.id, { sourceHost: site, label, ...credential }))) throw new ConflictError('The source was removed meanwhile. Connect it again.', { reason: 'SOURCE_REMOVED' });
            id = existing.id;
        } else {
            try {
                id = (await ImportSourceRepository.create(db, ctx, { kind: 'JIRA', sourceHost: site, sourceWorkspaceId: checked.cloudId, label, ...credential })).id;
            } catch (err) {
                if ((err as { code?: string }).code === 'P2002') throw new ConflictError('This site is being connected already.', { reason: 'SOURCE_EXISTS' });
                throw err;
            }
        }
        await logEvent(db, ctx, {
            action: 'IMPORT_SOURCE_CONNECTED',
            entityType: 'ImportSource',
            entityId: id,
            details: `Connected a Jira site for imports${existing ? ' again' : ''}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'ImportSource', operation: existing ? 'updated' : 'created' },
            metadata: { sourceKind: 'JIRA', host: site, route: checked.route },
        });
        const row = (await ImportSourceRepository.get(db, ctx, id))!;
        return (await dtoOf(db, ctx, [row]))[0]!;
    });
}

/** "Remove" (decision 722): the credential destroyed at once; imports that name the source keep its row. */
export async function removeImportSource(ctx: RequestContext, id: string): Promise<{ removed: true }> {
    await assertCanImport(ctx);
    return runInTenantContext(ctx, async (db) => {
        const row = await ImportSourceRepository.get(db, ctx, id);
        if (!row || row.removedAt) throw notFound('Source not found');
        await ImportSourceRepository.lock(db, ctx, id);
        await ImportSourceRepository.remove(db, ctx, id, new Date());
        await logEvent(db, ctx, {
            action: 'IMPORT_SOURCE_REMOVED',
            entityType: 'ImportSource',
            entityId: id,
            details: 'Removed a connected import source',
            detailsJson: { category: 'entity_lifecycle', entityName: 'ImportSource', operation: 'deleted' },
            metadata: { sourceKind: row.kind, host: row.sourceHost, reason: 'person' },
        });
        return { removed: true as const };
    });
}

/**
 * A source's connection for a request: its credential decrypted, the route
 * its token answered on. `null` when the source was removed (its credential
 * is gone).
 */
export async function jiraConnectionOf(db: PrismaTx, ctx: Pick<RequestContext, 'tenantId'>, sourceId: string): Promise<JiraConnection | null> {
    const row = await ImportSourceRepository.credentialOf(db, ctx, sourceId);
    if (!row || row.removedAt || !row.credentialEncrypted) return null;
    const c = JSON.parse(row.credentialEncrypted) as StoredJiraCredential;
    if (c.kind !== 'jira') return null;
    return { site: row.sourceHost, cloudId: row.sourceWorkspaceId, route: c.route, credential: { email: c.email, token: c.token } };
}

/** The source was used (a read of it succeeded): the expiry counts from now. */
export async function touchImportSource(ctx: RequestContext, sourceId: string): Promise<void> {
    await runInTenantContext(ctx, (db) => ImportSourceRepository.touch(db, ctx, sourceId, new Date()));
}

/** The source refused its credential: marked, so Settings asks for a new token (the map's "Refusals"). */
export async function markImportSourceRefused(tenantId: string, sourceId: string): Promise<void> {
    const sys = await buildTenantSystemJobContext({ tenantId, job: 'import-source-refused' });
    await runInTenantContext(sys, (db) => ImportSourceRepository.markRefused(db, sys, sourceId, new Date()));
}

async function liveConnection(ctx: RequestContext, sourceId: string): Promise<{ conn: JiraConnection; row: ImportSourceRow }> {
    return runInTenantContext(ctx, async (db) => {
        const row = await ImportSourceRepository.get(db, ctx, sourceId);
        if (!row || row.removedAt) throw notFound('Source not found');
        if (row.kind !== 'JIRA') throw badRequest('That source is not a Jira site.', { reason: 'SOURCE_KIND' });
        const conn = await jiraConnectionOf(db, ctx, sourceId);
        if (!conn) throw notFound('Source not found');
        return { conn, row };
    });
}

/** The site's projects the account can browse (the map's flow 1), at most 500. */
export async function readImportSourceCatalogue(ctx: RequestContext, sourceId: string): Promise<{ projects: Array<{ id: string; key: string; name: string }> }> {
    await assertCanImport(ctx);
    assertJiraImportsOpen();
    const { conn } = await liveConnection(ctx, sourceId);
    try {
        const projects = await listJiraProjects(conn);
        await touchImportSource(ctx, sourceId);
        return { projects };
    } catch (err) {
        if (err instanceof IntegrationAuthError) await markImportSourceRefused(ctx.tenantId, sourceId);
        personFacing(err);
    }
}

/** A JQL filter, kept as given (the map's flow 1): one line, at most 2,000 characters. */
function cleanJql(raw: string | null | undefined): string | null {
    const v = (raw ?? '').trim();
    if (!v) return null;
    if (v.length > 2_000 || /[\u0000-\u001f]/.test(v)) throw badRequest('The JQL filter is at most 2,000 characters on one line.', { reason: 'JQL_INVALID' });
    return v;
}

/**
 * A new Jira import of one project (the map's flow 1; decision 726): the
 * project's catalogue read and stored encrypted in the scope; "Import
 * again" names the earlier import of the same project, whose mapping the new
 * one takes.
 */
export async function createJiraImport(
    ctx: RequestContext,
    input: { sourceId: string; projectKey: string; jql?: string | null; previousImportId?: string | null },
): Promise<WorkImportDto> {
    await assertCanImport(ctx);
    assertJiraImportsOpen();
    const jql = cleanJql(input.jql);
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(input.projectKey)) throw badRequest('Choose a Jira project.', { reason: 'PROJECT_KEY_INVALID' });
    const { conn, row: source } = await liveConnection(ctx, input.sourceId);
    let catalogue: Awaited<ReturnType<typeof readJiraCatalogue>>;
    try {
        catalogue = await readJiraCatalogue(conn, input.projectKey);
    } catch (err) {
        if (err instanceof IntegrationAuthError) await markImportSourceRefused(ctx.tenantId, input.sourceId);
        personFacing(err);
    }
    await touchImportSource(ctx, input.sourceId);
    const id = await runInTenantContext(ctx, async (db) => {
        let previous = null as Awaited<ReturnType<typeof WorkImportRepository.get>>;
        if (input.previousImportId) {
            previous = await WorkImportRepository.get(db, ctx, input.previousImportId);
            if (!previous) throw notFound('Import not found');
            const prevScope = previous.sourceKind === 'JIRA' ? parseJiraScope(previous) : null;
            if (!prevScope || previous.sourceWorkspaceId !== source.sourceWorkspaceId || prevScope.catalogue.project.id !== catalogue.project.id || (previous.status !== 'COMPLETED' && previous.status !== 'UNDONE')) {
                throw new ConflictError('Only a completed or undone import of the same Jira project is imported again.', { reason: 'NOT_IMPORTABLE_AGAIN' });
            }
        }
        const scope: JiraScope = { kind: 'jira', version: 1, site: source.sourceHost, cloudId: source.sourceWorkspaceId, jql, catalogue };
        const mapping = previous ? parseJiraMapping(previous) : null;
        const created = await WorkImportRepository.create(db, ctx, {
            sourceKind: 'JIRA',
            importSourceId: source.id,
            sourceWorkspaceId: source.sourceWorkspaceId,
            scopeEncrypted: JSON.stringify(scope),
            mappingEncrypted: mapping ? JSON.stringify(mapping) : null,
            csvFileId: null,
            previousImportId: previous?.id ?? null,
        });
        await logEvent(db, ctx, {
            action: 'WORK_IMPORT_CREATED',
            entityType: 'WorkImport',
            entityId: created.id,
            details: 'Started a Jira import',
            detailsJson: { category: 'entity_lifecycle', entityName: 'WorkImport', operation: 'created' },
            metadata: { sourceKind: 'JIRA', importSourceId: source.id, statuses: catalogue.statuses.length, types: catalogue.types.length, filtered: jql !== null, previousImportId: previous?.id ?? null },
        });
        return created.id;
    });
    return getWorkImport(ctx, id);
}

/**
 * Daily at 03:40 UTC (decision 722): a live source unused for 30 days, with
 * no import of it checking, importing or undoing, is removed and its
 * credential destroyed, as the workspace's system user.
 */
export async function processImportSourceExpiry(options: { tenantId?: string; now?: Date } = {}): Promise<{ removed: number }> {
    return runJob('import-source-expiry', async () => {
        if (!isImportOpen()) return { removed: 0 };
        const now = options.now ?? new Date();
        const before = new Date(now.getTime() - IMPORT_SOURCE_UNUSED_DAYS * 86_400_000);
        const due = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => ImportSourceRepository.unusedAcrossTenants(db, before, 500));
        let removed = 0;
        for (const d of due) {
            if (options.tenantId && d.tenantId !== options.tenantId) continue;
            try {
                // guardrail-allow: n+1 — one workspace's source at a time, each in its own context (at most 500 a run).
                const sys = await buildTenantSystemJobContext({ tenantId: d.tenantId, job: 'import-source-expiry' });
                // guardrail-allow: n+1 — as above.
                const done = await runInTenantContext(sys, async (db) => {
                    await ImportSourceRepository.lock(db, sys, d.id);
                    const row = await ImportSourceRepository.get(db, sys, d.id);
                    if (!row || row.removedAt) return false;
                    const lastUse = row.lastUsedAt ?? row.createdAt;
                    if (lastUse.getTime() >= before.getTime()) return false;
                    if (await ImportSourceRepository.inUse(db, sys, d.id)) return false;
                    await ImportSourceRepository.remove(db, sys, d.id, now);
                    await logEvent(db, sys, {
                        action: 'IMPORT_SOURCE_REMOVED',
                        entityType: 'ImportSource',
                        entityId: d.id,
                        details: 'Removed an import source unused for 30 days',
                        detailsJson: { category: 'entity_lifecycle', entityName: 'ImportSource', operation: 'deleted' },
                        metadata: { sourceKind: row.kind, host: row.sourceHost, reason: 'unused' },
                    });
                    return true;
                });
                if (done) removed++;
            } catch (err) {
                logger.warn('import source expiry failed', { component: 'import', error: err instanceof Error ? err.message : String(err) });
            }
        }
        return { removed };
    });
}
