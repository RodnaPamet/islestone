/**
 * Planning a checklist version (sub-phase 4.5a; docs/porting/maps/4.5.md,
 * "`ChecklistVersion`, `ChecklistSection`, `ChecklistCheck`"; decision 468).
 * Pure apart from the hash (node's SHA-256) and the key minting, which the
 * caller passes in.
 *
 * - **Keys** (`sectionKey`, `checkKey`): a section or check the editor sends
 *   with a key keeps it; one sent without is new and gets a minted key. A key
 *   the save names must be one the version it replaces holds (of the same
 *   kind), so a key a save dropped is never used again, and none may appear
 *   twice (400 `CHECKLIST_KEY_UNKNOWN`, `CHECKLIST_KEY_REPEATED`). A check may
 *   move to another section and keep its key.
 * - **Limits**: at most 30 sections and 300 checks; zero is never complete:
 *   a version holds at least one check (400 `CHECKLIST_EMPTY`) and every
 *   section at least one (400 `SECTION_EMPTY`). The database holds all three
 *   again (the positions' ranges and uniques, and the deferred trigger).
 * - **Positions**: a section's place in the version (0..29), a check's place
 *   in the whole version in section order (0..299).
 * - **Hashes**: SHA-256 of `canonicalVersion` and of each `canonicalSection`
 *   (`src/lib/checklists/content.ts`).
 *
 * Text arrives already sanitised and trimmed (the usecase's job); this
 * module checks lengths and emptiness only.
 *
 * Written fresh for Islestone.
 */
import { createHash } from 'node:crypto';

import { badRequest } from '@/lib/errors/types';
import { canonicalSection, canonicalVersion } from '@/lib/checklists/content';
import {
    CHECKLIST_CHECKS_MAX,
    CHECKLIST_CHECK_TITLE_MAX,
    CHECKLIST_GUIDANCE_MAX,
    CHECKLIST_SECTIONS_MAX,
    CHECKLIST_SECTION_TITLE_MAX,
    type ChecklistContentInput,
    type ChecklistSectionData,
} from '@/lib/checklists/types';

export function sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The keys the replaced version held; `null` for a first version (no key may be named). */
export interface PreviousKeys {
    sectionKeys: ReadonlySet<string>;
    checkKeys: ReadonlySet<string>;
}

export interface PlannedCheck {
    checkKey: string;
    position: number;
    title: string;
    guidance: string | null;
    evidenceRequired: boolean;
    failNeedsWorkItem: boolean;
    notApplicableAllowed: boolean;
    workItemTypeId: string | null;
}

export interface PlannedSection {
    sectionKey: string;
    position: number;
    title: string;
    signOffRequired: boolean;
    defaultSignerUserId: string | null;
    contentHash: string;
    checks: PlannedCheck[];
}

export interface PlannedVersion {
    name: string;
    description: string | null;
    contentHash: string;
    sections: PlannedSection[];
    /** Every check's failure-item type and every suggested signer named, for the usecase's checks. */
    workItemTypeIds: string[];
    signerUserIds: string[];
}

function refuse(reason: string, message: string, extra: Record<string, unknown> = {}): never {
    throw badRequest(message, { reason, ...extra });
}

function useKey(kind: 'section' | 'check', key: string | undefined, known: ReadonlySet<string> | null, seen: Set<string>, mint: () => string): string {
    if (key === undefined) {
        let fresh = mint();
        while (seen.has(fresh) || known?.has(fresh)) fresh = mint();
        seen.add(fresh);
        return fresh;
    }
    if (!known || !known.has(key)) {
        refuse('CHECKLIST_KEY_UNKNOWN', `A ${kind} names a key the version it replaces does not hold; send a new ${kind} without a key.`, { kind, key });
    }
    if (seen.has(key)) refuse('CHECKLIST_KEY_REPEATED', `Two ${kind}s name the same key.`, { kind, key });
    seen.add(key);
    return key;
}

/**
 * Plan a version from the editor's cleaned content. `previous` is the
 * replaced version's keys (`null` for version 1); `mint` makes a fresh key.
 */
export function planChecklistVersion(input: ChecklistContentInput & { description: string | null }, previous: PreviousKeys | null, mint: () => string): PlannedVersion {
    if (input.sections.length === 0) refuse('CHECKLIST_EMPTY', 'A checklist holds at least one check.');
    if (input.sections.length > CHECKLIST_SECTIONS_MAX) refuse('CHECKLIST_TOO_LARGE', `A checklist holds at most ${CHECKLIST_SECTIONS_MAX} sections.`);
    const total = input.sections.reduce((n, s) => n + s.checks.length, 0);
    if (total === 0) refuse('CHECKLIST_EMPTY', 'A checklist holds at least one check.');
    if (total > CHECKLIST_CHECKS_MAX) refuse('CHECKLIST_TOO_LARGE', `A checklist holds at most ${CHECKLIST_CHECKS_MAX} checks.`);

    const seenSections = new Set<string>();
    const seenChecks = new Set<string>();
    const typeIds = new Set<string>();
    const signers = new Set<string>();
    let checkPosition = 0;
    const sections: PlannedSection[] = input.sections.map((s, sectionIndex) => {
        if (!s.title) refuse('SECTION_TITLE_REQUIRED', `Section ${sectionIndex + 1} needs a title.`);
        if (s.title.length > CHECKLIST_SECTION_TITLE_MAX) refuse('SECTION_TITLE_TOO_LONG', `A section title is at most ${CHECKLIST_SECTION_TITLE_MAX} characters.`);
        if (s.checks.length === 0) refuse('SECTION_EMPTY', `Section ${sectionIndex + 1} holds no check; every section holds at least one.`, { position: sectionIndex });
        const sectionKey = useKey('section', s.sectionKey, previous?.sectionKeys ?? null, seenSections, mint);
        const signOffRequired = s.signOffRequired === true;
        const defaultSignerUserId = signOffRequired ? s.defaultSignerUserId ?? null : null;
        if (!signOffRequired && s.defaultSignerUserId) {
            refuse('SIGNER_WITHOUT_SIGN_OFF', 'A suggested signer is named only on a section that needs a sign-off.');
        }
        if (defaultSignerUserId) signers.add(defaultSignerUserId);
        const checks: PlannedCheck[] = s.checks.map((c, checkIndex) => {
            if (!c.title) refuse('CHECK_TITLE_REQUIRED', `Check ${checkIndex + 1} of section ${sectionIndex + 1} needs a title.`);
            if (c.title.length > CHECKLIST_CHECK_TITLE_MAX) refuse('CHECK_TITLE_TOO_LONG', `A check title is at most ${CHECKLIST_CHECK_TITLE_MAX} characters.`);
            const guidance = c.guidance ? c.guidance : null;
            if (guidance && guidance.length > CHECKLIST_GUIDANCE_MAX) refuse('GUIDANCE_TOO_LONG', `Guidance is at most ${CHECKLIST_GUIDANCE_MAX} characters.`);
            const workItemTypeId = c.workItemTypeId ?? null;
            if (workItemTypeId) typeIds.add(workItemTypeId);
            return {
                checkKey: useKey('check', c.checkKey, previous?.checkKeys ?? null, seenChecks, mint),
                position: checkPosition++,
                title: c.title,
                guidance,
                evidenceRequired: c.evidenceRequired === true,
                failNeedsWorkItem: c.failNeedsWorkItem === true,
                notApplicableAllowed: c.notApplicableAllowed !== false,
                workItemTypeId,
            };
        });
        return {
            sectionKey,
            position: sectionIndex,
            title: s.title,
            signOffRequired,
            defaultSignerUserId,
            contentHash: sha256Hex(canonicalSection({ title: s.title, signOffRequired, checks })),
            checks,
        };
    });
    const asData: ChecklistSectionData[] = sections.map((s) => ({
        sectionKey: s.sectionKey,
        title: s.title,
        signOffRequired: s.signOffRequired,
        defaultSignerUserId: s.defaultSignerUserId,
        checks: s.checks.map(({ position: _p, ...c }) => c),
    }));
    return {
        name: input.name,
        description: input.description,
        contentHash: sha256Hex(canonicalVersion({ name: input.name, description: input.description, sections: asData })),
        sections,
        workItemTypeIds: [...typeIds],
        signerUserIds: [...signers],
    };
}
