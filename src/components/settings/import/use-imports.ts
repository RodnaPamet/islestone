'use client';

/**
 * Settings → Import's reads and writes (sub-phase 5.5a; docs/imports.md).
 * Reads go through the tenant SWR cache at the routes' own paths; an import
 * in progress is read again every five seconds while its page is open
 * (decision 731's progress), never by a change notice. Writes go through
 * `apiSend` with the import's version as `If-Match`; the CSV goes up as the
 * request's body to `POST /imports/csv`, streamed to the staging volume by the
 * route. Nothing here decides who may write: every button follows the
 * import's `viewer`, asked on the server. Since 5.5b: the connected Jira
 * sites (`/import-sources`), a site's projects, connecting one and starting
 * a Jira import; a source's removal goes through Settings' undo toast
 * (`use-undo-delete.ts`).
 *
 * Written fresh for Islestone.
 */
import { useCallback } from 'react';
import { useSWRConfig } from 'swr';

import { ApiClientError, apiGetFile, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import type { CsvMapping } from '@/lib/import/csv-mapping';
import type { JiraMapping } from '@/lib/import/jira-mapping';
import type { ImportPersonDto, ImportSourceDto, WorkImportDto, WorkImportListItem, WorkImportStatusValue } from '@/lib/import/types';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

export const IMPORTS_PATH = '/imports';
export const importPath = (id: string) => `${IMPORTS_PATH}/${encodeURIComponent(id)}`;

/** The statuses a job is working in: the page reads them again while it is open. */
export const WORKING_STATUSES: ReadonlySet<WorkImportStatusValue> = new Set(['CHECKING', 'IMPORTING', 'UNDOING']);

export function useImports() {
    return useTenantSWR<{ imports: WorkImportListItem[] }>(IMPORTS_PATH, { refreshInterval: (data) => (data?.imports.some((i) => WORKING_STATUSES.has(i.status)) ? 5_000 : 0) });
}

export function useWorkImport(id: string) {
    return useTenantSWR<WorkImportDto>(importPath(id), { refreshInterval: (data) => (data && WORKING_STATUSES.has(data.status) ? 5_000 : 0) });
}

export function useImportPeople(id: string, enabled: boolean) {
    return useTenantSWR<{ people: ImportPersonDto[] }>(enabled ? `${importPath(id)}/people` : null);
}

/** The refusal a person reads: the server's sentence, or `fallback`. */
export function importRefusal(err: unknown, fallback: string): string {
    return err instanceof ApiClientError && err.reason ? err.reason : fallback;
}

export type ImportAct = 'dry-run' | 'import' | 'stop' | 'resume' | 'cancel';

/** The connected sources (5.5b): read only while Jira's switch opens them. */
export const IMPORT_SOURCES_PATH = '/import-sources';

export function useImportSources(enabled: boolean) {
    return useTenantSWR<{ sources: ImportSourceDto[] }>(enabled ? IMPORT_SOURCES_PATH : null);
}

/** A source's projects (read from the site when the dialog asks). */
export function useSourceProjects(sourceId: string | null) {
    return useTenantSWR<{ projects: Array<{ id: string; key: string; name: string }> }>(sourceId ? `${IMPORT_SOURCES_PATH}/${encodeURIComponent(sourceId)}/catalogue` : null, { revalidateOnFocus: false });
}

/** Connect a Jira site (the token checked by the server before anything is stored), and start a Jira import. */
export function useJiraWrites() {
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const connect = useCallback(
        async (input: { site: string; email: string; token: string; label?: string }) => {
            const answer = await apiSend<ImportSourceDto>('POST', apiUrl(IMPORT_SOURCES_PATH), { kind: 'JIRA', ...input });
            await mutate(apiUrl(IMPORT_SOURCES_PATH));
            return answer;
        },
        [apiUrl, mutate],
    );
    const createImport = useCallback(
        async (input: { sourceId: string; projectKey: string; jql?: string | null; previousImportId?: string }) => {
            const answer = await apiSend<WorkImportDto>('POST', apiUrl(IMPORTS_PATH), input);
            await mutate(apiUrl(IMPORTS_PATH));
            return answer;
        },
        [apiUrl, mutate],
    );
    return { connect, createImport };
}

export function useImportWrites(id: string) {
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const refresh = useCallback(async (answer?: WorkImportDto) => {
        await Promise.all([mutate(apiUrl(importPath(id)), answer, { revalidate: answer === undefined }), mutate(apiUrl(IMPORTS_PATH))]);
    }, [apiUrl, id, mutate]);

    const act = useCallback(
        async (which: ImportAct, version: number, body?: { fresh: true }) => {
            const answer = await apiSend<WorkImportDto>('POST', apiUrl(`${importPath(id)}/${which}`), body, { ifMatch: version });
            await refresh(answer);
            return answer;
        },
        [apiUrl, id, refresh],
    );
    const setMapping = useCallback(
        async (mapping: CsvMapping | JiraMapping, version: number) => {
            const answer = await apiSend<WorkImportDto>('PUT', apiUrl(`${importPath(id)}/mapping`), mapping, { ifMatch: version });
            await refresh(answer);
            return answer;
        },
        [apiUrl, id, refresh],
    );
    const setPeople = useCallback(
        async (people: Array<{ sourceUserId: string; userId: string | null }>, version: number) => {
            const answer = await apiSend<WorkImportDto>('PUT', apiUrl(`${importPath(id)}/people`), { people }, { ifMatch: version });
            await Promise.all([refresh(answer), mutate(apiUrl(`${importPath(id)}/people`))]);
            return answer;
        },
        [apiUrl, id, mutate, refresh],
    );
    const undo = useCallback(
        async (confirmation: string, version: number) => {
            const answer = await apiSend<WorkImportDto>('POST', apiUrl(`${importPath(id)}/undo`), { confirmation }, { ifMatch: version });
            await refresh(answer);
            return answer;
        },
        [apiUrl, id, refresh],
    );
    const refusedRows = useCallback(async () => {
        const { blob, filename } = await apiGetFile(apiUrl(`${importPath(id)}/refused.csv`));
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = filename ?? 'refused-rows.csv';
        a.click();
        URL.revokeObjectURL(href);
    }, [apiUrl, id]);
    return { act, setMapping, setPeople, undo, refusedRows };
}

/** Send a CSV file as a new import (`POST /imports/csv`); answers the import made. */
export function useCsvUpload() {
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    return useCallback(
        async (file: File, previousImportId?: string) => {
            const query = new URLSearchParams({ name: file.name.slice(0, 200) });
            if (previousImportId) query.set('previousImportId', previousImportId);
            const res = await fetch(`${apiUrl(`${IMPORTS_PATH}/csv`)}?${query.toString()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'text/csv' },
                body: file,
            });
            if (!res.ok) {
                let reason: string | undefined;
                let code: string | undefined;
                try {
                    const body = (await res.json()) as { error?: { message?: string; code?: string; details?: { reason?: string } } };
                    reason = body.error?.message;
                    code = body.error?.details?.reason ?? body.error?.code;
                } catch {
                    // A body that is not JSON keeps the status alone.
                }
                throw new ApiClientError(reason ?? `HTTP ${res.status}`, code ?? 'HTTP_ERROR', res.status, undefined, undefined, reason);
            }
            const created = (await res.json()) as WorkImportDto;
            await mutate(apiUrl(IMPORTS_PATH));
            return created;
        },
        [apiUrl, mutate],
    );
}
