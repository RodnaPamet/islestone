/**
 * The checklist editor's draft (sub-phase 4.5a): pure, client-safe. A draft
 * holds each section's and check's key from the version it was opened on, so
 * a save sends it back and "the same check" survives an edit or a move; a
 * section or check added here has no key, and the server mints one. Moves
 * keep a check in its section. The server re-checks every rule
 * (`planChecklistVersion`); nothing here is the only check.
 *
 * Written fresh for Islestone.
 */
import type { ChecklistContentInput, ChecklistData } from '@/lib/checklists/types';

export interface CheckDraft {
    localId: string;
    checkKey?: string;
    title: string;
    guidance: string;
    evidenceRequired: boolean;
    failNeedsWorkItem: boolean;
    notApplicableAllowed: boolean;
    workItemTypeId: string | null;
}

export interface SectionDraft {
    localId: string;
    sectionKey?: string;
    title: string;
    signOffRequired: boolean;
    defaultSignerUserId: string | null;
    checks: CheckDraft[];
}

export interface ChecklistDraft {
    name: string;
    description: string;
    recipientListId: string | null;
    sections: SectionDraft[];
}

let nextLocal = 0;
const localId = () => `draft-${++nextLocal}`;

export function newCheck(): CheckDraft {
    return { localId: localId(), title: '', guidance: '', evidenceRequired: false, failNeedsWorkItem: false, notApplicableAllowed: true, workItemTypeId: null };
}

export function newSection(): SectionDraft {
    return { localId: localId(), title: '', signOffRequired: false, defaultSignerUserId: null, checks: [newCheck()] };
}

/** A new checklist: one section of one check, as zero is never complete. */
export function emptyDraft(): ChecklistDraft {
    return { name: '', description: '', recipientListId: null, sections: [newSection()] };
}

/** A checklist's current version, as the editor holds it. */
export function draftOf(c: ChecklistData): ChecklistDraft {
    return {
        name: c.current.name,
        description: c.current.description ?? '',
        recipientListId: c.recipientListId,
        sections: c.current.sections.map((s) => ({
            localId: localId(),
            sectionKey: s.sectionKey,
            title: s.title,
            signOffRequired: s.signOffRequired,
            defaultSignerUserId: s.defaultSignerUserId,
            checks: s.checks.map((k) => ({
                localId: localId(),
                checkKey: k.checkKey,
                title: k.title,
                guidance: k.guidance ?? '',
                evidenceRequired: k.evidenceRequired,
                failNeedsWorkItem: k.failNeedsWorkItem,
                notApplicableAllowed: k.notApplicableAllowed,
                workItemTypeId: k.workItemTypeId,
            })),
        })),
    };
}

/** What a save sends: the whole checklist, keys kept. A workspace checklist names no signer. */
export function draftToInput(d: ChecklistDraft, isProjectChecklist: boolean): ChecklistContentInput {
    return {
        name: d.name,
        description: d.description.trim() === '' ? null : d.description,
        recipientListId: d.recipientListId,
        sections: d.sections.map((s) => ({
            ...(s.sectionKey ? { sectionKey: s.sectionKey } : {}),
            title: s.title,
            signOffRequired: s.signOffRequired,
            defaultSignerUserId: isProjectChecklist && s.signOffRequired ? s.defaultSignerUserId : null,
            checks: s.checks.map((k) => ({
                ...(k.checkKey ? { checkKey: k.checkKey } : {}),
                title: k.title,
                guidance: k.guidance.trim() === '' ? null : k.guidance,
                evidenceRequired: k.evidenceRequired,
                failNeedsWorkItem: k.failNeedsWorkItem,
                notApplicableAllowed: k.notApplicableAllowed,
                workItemTypeId: k.failNeedsWorkItem ? k.workItemTypeId : null,
            })),
        })),
    };
}

function swap<T>(list: readonly T[], index: number, by: -1 | 1): T[] {
    const target = index + by;
    if (index < 0 || index >= list.length || target < 0 || target >= list.length) return [...list];
    const out = [...list];
    [out[index], out[target]] = [out[target]!, out[index]!];
    return out;
}

export function moveSection(d: ChecklistDraft, index: number, by: -1 | 1): ChecklistDraft {
    return { ...d, sections: swap(d.sections, index, by) };
}

export function moveCheck(d: ChecklistDraft, sectionIndex: number, index: number, by: -1 | 1): ChecklistDraft {
    return { ...d, sections: d.sections.map((s, i) => (i === sectionIndex ? { ...s, checks: swap(s.checks, index, by) } : s)) };
}

export function addSection(d: ChecklistDraft): ChecklistDraft {
    return { ...d, sections: [...d.sections, newSection()] };
}

export function addCheck(d: ChecklistDraft, sectionIndex: number): ChecklistDraft {
    return { ...d, sections: d.sections.map((s, i) => (i === sectionIndex ? { ...s, checks: [...s.checks, newCheck()] } : s)) };
}

export function removeSection(d: ChecklistDraft, index: number): ChecklistDraft {
    return { ...d, sections: d.sections.filter((_, i) => i !== index) };
}

export function removeCheck(d: ChecklistDraft, sectionIndex: number, index: number): ChecklistDraft {
    return { ...d, sections: d.sections.map((s, i) => (i === sectionIndex ? { ...s, checks: s.checks.filter((_, j) => j !== index) } : s)) };
}
