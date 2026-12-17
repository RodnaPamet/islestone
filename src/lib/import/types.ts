/**
 * The import's client-safe shapes (sub-phase 5.5a; docs/imports.md): what the
 * routes answer and Settings → Import reads. No server import.
 *
 * Written fresh for Islestone.
 */
import type { ImportCounts } from './counts';
import type { CsvColumnMapping, CsvMapping } from './csv-mapping';
import type { JiraCatalogue, JiraMapping } from './jira-mapping';

export const WORK_IMPORT_STATUSES = ['MAPPING', 'CHECKING', 'CHECKED', 'IMPORTING', 'STOPPED', 'FAILED', 'COMPLETED', 'UNDOING', 'UNDONE', 'CANCELLED'] as const;
export type WorkImportStatusValue = (typeof WORK_IMPORT_STATUSES)[number];

/** The dry run's answer: "What the import will do" (decision 731). */
export interface ImportDryRunSummary {
    counts: ImportCounts;
    /** Planned refusals by code. */
    refused: Record<string, number>;
    /** Rows written without a parent their cell named, by why. */
    notes: Record<string, number>;
    /** Items whose source key is kept, and those that take a new number in its project. */
    keys: { kept: number; renumbered: number };
    /** Rows the file holds (staged). */
    rows: number;
    /** Open items missing a required field: the import does not start while any is (decision 738). */
    blocking: number;
    /** Values of the file the mapping can map: status, type and priority values found. */
    values: { statuses: string[]; types: string[]; priorities: string[] };
    /** A Jira import's recorded changes that become imported changes of created items (5.5b). */
    changes?: number;
    /** The bytes of the attachments the import will bring (5.5b), against the workspace's file limits. */
    attachmentBytes?: number;
    /** What the source holds and the import does not bring (rule 17): worklogs, votes, comments past the bound, links of ignored types. */
    notImported?: Record<string, number>;
}

export interface ImportOutcomeSummary {
    counts: ImportCounts;
    refused: Record<string, number>;
    /** Assignees and comment authors written as nobody because the member had left (rule 12). */
    peopleGone: number;
    /** Imported changes written (5.5b). */
    changes?: number;
}

/** A Jira import's part of its page (5.5b): the site, the project and filter, the catalogue and the mapping. */
export interface JiraImportView {
    sourceId: string | null;
    sourceRemoved: boolean;
    site: string;
    jql: string | null;
    catalogue: JiraCatalogue;
    mapping: JiraMapping | null;
    /** While the dry run reads the source: the issues read so far. */
    staging: { issues: number; done: boolean } | null;
}

/** A connected source on Settings → Import (5.5b): never its credential, only the last four characters. */
export interface ImportSourceDto {
    id: string;
    kind: 'JIRA' | 'LINEAR' | 'CSV';
    site: string;
    label: string;
    credentialHint: string | null;
    credentialExpiresAt: string | null;
    /** The source refused the credential: it needs a new token. */
    refused: boolean;
    lastUsedAt: string | null;
    createdAt: string;
    connectedBy: { id: string; name: string | null } | null;
}

export interface ImportPersonDto {
    sourceUserId: string;
    /** The source's name or address as written. */
    name: string;
    /** The member the exact address matched (a suggestion until confirmed). */
    suggestedUserId: string | null;
    matchedUserId: string | null;
    basis: 'EMAIL' | 'CHOSEN' | 'NOBODY';
    decided: boolean;
}

export interface WorkImportViewer {
    setMapping: boolean;
    setPeople: boolean;
    dryRun: boolean;
    import: boolean;
    stop: boolean;
    resume: boolean;
    cancel: boolean;
    undo: boolean;
    importAgain: boolean;
}

export interface CsvFileInfo {
    fileName: string;
    encoding: string;
    encodingCertain: boolean;
    delimiter: string;
    headers: string[];
    rowCount: number;
    bytes: number;
}

export interface WorkImportDto {
    id: string;
    sourceKind: 'CSV' | 'JIRA' | 'LINEAR';
    status: WorkImportStatusValue;
    version: number;
    createdAt: string;
    checkedAt: string | null;
    importStartedAt: string | null;
    completedAt: string | null;
    undoneAt: string | null;
    /** The last day "Undo import" is offered (30 days after completion, decision 733). */
    undoUntil: string | null;
    failureCode: string | null;
    file: CsvFileInfo | null;
    /** The first rows of the file, as read (the mapping's preview). */
    sample: string[][];
    /** Each column's distinct values, when it holds at most 50 (for the status, type and priority steps). */
    columnValues: Record<string, string[]>;
    suggested: CsvColumnMapping[];
    mapping: CsvMapping | null;
    dryRun: ImportDryRunSummary | null;
    outcome: ImportOutcomeSummary | null;
    progress: { done: number; total: number } | null;
    startedBy: { id: string; name: string | null };
    actingUser: { id: string; name: string | null };
    previousImportId: string | null;
    /** The project the import wrote into, once known. */
    project: { id: string; keyPrefix: string; name: string } | null;
    /** What "Undo import" asks the person to type: the project's key prefix. */
    undoConfirmation: string | null;
    viewer: WorkImportViewer;
    /** A Jira import's site, project, catalogue and mapping (5.5b); null for a CSV import. */
    jira: JiraImportView | null;
}

export interface WorkImportListItem {
    id: string;
    sourceKind: 'CSV' | 'JIRA' | 'LINEAR';
    status: WorkImportStatusValue;
    fileName: string | null;
    /** A Jira import's project key and site (5.5b). */
    jira: { site: string; projectKey: string } | null;
    createdAt: string;
    completedAt: string | null;
    startedBy: { id: string; name: string | null };
    created: number;
    refused: number;
}

export interface ImportStagedRowDto {
    ordinal: number;
    line: number | null;
    title: string;
    outcome: string | null;
    code: string | null;
}

export interface ImportedChangeDto {
    id: string;
    occurredAt: string;
    who: string | null;
    field: string;
    from: string | null;
    to: string | null;
    sourceKind: 'CSV' | 'JIRA' | 'LINEAR' | null;
}
