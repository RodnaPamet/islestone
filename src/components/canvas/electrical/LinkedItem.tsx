'use client';

/**
 * A symbol linked to a work item (sub-phase 4.6d; owner decision 409;
 * `docs/electrical.md`, "Work items"): the link is the item's id on the
 * symbol (`workItemId`), never a key or a title (ADR 0005 §6.3), recorded by
 * the store path as one of the canvas's item mentions, so the item lists the
 * canvas under "Mentioned in pages and canvases".
 *
 *   - `LinkedItemKey`: the item's key under the symbol on the canvas, as this
 *     reader may see it (the canvas's refs read); nothing for an item the
 *     reader cannot see, a loading one, or a reader of no work items.
 *   - `LinkedItemSection`: the inspector's "Work item": the item (a link to
 *     its page, or "No access"), and, where the server's canvas affordances
 *     say so and the canvas takes edits, "Link…", "Unlink" and "Create work
 *     item".
 *   - `LinkWorkItemDialog`: one item from the palette's work-item search.
 *
 * No tldraw here (the shapes are built in `electrical-tldraw.tsx`, which
 * renders `LinkedItemKey`). Written fresh for Islestone.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { useCanvasItemSearch } from '@/components/work-items/data/use-canvas-items';
import { useTenantHref } from '@/lib/tenant-context-provider';
import { workItemPath } from '@/lib/work-item-paths';

import { useCanvasItemRefs } from '../CanvasItems';

/** The linked item's key under a symbol, in the drawing's SVG. */
export function LinkedItemKey({ workItemId, x, y }: { workItemId: string; x: number; y: number }) {
    const ref = useCanvasItemRefs().get(workItemId);
    if (!ref || ref.access !== 'read') return null;
    return (
        <text x={x} y={y} fontSize={10} fill="currentColor" fontFamily="inherit" opacity={0.75} data-linked-item={ref.key}>
            {ref.key}
        </text>
    );
}

export interface LinkedItemSectionProps {
    workItemId: string | undefined;
    /** The canvas takes the person's edits now. */
    editable: boolean;
    /** May the person link an item they can see (the canvas's `placeItems`)? */
    mayLink: boolean;
    /** May the person create an item from the symbol (the canvas's `createWorkItems`)? */
    mayCreate: boolean;
    /** Is there room for one more item on the canvas? */
    room: number;
    onLink: () => void;
    onUnlink: () => void;
    onCreate: () => void;
}

export function LinkedItemSection({ workItemId, editable, mayLink, mayCreate, room, onLink, onUnlink, onCreate }: LinkedItemSectionProps) {
    const tLink = useTranslations('electrical.workItem');
    const tenantHref = useTenantHref();
    const refs = useCanvasItemRefs();
    const headingId = useId();
    const ref = workItemId ? refs.get(workItemId) : undefined;
    if (!workItemId && !mayLink && !mayCreate) return null;
    return (
        <section aria-labelledby={headingId} className="space-y-tight rounded-md border border-border-subtle p-2" data-testid="electrical-linked-item">
            <h4 id={headingId} className="text-xs font-semibold text-content-emphasis">
                {tLink('heading')}
            </h4>
            {workItemId ? (
                !ref ? (
                    <p className="text-xs text-content-muted">{tLink('loading')}</p>
                ) : ref.access === 'read' ? (
                    <Link href={tenantHref(workItemPath(workItemId))} className="block text-xs text-content-emphasis hover:underline" data-testid="electrical-linked-item-link">
                        <span className="font-mono text-content-muted">{ref.key}</span> {ref.title}
                    </Link>
                ) : (
                    <p className="text-xs text-content-muted">{tLink('noAccess')}</p>
                )
            ) : (
                <p className="text-xs text-content-muted">{tLink('none')}</p>
            )}
            {editable && (
                <div className="flex flex-wrap gap-tight">
                    {workItemId && mayLink && <Button variant="secondary" size="sm" text={tLink('unlink')} onClick={onUnlink} data-testid="electrical-unlink-item" />}
                    {!workItemId && mayLink && <Button variant="secondary" size="sm" text={tLink('link')} disabled={room < 1} onClick={onLink} data-testid="electrical-link-item" />}
                    {!workItemId && mayCreate && <Button variant="secondary" size="sm" text={tLink('create')} disabled={room < 1} onClick={onCreate} data-testid="electrical-create-item" />}
                </div>
            )}
            {editable && !workItemId && room < 1 && <p className="text-xs text-content-muted">{tLink('full')}</p>}
        </section>
    );
}

/** One work item to link the symbol to. */
export function LinkWorkItemDialog({ onLink, onClose }: { onLink: (workItemId: string) => void; onClose: () => void }) {
    const tDialog = useTranslations('electrical.workItem');
    const [q, setQ] = useState('');
    const [chosen, setChosen] = useState<string | null>(null);
    const { hits, loading } = useCanvasItemSearch(q);
    const submit = (e: FormEvent) => {
        e.preventDefault();
        if (!chosen) return;
        onLink(chosen);
        onClose();
    };
    return (
        <Modal
            showModal
            setShowModal={(v) => {
                const next = typeof v === 'function' ? v(true) : v;
                if (!next) onClose();
            }}
            title={tDialog('linkTitle')}
            onClose={onClose}
        >
            <Modal.Header title={tDialog('linkTitle')} description={tDialog('linkDescription')} />
            <Modal.Form onSubmit={submit}>
                <Modal.Body>
                    <div className="space-y-default">
                        <FormField label={tDialog('searchLabel')} description={q.trim().length < 2 ? tDialog('searchHint') : undefined}>
                            <Input id="electrical-link-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={tDialog('searchPlaceholder')} autoFocus autoComplete="off" />
                        </FormField>
                        {q.trim().length >= 2 && !loading && hits.length === 0 && <p className="text-sm text-content-muted">{tDialog('noHits')}</p>}
                        {hits.length > 0 && (
                            <ul className="space-y-1" role="radiogroup" aria-label={tDialog('searchLabel')}>
                                {hits.map((hit) => (
                                    <li key={hit.id}>
                                        <label className="flex cursor-pointer items-center gap-tight text-sm">
                                            <input type="radio" name="electrical-link-item" checked={chosen === hit.id} onChange={() => setChosen(hit.id)} />
                                            <span>
                                                <span className="font-mono text-content-muted">{hit.key}</span> {hit.title}
                                            </span>
                                        </label>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                </Modal.Body>
                <Modal.Footer>
                    <Modal.Actions>
                        <Button type="button" variant="secondary" text={tDialog('cancel')} onClick={onClose} />
                        <Button type="submit" variant="primary" text={tDialog('linkSubmit')} disabled={!chosen} data-testid="electrical-link-submit" />
                    </Modal.Actions>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}
