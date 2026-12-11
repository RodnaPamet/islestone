/**
 * Putting a canvas back to one of its versions (sub-phase 4.2d;
 * `docs/canvas.md`, "Versions"; ADR 0016 §5; owner decision 395).
 *
 * A canvas version keeps the canvas's Yjs state and its validated projection
 * (`PageVersion.state`, `contentJson`). A restore is a forward change, never
 * a rewind of the live document: `canvasVersionRecords` reads the version's
 * records (its state decoded into a scratch document, carried to the current
 * schema revision by `upgradeCanvasDoc` and projected over the canvas schema;
 * the stored projection's records when the version holds no state), and
 * `applyCanvasRestore` writes, in ONE Yjs transaction with the caller's
 * origin, every record the version holds that the live canvas lacks or holds
 * differently, and removes every record the version lacks. The live
 * document's `meta` (its tldraw schema and revision) is left as it is, so the
 * editors on it keep editing, and they see one change. Every record written
 * has passed the canvas schema; a version whose records cannot be read
 * changes nothing (`null`).
 *
 * Pure apart from the documents it is given, and client-safe (the versions
 * view reads a version's records with `canvasContentRecords`). Written fresh
 * for Islestone.
 */
import * as Y from 'yjs';

import { projectCanvasDoc } from './projection';
import { CANVAS_RECORDS_MAP, parseCanvasRecord, type CanvasKind, type CanvasRecord } from './schema';
import { upgradeCanvasDoc } from './schema-upgrade';

/**
 * A version's records by id, from its state when it has one, else from its
 * stored projection. The state is projected over the canvas's own kind
 * (decision 401, 4.6a): an electrical design's symbols survive its restore.
 */
export function canvasVersionRecords(version: { state: string | null; contentJson: string }, kind: CanvasKind = 'whiteboard'): Map<string, CanvasRecord> | null {
    if (version.state) {
        const scratch = new Y.Doc();
        try {
            Y.applyUpdate(scratch, Uint8Array.from(atob(version.state), (c) => c.charCodeAt(0)));
            upgradeCanvasDoc(scratch);
            const projected = projectCanvasDoc(scratch, kind);
            if (projected.over) return null;
            return new Map(projected.content.records.map((r) => [r.id, r] as const));
        } catch {
            // Fall through to the stored projection.
        } finally {
            scratch.destroy();
        }
    }
    return canvasContentRecords(version.contentJson);
}

/** A stored canvas projection's records by id, each through the canvas schema; `null` when it does not parse. */
export function canvasContentRecords(contentJson: string): Map<string, CanvasRecord> | null {
    let raw: unknown;
    try {
        raw = JSON.parse(contentJson);
    } catch {
        return null;
    }
    const list = raw && typeof raw === 'object' ? (raw as { records?: unknown }).records : undefined;
    if (!Array.isArray(list)) return null;
    const out = new Map<string, CanvasRecord>();
    for (const value of list) {
        const parsed = parseCanvasRecord(value);
        if (!parsed.ok) return null;
        out.set(parsed.record.id, parsed.record);
    }
    return out;
}

/** A value's JSON with its object keys sorted, so two equal records compare equal whatever their key order. */
export function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

export interface CanvasRestoreCounts {
    /** Records the version holds that the live canvas did not. */
    added: number;
    /** Records both hold, written because they differ. */
    changed: number;
    /** Records the live canvas held that the version does not. */
    removed: number;
}

/** Put the live canvas's records to `target`, in one transaction (module docblock). */
export function applyCanvasRestore(doc: Y.Doc, target: ReadonlyMap<string, CanvasRecord>, origin: unknown): CanvasRestoreCounts {
    const records = doc.getMap<unknown>(CANVAS_RECORDS_MAP);
    const counts: CanvasRestoreCounts = { added: 0, changed: 0, removed: 0 };
    doc.transact(() => {
        for (const key of [...records.keys()]) {
            if (target.has(key)) continue;
            records.delete(key);
            counts.removed += 1;
        }
        for (const [id, record] of target) {
            const live = records.get(id);
            if (live === undefined) counts.added += 1;
            else if (stableJson(live) === stableJson(record)) continue;
            else counts.changed += 1;
            records.set(id, record);
        }
    }, origin);
    return counts;
}

/** The texts of a set of records in reading order, as the store path projects them (`projectCanvasDoc`'s `texts`, over the canvas's kind). */
export function canvasRecordTexts(records: Iterable<CanvasRecord>, kind: CanvasKind = 'whiteboard'): string[] {
    const scratch = new Y.Doc();
    try {
        const map = scratch.getMap<unknown>(CANVAS_RECORDS_MAP);
        scratch.transact(() => {
            for (const record of records) map.set(record.id, record);
        });
        return projectCanvasDoc(scratch, kind).texts;
    } finally {
        scratch.destroy();
    }
}
