'use client';

/**
 * Work items on a canvas, everything but tldraw (sub-phase 4.2c; decisions
 * 392 to 394; `docs/canvas.md`, "Work items on the canvas"). The editor
 * (`CanvasEditor.tsx`, the one file that loads tldraw) renders each work item
 * shape with `WorkItemCard` and holds the store; this file holds what the
 * person sees beside it, so nothing here imports tldraw and all of it rides
 * the editor's own chunk:
 *
 *   - `CanvasItemsProvider`: the refs read for the item shapes the canvas
 *     holds (`useWorkItemRefs`, five reads of 100, registered with the
 *     work-item cache and live) and the roster's names, handed to every card
 *     through context (tldraw renders shapes inside the editor's React tree);
 *   - `WorkItemCard`: the item's key, title, state, assignee and due date
 *     now, or "No access" at the shape's size, the same for a missing,
 *     deleted, purged or invisible item (a reader learns nothing from the
 *     difference);
 *   - `CanvasItemsBar`: "Add work item", "Create work items (n)" and "Make it
 *     a dependency", above the canvas (never over its bottom-right corner),
 *     each offered only where the server's `canvasAffordances` say so;
 *   - `AddWorkItemDialog`: the palette's work-item search, several chosen,
 *     placed at the viewport's centre;
 *   - `CreateWorkItemsDialog`: the project, type and state, the fields the
 *     type's field set requires (`useFieldSet`, the server's own rules), and
 *     one editable title per shape, sent as one all-or-nothing create.
 *
 * Written fresh for Islestone.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { createContext, useContext, useMemo, useState, type FormEvent, type ReactNode } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { DatePicker } from '@/components/ui/date-picker/date-picker';
import { parseYMD, toYMD } from '@/components/ui/date-picker/date-utils';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { useCanvasItemSearch, useCanvasItemWrites, type CanvasCreatedItem } from '@/components/work-items/data/use-canvas-items';
import { useProjectCustomFields } from '@/components/work-items/data/use-custom-fields';
import { useFieldSet } from '@/components/work-items/data/use-field-sets';
import { memberLabel, useMembers, useWorkConfig } from '@/components/work-items/data/use-work-config';
import { useWorkItemRefs } from '@/components/work-items/data/use-work-item-refs';
import { CustomFieldInput } from '@/components/work-items/fields/CustomFieldInput';
import { EstimateInput } from '@/components/work-items/fields/EstimateInput';
import {
    AssigneePicker,
    CyclePicker,
    GoalPicker,
    LabelsPicker,
    MilestonePicker,
    PriorityPicker,
    StatePicker,
    TypePicker,
    WaitingOnPicker,
} from '@/components/work-items/pickers';
import { ApiClientError } from '@/lib/data/api-client';
import { CANVAS_CREATE_ITEMS_MAX, CANVAS_ITEM_TITLE_MAX, type CanvasAffordances } from '@/lib/canvas/work-items';
import { CANVAS_LIMITS } from '@/lib/canvas/schema';
import { useTenantHref } from '@/lib/tenant-context-provider';
import type { CustomFieldValueData } from '@/lib/work-items/custom-fields';
import { estimateColumnOf } from '@/lib/work-items/estimate';
import { fieldSetGaps, requirementOf, type FieldKey } from '@/lib/work-items/field-sets';
import type { WorkItemRef } from '@/lib/work-items/refs';
import type { WorkItemPriority } from '@/lib/work-items/types';
import { workItemPath } from '@/lib/work-item-paths';

// ─── The cards ────────────────────────────────────────────────────────────

interface CanvasItemsData {
    /** False for a reader of no work items: every card reads "No access". */
    readsItems: boolean;
    refs: Map<string, WorkItemRef>;
    people: Map<string, string>;
}

const CanvasItemsContext = createContext<CanvasItemsData>({ readsItems: false, refs: new Map(), people: new Map() });

/** The item shapes' answers for every card under it; `ids` are the work items the canvas's shapes name. */
export function CanvasItemsProvider({ ids, readsItems, children }: { ids: readonly string[]; readsItems: boolean; children: ReactNode }) {
    const refs = useWorkItemRefs(readsItems ? ids : NO_IDS);
    const { members } = useMembers(readsItems && ids.length > 0);
    const people = useMemo(() => {
        const out = new Map<string, string>();
        for (const m of members) {
            const label = memberLabel(m);
            if (label) out.set(m.id, label);
        }
        return out;
    }, [members]);
    const value = useMemo(() => ({ readsItems, refs, people }), [readsItems, refs, people]);
    return <CanvasItemsContext.Provider value={value}>{children}</CanvasItemsContext.Provider>;
}
const NO_IDS: readonly string[] = [];

/** The refs the cards read, for the bar's dependency question. */
export function useCanvasItemRefs(): Map<string, WorkItemRef> {
    return useContext(CanvasItemsContext).refs;
}

/**
 * One work item shape's face: what the item is now, for this reader. The
 * link opens the item's page; its pointer-down is the link's own, so a click
 * on it never starts a drag of the shape.
 */
export function WorkItemCard({ workItemId }: { workItemId: string }) {
    const tCard = useTranslations('pages.canvas.items');
    const tenantHref = useTenantHref();
    const data = useContext(CanvasItemsContext);
    const ref = data.readsItems ? data.refs.get(workItemId) : ({ id: workItemId, access: 'none' } as const);
    return (
        <div
            className="flex h-full w-full flex-col gap-1 overflow-hidden rounded-md border border-border-default bg-bg-default p-2 text-left text-xs text-content-default shadow-sm"
            data-canvas-work-item=""
            data-id={workItemId}
            data-access={ref?.access ?? 'loading'}
        >
            {!ref ? (
                <p className="text-content-muted">{tCard('loading')}</p>
            ) : ref.access === 'none' ? (
                <p className="text-content-muted" data-testid="canvas-item-no-access">
                    {tCard('noAccess')}
                </p>
            ) : (
                <>
                    <Link
                        href={tenantHref(workItemPath(workItemId))}
                        className="line-clamp-2 text-sm font-medium text-content-emphasis hover:underline"
                        aria-label={tCard('open', { key: ref.key })}
                        onPointerDown={(e) => e.stopPropagation()}
                        draggable={false}
                    >
                        <span className="font-mono text-content-muted">{ref.key}</span> {ref.title}
                    </Link>
                    <span className="flex flex-wrap gap-x-default gap-y-1 text-content-muted">
                        <span data-state={ref.stateCategory}>{ref.stateName}</span>
                        <span>{ref.assigneeId ? (data.people.get(ref.assigneeId) ?? '') : tCard('unassigned')}</span>
                        {ref.dueDate && <span>{tCard('due', { date: ref.dueDate })}</span>}
                    </span>
                </>
            )}
        </div>
    );
}

// ─── The bar ──────────────────────────────────────────────────────────────

export interface CanvasItemsSelection {
    /** The selected stickies, text and geo shapes with text, in the order they were selected. */
    convertible: Array<{ shapeId: string; title: string }>;
    /** The one selected connector's items, when both its ends are item shapes. */
    connector: { fromItemId: string; toItemId: string } | null;
}

export function CanvasItemsBar({
    affordances,
    editable,
    selection,
    onAdd,
    onCreate,
    onDependency,
}: {
    affordances: CanvasAffordances;
    /** The canvas takes the person's edits now (the binding's mode). */
    editable: boolean;
    selection: CanvasItemsSelection;
    onAdd: () => void;
    onCreate: () => void;
    onDependency: () => void;
}) {
    const tBar = useTranslations('pages.canvas.items');
    const refs = useCanvasItemRefs();
    const connectorReadable =
        selection.connector !== null &&
        refs.get(selection.connector.fromItemId)?.access === 'read' &&
        refs.get(selection.connector.toItemId)?.access === 'read';
    const showAdd = affordances.placeItems;
    const showCreate = affordances.createWorkItems;
    const showDependency = affordances.addDependencies;
    if (!showAdd && !showCreate && !showDependency) return null;
    return (
        <div role="toolbar" aria-label={tBar('toolbar')} className="flex flex-wrap items-center gap-tight" data-testid="canvas-items-bar">
            {showAdd && <Button variant="secondary" text={tBar('add')} disabled={!editable} onClick={onAdd} data-testid="canvas-add-item" />}
            {showCreate && (
                <Button
                    variant="secondary"
                    text={selection.convertible.length > 0 ? tBar('createCount', { count: selection.convertible.length }) : tBar('create')}
                    disabled={!editable || selection.convertible.length === 0}
                    onClick={onCreate}
                    data-testid="canvas-create-items"
                />
            )}
            {showDependency && (
                <Button
                    variant="secondary"
                    text={tBar('dependency')}
                    disabled={!connectorReadable}
                    onClick={onDependency}
                    data-testid="canvas-make-dependency"
                />
            )}
        </div>
    );
}

// ─── "Add work item" ──────────────────────────────────────────────────────

export function AddWorkItemDialog({ room, onPlace, onClose }: { room: number; onPlace: (ids: string[]) => void; onClose: () => void }) {
    const tAdd = useTranslations('pages.canvas.items');
    const [q, setQ] = useState('');
    const [chosen, setChosen] = useState<Map<string, string>>(new Map());
    const { hits, loading } = useCanvasItemSearch(q);
    const toggle = (id: string, label: string) =>
        setChosen((prev) => {
            const next = new Map(prev);
            if (next.has(id)) next.delete(id);
            else if (next.size < room) next.set(id, label);
            return next;
        });
    const submit = (e: FormEvent) => {
        e.preventDefault();
        if (chosen.size === 0) return;
        onPlace([...chosen.keys()]);
        onClose();
    };
    return (
        <Modal
            showModal
            setShowModal={(v) => {
                const next = typeof v === 'function' ? v(true) : v;
                if (!next) onClose();
            }}
            title={tAdd('addTitle')}
            onClose={onClose}
        >
            <Modal.Header title={tAdd('addTitle')} description={tAdd('room', { limit: CANVAS_LIMITS.workItemShapes, room })} />
            <Modal.Form onSubmit={submit}>
                <Modal.Body>
                    <div className="space-y-default">
                        <FormField label={tAdd('searchLabel')} description={q.trim().length < 2 ? tAdd('searchHint') : undefined}>
                            <Input id="canvas-item-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={tAdd('searchPlaceholder')} autoFocus autoComplete="off" />
                        </FormField>
                        {q.trim().length >= 2 && !loading && hits.length === 0 && <p className="text-sm text-content-muted">{tAdd('noHits')}</p>}
                        {hits.length > 0 && (
                            <ul className="space-y-1" aria-label={tAdd('searchLabel')}>
                                {hits.map((hit) => {
                                    const label = `${hit.key} ${hit.title}`;
                                    const checked = chosen.has(hit.id);
                                    return (
                                        <li key={hit.id}>
                                            <label className="flex cursor-pointer items-center gap-tight text-sm">
                                                <input
                                                    type="checkbox"
                                                    checked={checked}
                                                    disabled={!checked && chosen.size >= room}
                                                    onChange={() => toggle(hit.id, label)}
                                                />
                                                <span>
                                                    <span className="font-mono text-content-muted">{hit.key}</span> {hit.title}
                                                </span>
                                            </label>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </div>
                </Modal.Body>
                <Modal.Footer>
                    <Modal.Actions>
                        <Button type="button" variant="secondary" text={tAdd('cancel')} onClick={onClose} />
                        <Button type="submit" variant="primary" text={tAdd('place', { count: chosen.size })} disabled={chosen.size === 0} data-testid="canvas-add-place" />
                    </Modal.Actions>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}

// ─── "Create work items" ──────────────────────────────────────────────────

/** A row "Create work items" makes: a shape (a sticky, a text or geo shape, an electrical symbol) or a bill of materials line (4.6d). */
export type CanvasItemRow = { shapeId: string; title: string } | { line: string; title: string };
const rowKey = (row: CanvasItemRow | undefined) => (!row ? undefined : 'shapeId' in row ? row.shapeId : `line:${row.line}`);

interface SharedFields {
    projectId: string;
    typeId: string;
    stateId: string;
    priority: WorkItemPriority;
    assigneeId: string | null;
    waitingOnUserId: string | null;
    labelIds: string[];
    startDate: string | null;
    dueDate: string | null;
    cycleId: string | null;
    milestoneId: string | null;
    goalId: string | null;
    estimate: number | null;
    customFields: Record<string, CustomFieldValueData>;
}

export function CreateWorkItemsDialog({
    pageId,
    projectId,
    shapes,
    room,
    onCreated,
    onClose,
    description,
}: {
    pageId: string;
    /** A project canvas's project (changeable); `null` on a workspace canvas, which asks. */
    projectId: string | null;
    /** One row per shape, or (4.6d) per bill of materials line, each with its proposed title. */
    shapes: ReadonlyArray<CanvasItemRow>;
    /** How many more work items the canvas takes (item shapes and linked symbols). */
    room: number;
    onCreated: (items: CanvasCreatedItem[]) => void;
    onClose: () => void;
    /** What the rows become, when not the whiteboard's shapes (4.6d's electrical design). */
    description?: string;
}) {
    const tCreate = useTranslations('pages.canvas.items');
    const tFields = useTranslations('workItems');
    const config = useWorkConfig();
    const writes = useCanvasItemWrites(pageId);
    const liveProjects = useMemo(() => config.projects.filter((p) => !p.archived), [config]);
    const initialProject = projectId && liveProjects.some((p) => p.id === projectId) ? projectId : (liveProjects[0]?.id ?? '');
    const defaultState = (pid: string) => {
        const states = config.statesOfTeam(config.projectById.get(pid)?.teamId ?? '');
        return (states.find((s) => s.isDefault) ?? states[0])?.id ?? '';
    };
    const [form, setForm] = useState<SharedFields>(() => ({
        projectId: initialProject,
        typeId: config.types[0]?.id ?? '',
        stateId: defaultState(initialProject),
        priority: 'NONE',
        assigneeId: null,
        waitingOnUserId: null,
        labelIds: [],
        startDate: null,
        dueDate: null,
        cycleId: null,
        milestoneId: null,
        goalId: null,
        estimate: null,
        customFields: {},
    }));
    const [titles, setTitles] = useState<string[]>(() => shapes.map((s) => s.title));
    const [error, setError] = useState<string | null>(null);
    const [submitting, setSubmitting] = useState(false);

    const set = <K extends keyof SharedFields>(key: K, value: SharedFields[K]) => setForm((f) => ({ ...f, [key]: value }));
    const changeProject = (pid: string) =>
        setForm((f) => ({ ...f, projectId: pid, stateId: defaultState(pid), labelIds: [], cycleId: null, milestoneId: null, estimate: null, customFields: {} }));

    const teamId = config.projectById.get(form.projectId)?.teamId ?? '';
    const stateCategory = config.stateById.get(form.stateId)?.category;
    const stateClosed = stateCategory === 'DONE' || stateCategory === 'CANCELLED';
    const projectFields = useProjectCustomFields(form.projectId || undefined);
    const liveFields = useMemo(() => projectFields.filter((f) => !f.archived && f.projectId === form.projectId), [projectFields, form.projectId]);
    const fieldSet = useFieldSet(form.typeId || undefined, form.projectId || undefined, liveFields.map((f) => f.id));
    const required = (key: FieldKey) => requirementOf(fieldSet, key) === 'REQUIRED';
    const estimateUnit = config.estimateUnitOfProject(form.projectId) ?? null;
    // Every item made from a shape has no description (its text is the title): a type that requires one cannot take them.
    const needsDescription = !stateClosed && required('description');
    const tooMany = shapes.length > CANVAS_CREATE_ITEMS_MAX;
    const noRoom = shapes.length > room;

    const submit = async (e: FormEvent) => {
        e.preventDefault();
        const cleaned = titles.map((t) => t.replace(/\s+/g, ' ').trim());
        if (cleaned.some((t) => t.length === 0)) {
            setError(tCreate('titleRequired'));
            return;
        }
        if (!stateClosed) {
            const gaps = fieldSetGaps(fieldSet, {
                description: null,
                assigneeId: form.assigneeId,
                waitingOnUserId: form.waitingOnUserId,
                priority: form.priority,
                labelIds: form.labelIds,
                startDate: form.startDate,
                dueDate: form.dueDate,
                cycleId: form.cycleId,
                milestoneId: form.milestoneId,
                goalId: form.goalId,
                estimate: form.estimate,
                customFields: form.customFields,
            }).filter((k) => k !== 'description');
            if (gaps.length > 0) {
                const name = (k: FieldKey) => (k.startsWith('cf:') ? (liveFields.find((f) => f.id === k.slice(3))?.name ?? k) : tFields(`fieldSet.field.${k}`));
                setError(tFields('fieldSet.missingBeforeCreate', { fields: gaps.map(name).join(', ') }));
                return;
            }
        }
        const body: Record<string, unknown> = {
            projectId: form.projectId,
            typeId: form.typeId,
            ...(form.stateId ? { stateId: form.stateId } : {}),
            ...(form.priority !== 'NONE' ? { priority: form.priority } : {}),
            ...(form.assigneeId ? { assigneeId: form.assigneeId } : {}),
            ...(form.waitingOnUserId && !stateClosed ? { waitingOnUserId: form.waitingOnUserId } : {}),
            ...(form.labelIds.length ? { labelIds: form.labelIds } : {}),
            ...(form.startDate ? { startDate: form.startDate } : {}),
            ...(form.dueDate ? { dueDate: form.dueDate } : {}),
            ...(form.cycleId ? { cycleId: form.cycleId } : {}),
            ...(form.milestoneId ? { milestoneId: form.milestoneId } : {}),
            ...(form.goalId ? { goalId: form.goalId } : {}),
            ...(form.estimate !== null && estimateUnit ? { [estimateColumnOf(estimateUnit)]: form.estimate } : {}),
            ...(Object.keys(form.customFields).length ? { customFields: form.customFields } : {}),
            items: shapes.map((s, i) => ('shapeId' in s ? { shapeId: s.shapeId, title: cleaned[i] } : { line: s.line, title: cleaned[i] })),
        };
        setSubmitting(true);
        setError(null);
        try {
            const items = await writes.createFromShapes(body);
            onCreated(items);
            onClose();
        } catch (err) {
            setError(err instanceof ApiClientError && err.reason ? err.reason : tCreate('failed'));
        } finally {
            setSubmitting(false);
        }
    };

    const projectOptions = liveProjects.map((p) => ({ value: p.id, label: `${p.name} (${p.keyPrefix})` }));
    return (
        <Modal
            showModal
            setShowModal={(v) => {
                const next = typeof v === 'function' ? v(true) : v;
                if (!next && !submitting) onClose();
            }}
            title={tCreate('createTitle')}
            onClose={() => !submitting && onClose()}
        >
            <Modal.Header title={tCreate('createTitle')} description={description ?? tCreate('createDescription')} />
            <Modal.Form onSubmit={submit}>
                <Modal.Body>
                    <div className="space-y-default" data-testid="canvas-create-dialog">
                        <FormField label={tCreate('project')}>
                            <Combobox
                                id="canvas-create-project"
                                selected={projectOptions.find((o) => o.value === form.projectId) ?? null}
                                setSelected={(o) => o && changeProject(o.value)}
                                options={projectOptions}
                                caret
                            />
                        </FormField>
                        <div className="grid grid-cols-1 gap-default sm:grid-cols-2">
                            <FormField label={tCreate('type')}>
                                <TypePicker id="canvas-create-type" value={form.typeId} onChange={(v) => set('typeId', v)} />
                            </FormField>
                            <FormField label={tCreate('state')}>
                                <StatePicker id="canvas-create-state" teamId={teamId} value={form.stateId} onChange={(v) => set('stateId', v)} />
                            </FormField>
                            {required('priority') && (
                                <FormField label={tFields('fields.priority')} required>
                                    <PriorityPicker id="canvas-create-priority" value={form.priority} onChange={(v) => set('priority', v)} />
                                </FormField>
                            )}
                            {required('assignee') && (
                                <FormField label={tFields('fields.assignee')} required>
                                    <AssigneePicker id="canvas-create-assignee" value={form.assigneeId} onChange={(v) => set('assigneeId', v)} />
                                </FormField>
                            )}
                            {!stateClosed && required('waitingOn') && (
                                <FormField label={tFields('fields.waitingOn')} required>
                                    <WaitingOnPicker id="canvas-create-waiting-on" value={form.waitingOnUserId} onChange={(v) => set('waitingOnUserId', v)} />
                                </FormField>
                            )}
                            {required('labels') && (
                                <FormField label={tFields('fields.labels')} required>
                                    <LabelsPicker id="canvas-create-labels" teamId={teamId} value={form.labelIds} onChange={(v) => set('labelIds', v)} />
                                </FormField>
                            )}
                            {required('startDate') && (
                                <FormField label={tFields('fields.startDate')} required>
                                    <DatePicker id="canvas-create-start" value={parseYMD(form.startDate)} onChange={(d) => set('startDate', toYMD(d))} clearable />
                                </FormField>
                            )}
                            {required('dueDate') && (
                                <FormField label={tFields('fields.dueDate')} required>
                                    <DatePicker id="canvas-create-due" value={parseYMD(form.dueDate)} onChange={(d) => set('dueDate', toYMD(d))} clearable />
                                </FormField>
                            )}
                            {required('cycle') && (
                                <FormField label={tFields('fields.cycle')} required>
                                    <CyclePicker id="canvas-create-cycle" teamId={teamId} value={form.cycleId} onChange={(v) => set('cycleId', v)} />
                                </FormField>
                            )}
                            {required('milestone') && (
                                <FormField label={tFields('fields.milestone')} required>
                                    <MilestonePicker id="canvas-create-milestone" projectId={form.projectId} value={form.milestoneId} onChange={(v) => set('milestoneId', v)} />
                                </FormField>
                            )}
                            {required('goal') && (
                                <FormField label={tFields('fields.goal')} required>
                                    <GoalPicker id="canvas-create-goal" value={form.goalId} onChange={(v) => set('goalId', v)} />
                                </FormField>
                            )}
                            {estimateUnit && required('estimate') && (
                                <FormField label={tFields('fields.estimate')} required>
                                    <EstimateInput id="canvas-create-estimate" unit={estimateUnit} value={form.estimate} live onChange={(v) => set('estimate', v)} />
                                </FormField>
                            )}
                            {liveFields
                                .filter((f) => required(`cf:${f.id}`))
                                .map((field) => (
                                    <FormField key={field.id} label={field.name} required>
                                        <CustomFieldInput
                                            id={`canvas-create-cf-${field.id}`}
                                            field={field}
                                            value={form.customFields[field.id]}
                                            onChange={(value) => {
                                                const next = { ...form.customFields };
                                                if (value === null || value === false || value === '' || (Array.isArray(value) && value.length === 0)) delete next[field.id];
                                                else next[field.id] = value;
                                                set('customFields', next);
                                            }}
                                        />
                                    </FormField>
                                ))}
                        </div>
                        <fieldset className="space-y-tight">
                            <legend className="text-sm font-medium text-content-emphasis">{tCreate('rows')}</legend>
                            {titles.map((title, i) => (
                                <Input
                                    key={rowKey(shapes[i]) ?? i}
                                    aria-label={tCreate('rowTitle', { shape: i + 1 })}
                                    value={title}
                                    maxLength={CANVAS_ITEM_TITLE_MAX}
                                    onChange={(e) => setTitles((prev) => prev.map((t, j) => (j === i ? e.target.value : t)))}
                                    data-testid="canvas-create-row"
                                />
                            ))}
                        </fieldset>
                        {tooMany && <p role="alert" className="text-sm text-content-error">{tCreate('tooMany', { max: CANVAS_CREATE_ITEMS_MAX, count: shapes.length })}</p>}
                        {!tooMany && noRoom && <p role="alert" className="text-sm text-content-error">{tCreate('room', { limit: CANVAS_LIMITS.workItemShapes, room })}</p>}
                        {needsDescription && <p role="alert" className="text-sm text-content-error">{tCreate('descriptionRequired')}</p>}
                        {error && (
                            <p role="alert" className="text-sm text-content-error">
                                {error}
                            </p>
                        )}
                    </div>
                </Modal.Body>
                <Modal.Footer>
                    <Modal.Actions>
                        <Button type="button" variant="secondary" text={tCreate('cancel')} onClick={onClose} disabled={submitting} />
                        <Button
                            type="submit"
                            variant="primary"
                            loading={submitting}
                            disabled={tooMany || noRoom || needsDescription || liveProjects.length === 0 || !form.typeId}
                            text={tCreate('submit', { count: shapes.length })}
                            data-testid="canvas-create-submit"
                        />
                    </Modal.Actions>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}
