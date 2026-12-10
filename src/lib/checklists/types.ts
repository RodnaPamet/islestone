/**
 * Checklists' client-safe shapes, limits and paths (sub-phase 4.5a;
 * docs/porting/maps/4.5.md; owner decisions 466 to 468; ADR 0018). A
 * checklist is a definition of ordered sections holding ordered checks (ADR
 * 0006 "Checklist", "Checklist section", "Check"), of the workspace
 * (`projectId` null) or one project, saved in versions that never change.
 *
 * Written fresh for Islestone.
 */

/** A checklist's (and a version's) name, after sanitising (CHECKed). */
export const CHECKLIST_NAME_MAX = 200;
/** A version's description (CHECKed in the schema, encrypted). */
export const CHECKLIST_DESCRIPTION_MAX = 5_000;
/** A section's title (CHECKed). */
export const CHECKLIST_SECTION_TITLE_MAX = 200;
/** A check's title (CHECKed). */
export const CHECKLIST_CHECK_TITLE_MAX = 500;
/** A check's guidance (encrypted). */
export const CHECKLIST_GUIDANCE_MAX = 5_000;
/** Sections in one version (the position's range, CHECKed). */
export const CHECKLIST_SECTIONS_MAX = 30;
/** Checks in one version (the position's range, CHECKed). */
export const CHECKLIST_CHECKS_MAX = 300;
/** A section's or a check's key (CHECKed). */
export const CHECKLIST_KEY_MAX = 64;

export interface ChecklistCheckData {
    /** Kept from version to version for "the same check". */
    checkKey: string;
    title: string;
    guidance: string | null;
    evidenceRequired: boolean;
    failNeedsWorkItem: boolean;
    notApplicableAllowed: boolean;
    /** The failure item's default type; it may have been archived since. */
    workItemTypeId: string | null;
}

export interface ChecklistSectionData {
    /** Kept from version to version for "the same section". */
    sectionKey: string;
    title: string;
    signOffRequired: boolean;
    /** A project checklist's suggested signer (re-checked when a record starts, 4.5b). */
    defaultSignerUserId: string | null;
    checks: ChecklistCheckData[];
}

/** One version, whole. */
export interface ChecklistVersionData {
    number: number;
    name: string;
    description: string | null;
    contentHash: string;
    createdByUserId: string;
    createdAt: string;
    sections: ChecklistSectionData[];
}

/** One version's line in the versions list (read-only). */
export interface ChecklistVersionSummary {
    number: number;
    name: string;
    contentHash: string;
    sectionCount: number;
    checkCount: number;
    createdByUserId: string;
    createdAt: string;
}

/** A checklist in a list. */
export interface ChecklistSummary {
    id: string;
    /** `null`: a workspace checklist. */
    projectId: string | null;
    name: string;
    currentVersionNumber: number;
    recipientListId: string | null;
    archived: boolean;
    createdByUserId: string;
    createdAt: string;
    updatedAt: string;
}

/** A checklist with its current version. */
export interface ChecklistData extends ChecklistSummary {
    current: ChecklistVersionData;
}

/** What a save answers: the checklist, and whether it wrote a new version. */
export interface ChecklistSaveResult {
    checklist: ChecklistData;
    /** False when the content equals the current version's: no version is written. */
    versionSaved: boolean;
}

/** What the server offers a viewer, asked from the predicates the usecases assert. */
export interface ChecklistAffordances {
    /** Read checklists (`checklists.view`). */
    view: boolean;
    /** Start a record, record its results and complete it (`checklists.record`; 4.5b). */
    record: boolean;
    /** Create, change, archive and restore workspace checklists (`checklists.manage` and `admin.manage`). */
    manageWorkspaceChecklists: boolean;
    /** Create, change, archive and restore a project's checklists (`checklists.manage`). */
    manageProjectChecklists: boolean;
}

// ─── The editor's draft ────────────────────────────────────────────────────

/** A check as the editor sends it: an existing key kept, none for a new one. */
export interface ChecklistCheckInput {
    checkKey?: string;
    title: string;
    guidance?: string | null;
    evidenceRequired?: boolean;
    failNeedsWorkItem?: boolean;
    notApplicableAllowed?: boolean;
    workItemTypeId?: string | null;
}

export interface ChecklistSectionInput {
    sectionKey?: string;
    title: string;
    signOffRequired?: boolean;
    defaultSignerUserId?: string | null;
    checks: ChecklistCheckInput[];
}

/** A whole checklist as saved: a create, or a new version. */
export interface ChecklistContentInput {
    name: string;
    description?: string | null;
    recipientListId?: string | null;
    sections: ChecklistSectionInput[];
}

// ─── Paths (tenant-relative) ───────────────────────────────────────────────

export function workspaceChecklistsApiPath(): string {
    return '/checklists';
}

export function projectChecklistsApiPath(projectId: string): string {
    return `/projects/${encodeURIComponent(projectId)}/checklists`;
}

/** One checklist's write path, under its own scope. */
export function checklistWritePath(checklist: Pick<ChecklistSummary, 'id' | 'projectId'>): string {
    return checklist.projectId === null
        ? `/checklists/${encodeURIComponent(checklist.id)}`
        : `/projects/${encodeURIComponent(checklist.projectId)}/checklists/${encodeURIComponent(checklist.id)}`;
}

/** One checklist's read path (either scope). */
export function checklistReadPath(checklistId: string): string {
    return `/checklists/${encodeURIComponent(checklistId)}`;
}

export function checklistVersionsPath(checklistId: string): string {
    return `/checklists/${encodeURIComponent(checklistId)}/versions`;
}

export function checklistVersionPath(checklistId: string, number: number): string {
    return `/checklists/${encodeURIComponent(checklistId)}/versions/${number}`;
}

/** The pages (tenant-relative). */
export const CHECKLISTS_PAGE = '/checklists';

/** One checklist's editor, whichever its scope (a project's checklist is edited at the same address). */
export function checklistEditorPage(checklist: Pick<ChecklistSummary, 'id'>): string {
    return `/checklists/${encodeURIComponent(checklist.id)}`;
}

/** A new checklist's editor: the workspace's, or a project's. */
export function newChecklistPage(projectKey: string | null): string {
    return projectKey === null ? '/checklists/new' : `/projects/${encodeURIComponent(projectKey)}/checklists/new`;
}

export function projectChecklistsPage(projectKey: string): string {
    return `/projects/${encodeURIComponent(projectKey)}/checklists`;
}
