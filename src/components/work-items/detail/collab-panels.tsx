'use client';

/**
 * The detail's collaboration sections: comments, activity, relations,
 * links and watchers. Each reads its own SWR key under the item (shared by
 * the full page and the sheet) and writes through `useWorkItemCollab`, so
 * every write is optimistic and every removal goes through the undo toast.
 *
 * Comments follow the owner's rule (decision 53): only the author edits; the
 * author or a workspace admin deletes. The buttons ask the SAME functions the
 * server asks (`mayEditComment`, `commentDeleteBasis` in
 * `src/app-layer/policies/comment.policies.ts`), so the page offers exactly
 * what the server allows. The marked answer (2.4b-c, decision 113) locks its
 * comment until the answer is cleared, and "Mark as answer" is offered where
 * the field set shows the answer: `commentAffordances`, the same module.
 *
 * A comment is rich text since 4.1g (decision 340): written in the editor's
 * item-text mode (`ItemTextBox`, loaded when a person starts writing, never
 * with the detail's first paint) and shown by `ItemRichText`: a mention is a
 * chip only for a person the server recorded for that comment (`mentions`),
 * and a key links to its item (decision 131). The Activity renders comments
 * the same way, its mentions as names, never chips.
 *
 * Files are attached while a comment is written (4.4b): each upload names the
 * item, and the comment binds the finished ones it is posted with
 * (`uploadIds`). "Attach files" shows only where the server said the caller
 * may (`viewer.attachToComment` of the item's attachments read); a comment's
 * files are listed under it, removed by their author through the undo toast
 * where the server said so (`removable`).
 *
 * The comment and activity lists follow inflect-compliance's task detail
 * page (lines 1586–1678) and `PanelActivityFeed.tsx` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e; written fresh here.
 */
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { commentAffordances } from '@/app-layer/policies/comment.policies';
import { Input } from '@/components/ui/input';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { pagePath } from '@/lib/pages/paths';
import { useCurrentUserId, usePermissions, useTenantContext, useTenantHref } from '@/lib/tenant-context-provider';
import type { ActivityEntryRow, RelationRow } from '@/lib/work-items/types';

import { memberLabel, useMembers, useWorkConfig } from '../data/use-work-config';
import { LazyImportedChanges, LazyPageLinkPicker } from './lazy-page-panels';
import {
    itemPaths,
    useWorkItemCollab,
    useWorkItemComments,
    useWorkItemLinks,
    useWorkItemRelations,
    useWorkItemWatchers,
} from '../data/use-work-item-collab';
import { AssigneePicker } from '../pickers';
import { WorkItemPicker } from '../WorkItemPicker';
import { activityPhraseKey } from './activity-phrases';
import { useUsableRecipientLists } from '@/components/recipient-lists/use-recipient-lists';
import { itemTextHasContent, type ItemTextDocument } from '@/lib/pages/item-text';
import { ItemRichText, ItemTextBox, ItemTextPrompt } from '../mentions/ItemText';
import { useAttachmentRemoval, useWorkItemAttachments } from '../data/use-attachments';
import { useUploads } from '../data/use-uploads';
import { AttachmentList, UploadingRows } from '../attachments/AttachmentList';

function useMemberName() {
    const tName = useTranslations('workItems');
    const { byId } = useMembers();
    return (userId: string | null) => (userId ? memberLabel(byId.get(userId)) ?? tName('detail.formerMember') : tName('detail.system'));
}

// ─── Comments ─────────────────────────────────────────────────────────────

/** The item's marked answer as the comments panel needs it (2.4b-c). */
export interface CommentsAnswerProps {
    commentId: string | null;
    /** The item's field set shows the answer. */
    shown: boolean;
    onMark: (commentId: string) => void;
}

export function CommentsPanel({
    workItemId,
    answer,
    onWriting,
}: {
    workItemId: string;
    answer?: CommentsAnswerProps;
    /** Whether the person is writing a comment (a draft, or a comment being edited), for "Here now" (4.3c). */
    onWriting?: (writing: boolean) => void;
}) {
    const tComments = useTranslations('workItems');
    const { data, error } = useWorkItemComments(workItemId);
    const collab = useWorkItemCollab(workItemId);
    const perms = usePermissions();
    const { userId, permissions } = useTenantContext();
    const nameOf = useMemberName();
    // The editor mounts (and its code loads) when a person starts writing.
    const [composing, setComposing] = useState(false);
    const [draft, setDraft] = useState<ItemTextDocument | null>(null);
    // A new editor per sent comment: it starts empty.
    const [draftKey, setDraftKey] = useState(0);
    const [editing, setEditing] = useState<{ id: string; initial: ItemTextDocument | null; body: ItemTextDocument | null } | null>(null);

    const canComment = perms.work_items.comment === true;
    const attachments = useWorkItemAttachments(workItemId);
    const mayAttach = attachments.data?.viewer.attachToComment === true;
    const uploads = useUploads({ workItemId, parent: 'COMMENT' });
    const { remove: removeFile } = useAttachmentRemoval(workItemId);
    // A comment's file taken away at once, put back on undo.
    const [hiddenFiles, setHiddenFiles] = useState<ReadonlySet<string>>(new Set());
    const fileInput = useRef<HTMLInputElement>(null);
    const draftReady = draft !== null && itemTextHasContent(draft) && !uploads.busy;
    const writing = draftReady || editing !== null;
    useEffect(() => {
        onWriting?.(writing);
    }, [onWriting, writing]);
    useEffect(() => () => onWriting?.(false), [onWriting]);

    const submit = async () => {
        if (!draft || !itemTextHasContent(draft)) return;
        // The text stays in the box until the server accepts it.
        const ok = await collab.addComment(draft, userId, uploads.finishedUploadIds);
        if (ok) {
            setDraft(null);
            setDraftKey((k) => k + 1);
            uploads.clearDone();
        }
    };

    return (
        <section aria-labelledby={`comments-${workItemId}`} className="space-y-default">
            <h2 id={`comments-${workItemId}`} className="text-sm font-semibold text-content-emphasis">
                {tComments('detail.comments')}
            </h2>
            {canComment && (
                <div className="space-y-tight">
                    {composing ? (
                        <ItemTextBox key={draftKey} initial={null} onChange={setDraft} onSubmit={() => void submit()} label={tComments('detail.newComment')} placeholder={tComments('detail.commentPlaceholder')} autoFocus />
                    ) : (
                        <ItemTextPrompt label={tComments('detail.newComment')} text={tComments('detail.commentPlaceholder')} onOpen={() => setComposing(true)} />
                    )}
                    {composing && <UploadingRows files={uploads.files} onDismiss={uploads.dismiss} />}
                    {composing && (
                        <div className="flex gap-tight">
                            <Button variant="secondary" onClick={submit} disabled={!draftReady} text={tComments('detail.addComment')} />
                            {mayAttach && (
                                <>
                                    <input
                                        ref={fileInput}
                                        type="file"
                                        multiple
                                        className="sr-only"
                                        tabIndex={-1}
                                        aria-label={tComments('attachments.attachToComment')}
                                        onChange={(e) => {
                                            const chosen = Array.from(e.target.files ?? []);
                                            e.target.value = '';
                                            void uploads.add(chosen);
                                        }}
                                    />
                                    <Button variant="ghost" text={tComments('attachments.attachToComment')} onClick={() => fileInput.current?.click()} />
                                </>
                            )}
                        </div>
                    )}
                </div>
            )}
            {error && <p role="alert">{tComments('detail.loadFailed')}</p>}
            <ul className="space-y-default" aria-label={tComments('detail.comments')}>
                {(data?.items ?? []).map((c) => {
                    const allowed = commentAffordances({ userId, permissions }, c, { answerCommentId: answer?.commentId ?? null }, {
                        mayEditItem: perms.work_items.edit === true,
                        answerShown: answer?.shown ?? false,
                    });
                    const mayEdit = allowed.edit;
                    const deleteBasis = allowed.deleteBasis;
                    // A comment still being sent (its optimistic row) has no server id to mark yet.
                    const markAnswer = allowed.markAnswer && answer !== undefined && !c.id.startsWith('pending-');
                    const isEditing = editing?.id === c.id;
                    return (
                        <li key={c.id} className="rounded-md border border-border-subtle p-3">
                            <p className="text-xs text-content-muted">
                                {nameOf(c.authorUserId)} · {formatDateTime(c.createdAt)}
                                {c.editedAt ? ` · ${tComments('detail.edited')}` : ''}
                                {allowed.isAnswer ? ` · ${tComments('answer.badge')}` : ''}
                            </p>
                            {isEditing ? (
                                <div className="mt-2 space-y-tight">
                                    <ItemTextBox
                                        initial={editing.initial}
                                        onChange={(body) => setEditing((e) => (e && e.id === c.id ? { ...e, body } : e))}
                                        label={tComments('detail.editComment')}
                                        autoFocus
                                    />
                                    <div className="flex gap-tight">
                                        <Button
                                            variant="secondary"
                                            text={tComments('detail.saveComment')}
                                            disabled={!editing.body || !itemTextHasContent(editing.body)}
                                            onClick={async () => {
                                                if (!editing.body) return;
                                                const ok = await collab.editComment(c.id, editing.body);
                                                if (ok) setEditing(null);
                                            }}
                                        />
                                        <Button variant="ghost" text={tComments('detail.cancel')} onClick={() => setEditing(null)} />
                                    </div>
                                </div>
                            ) : (
                                <ItemRichText document={c.body} mentions={c.mentions} className="mt-1 text-sm text-content-default" />
                            )}
                            {(c.attachments ?? []).some((a) => !hiddenFiles.has(a.id)) && (
                                <div className="mt-2">
                                    <AttachmentList
                                        attachments={(c.attachments ?? []).filter((a) => !hiddenFiles.has(a.id))}
                                        nameOf={nameOf}
                                        label={tComments('attachments.commentFiles', { name: nameOf(c.authorUserId) })}
                                        onRemove={(a) =>
                                            removeFile(a, {
                                                hide: () => setHiddenFiles((h) => new Set(h).add(a.id)),
                                                restore: () =>
                                                    setHiddenFiles((h) => {
                                                        const next = new Set(h);
                                                        next.delete(a.id);
                                                        return next;
                                                    }),
                                            })
                                        }
                                    />
                                </div>
                            )}
                            {allowed.isAnswer && <p className="mt-1 text-xs text-content-muted">{tComments('answer.locked')}</p>}
                            {!isEditing && (mayEdit || deleteBasis || markAnswer) && (
                                <div className="mt-2 flex gap-tight">
                                    {markAnswer && (
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            text={tComments('answer.mark')}
                                            aria-label={tComments('answer.markCommentBy', { name: nameOf(c.authorUserId) })}
                                            onClick={() => answer?.onMark(c.id)}
                                        />
                                    )}
                                    {mayEdit && (
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            text={tComments('detail.edit')}
                                            aria-label={tComments('detail.editCommentBy', { name: nameOf(c.authorUserId) })}
                                            onClick={() => setEditing({ id: c.id, initial: c.body, body: c.body })}
                                        />
                                    )}
                                    {deleteBasis && (
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            text={tComments('detail.delete')}
                                            aria-label={tComments('detail.deleteCommentBy', { name: nameOf(c.authorUserId) })}
                                            onClick={() => collab.deleteComment(c.id)}
                                        />
                                    )}
                                </div>
                            )}
                        </li>
                    );
                })}
            </ul>
            {data && data.items.length === 0 && <p className="text-sm text-content-muted">{tComments('detail.noComments')}</p>}
        </section>
    );
}

// ─── Activity ─────────────────────────────────────────────────────────────

export function ActivityPanel({ workItemId }: { workItemId: string }) {
    const tActivity = useTranslations('workItems');
    const config = useWorkConfig();
    const nameOf = useMemberName();
    const tenantHref = useTenantHref();
    const { data, error } = useTenantSWR<{ items: ActivityEntryRow[] }>(itemPaths(workItemId).activity);
    const stateName = (id: unknown) => (typeof id === 'string' ? config.stateById.get(id)?.name : undefined);
    return (
        <section aria-labelledby={`activity-${workItemId}`} className="space-y-default">
            <h2 id={`activity-${workItemId}`} className="text-sm font-semibold text-content-emphasis">
                {tActivity('detail.activity')}
            </h2>
            {error && <p role="alert">{tActivity('detail.loadFailed')}</p>}
            <ol className="space-y-tight" aria-label={tActivity('detail.activity')}>
                {(data?.items ?? []).map((e) => {
                    const details = (e.detailsJson ?? {}) as { fromStateId?: unknown; toStateId?: unknown };
                    const from = stateName(details.fromStateId);
                    const to = stateName(details.toStateId);
                    const phrase =
                        e.kind === 'comment'
                            ? tActivity('activity.commented')
                            : e.action === 'WORK_ITEM_STATE_CHANGED' && from && to
                              ? tActivity('activity.stateChangedFromTo', { from, to })
                              : tActivity(activityPhraseKey(e.action));
                    return (
                        <li key={`${e.kind}-${e.id}`} className="text-sm text-content-default">
                            {e.automation ? (
                                // 5.1b: an automation's write names its rule, linked for a reader of rules.
                                e.automation.linkable ? (
                                    <NextLink href={tenantHref(`/automations?rule=${encodeURIComponent(e.automation.ruleId)}`)} className="font-medium hover:underline">
                                        {tActivity('activity.automation', { name: e.automation.name ?? tActivity('activity.automationRuleGone') })}
                                    </NextLink>
                                ) : (
                                    <span className="font-medium">{tActivity('activity.automation', { name: e.automation.name ?? tActivity('activity.automationRuleGone') })}</span>
                                )
                            ) : (
                                <span className="font-medium">{nameOf(e.actorUserId)}</span>
                            )}{' '}
                            {phrase}
                            <span className="text-content-muted"> · {formatDateTime(e.createdAt)}</span>
                            {/* The comment's text (4.1g): its mentions as names, never chips (the Activity reads no rows). */}
                            {e.kind === 'comment' && e.comment?.body && <ItemRichText document={e.comment.body} className="mt-1 text-sm text-content-muted" />}
                        </li>
                    );
                })}
            </ol>
            <LazyImportedChanges workItemId={workItemId} />
        </section>
    );
}

// ─── Relations ────────────────────────────────────────────────────────────

const RELATION_CHOICES = ['BLOCKS', 'BLOCKED_BY', 'RELATES', 'DUPLICATES'] as const;
type RelationChoice = (typeof RELATION_CHOICES)[number];

export function relationLabelKey(row: RelationRow, direction: 'outgoing' | 'incoming'): string {
    if (row.type === 'RELATES') return 'relation.relatesTo';
    if (row.type === 'BLOCKS') return direction === 'outgoing' ? 'relation.blocks' : 'relation.blockedBy';
    return direction === 'outgoing' ? 'relation.duplicates' : 'relation.duplicatedBy';
}

export function RelationsPanel({ workItemId, canEdit }: { workItemId: string; canEdit: boolean }) {
    const tRelations = useTranslations('workItems');
    const { data } = useWorkItemRelations(workItemId);
    const collab = useWorkItemCollab(workItemId);
    const [choice, setChoice] = useState<RelationChoice>('BLOCKS');
    const [other, setOther] = useState<{ id: string; label: string } | null>(null);
    const choiceOptions: ComboboxOption[] = RELATION_CHOICES.map((c) => ({ value: c, label: tRelations(`relation.choice.${c}`) }));

    const rows = [
        ...(data?.outgoing ?? []).map((r) => ({ row: r, direction: 'outgoing' as const })),
        ...(data?.incoming ?? []).map((r) => ({ row: r, direction: 'incoming' as const })),
    ];

    const add = async () => {
        if (!other) return;
        // "Blocked by X" is X blocks this: the relation is written from X.
        // "Blocked by X" is stored as "X blocks this item".
        const ok = choice === 'BLOCKED_BY' ? await collab.addBlockedBy(other.id) : await collab.addRelation(choice, other.id);
        if (ok) setOther(null);
    };

    return (
        <section aria-labelledby={`relations-${workItemId}`} className="space-y-default">
            <h2 id={`relations-${workItemId}`} className="text-sm font-semibold text-content-emphasis">
                {tRelations('detail.relations')}
            </h2>
            <ul className="space-y-tight" aria-label={tRelations('detail.relations')}>
                {rows.map(({ row, direction }) => (
                    <li key={row.id} className="flex items-center justify-between gap-2 text-sm">
                        <span>
                            <span className="text-content-muted">{tRelations(relationLabelKey(row, direction))}</span>{' '}
                            {row.item.hidden ? tRelations('detail.hiddenItem') : `${row.item.key} ${row.item.title}`}
                        </span>
                        {canEdit && (
                            <Button
                                variant="ghost"
                                size="sm"
                                text={tRelations('detail.remove')}
                                aria-label={tRelations('detail.removeRelation', { key: row.item.key ?? '' })}
                                onClick={() => collab.removeRelation(row.id)}
                            />
                        )}
                    </li>
                ))}
            </ul>
            {data && rows.length === 0 && <p className="text-sm text-content-muted">{tRelations('detail.noRelations')}</p>}
            {canEdit && (
                <div className="flex flex-wrap items-center gap-tight">
                    <Combobox
                        selected={choiceOptions.find((o) => o.value === choice) ?? null}
                        setSelected={(o) => o && setChoice(o.value as RelationChoice)}
                        options={choiceOptions}
                        hideSearch
                        caret
                        buttonProps={{ 'aria-label': tRelations('detail.relationType') }}
                    />
                    <WorkItemPicker excludeId={workItemId} value={other} onChange={setOther} label={tRelations('detail.relatedItem')} />
                    <Button variant="secondary" text={tRelations('detail.addRelation')} disabled={!other} onClick={add} />
                </div>
            )}
        </section>
    );
}

// ─── Links ────────────────────────────────────────────────────────────────

export function LinksPanel({ workItemId, canEdit }: { workItemId: string; canEdit: boolean }) {
    const tLinks = useTranslations('workItems');
    const tenantHref = useTenantHref();
    const perms = usePermissions();
    const readsPages = perms.pages?.view === true;
    const { data } = useWorkItemLinks(workItemId);
    const collab = useWorkItemCollab(workItemId);
    const [location, setLocation] = useState('');
    const [title, setTitle] = useState('');
    const add = async () => {
        const url = location.trim();
        if (!url) return;
        const ok = await collab.addLink(url, title.trim() || null);
        if (ok) {
            setLocation('');
            setTitle('');
        }
    };
    return (
        <section aria-labelledby={`links-${workItemId}`} className="space-y-default">
            <h2 id={`links-${workItemId}`} className="text-sm font-semibold text-content-emphasis">
                {tLinks('detail.links')}
            </h2>
            <ul className="space-y-tight" aria-label={tLinks('detail.links')}>
                {(data ?? []).map((l) => (
                    <li key={l.id} className="flex items-center justify-between gap-2 text-sm">
                        {l.type === 'PAGE' ? (
                            l.access === 'read' && l.title !== null ? (
                                <NextLink href={tenantHref(pagePath(l.location))} className="text-content-info underline">
                                    {l.title}
                                </NextLink>
                            ) : (
                                <span className="text-content-muted">{tLinks('detail.pageNoAccess')}</span>
                            )
                        ) : (
                            <a href={l.location} target="_blank" rel="noopener noreferrer nofollow" className="text-content-info underline">
                                {l.title || l.location}
                            </a>
                        )}
                        {canEdit && (
                            <Button
                                variant="ghost"
                                size="sm"
                                text={tLinks('detail.remove')}
                                aria-label={tLinks('detail.removeLink', { name: l.type === 'PAGE' ? (l.title ?? tLinks('detail.pageNoAccess')) : l.title || l.location })}
                                onClick={() => collab.removeLink(l.id)}
                            />
                        )}
                    </li>
                ))}
            </ul>
            {data && data.length === 0 && <p className="text-sm text-content-muted">{tLinks('detail.noLinks')}</p>}
            {canEdit && (
                <div className="flex flex-wrap items-center gap-tight">
                    <Input aria-label={tLinks('detail.linkUrl')} placeholder={tLinks('detail.linkUrlPlaceholder')} value={location} onChange={(e) => setLocation(e.target.value)} />
                    <Input aria-label={tLinks('detail.linkTitle')} value={title} onChange={(e) => setTitle(e.target.value)} />
                    <Button variant="secondary" text={tLinks('detail.addLink')} disabled={!location.trim()} onClick={add} />
                    {readsPages && <LazyPageLinkPicker workItemId={workItemId} />}
                </div>
            )}
        </section>
    );
}

// ─── Watchers ─────────────────────────────────────────────────────────────

/**
 * "Add recipient list" (2.7e, decision 139): the live lists usable on the
 * item (the workspace's and its project's). Choosing one copies its people
 * onto the watchers; the server skips anyone who cannot see the item.
 */
function RecipientListWatcherPicker({ workItemId, projectId }: { workItemId: string; projectId: string }) {
    const tLists = useTranslations('workItems');
    const collab = useWorkItemCollab(workItemId);
    const { data, isLoading } = useUsableRecipientLists(projectId);
    const options = useMemo<ComboboxOption[]>(
        () => (data ?? []).map((l) => ({ value: l.id, label: l.projectId ? l.name : tLists('detail.workspaceList', { name: l.name }) })),
        [data, tLists],
    );
    if (!isLoading && options.length === 0) return null;
    return (
        <Combobox
            id={`watchers-list-${workItemId}`}
            selected={null}
            setSelected={(o) => o && void collab.addRecipientList(o.value, (data ?? []).find((l) => l.id === o.value)?.name ?? '')}
            options={isLoading ? undefined : options}
            caret
            placeholder={tLists('detail.addRecipientList')}
            searchPlaceholder={tLists('detail.searchRecipientLists')}
            buttonProps={{ 'aria-label': tLists('detail.addRecipientList') }}
        />
    );
}

export function WatchersPanel({ workItemId, projectId }: { workItemId: string; projectId: string }) {
    const tWatchers = useTranslations('workItems');
    const me = useCurrentUserId();
    const perms = usePermissions();
    const nameOf = useMemberName();
    const { data } = useWorkItemWatchers(workItemId);
    const collab = useWorkItemCollab(workItemId);
    const watching = (data ?? []).some((w) => w.userId === me);
    // Adding or removing someone else is the assign key's (2.2's split route).
    const canManageOthers = perms.work_items.assign === true;
    return (
        <section aria-labelledby={`watchers-${workItemId}`} className="space-y-tight">
            <h2 id={`watchers-${workItemId}`} className="text-sm font-semibold text-content-emphasis">
                {tWatchers('detail.watchers')}
            </h2>
            <ul className="space-y-tight" aria-label={tWatchers('detail.watchers')}>
                {(data ?? []).map((w) => (
                    <li key={w.userId} className="flex items-center justify-between gap-2 text-sm">
                        <span>{nameOf(w.userId)}</span>
                        {(w.userId === me || canManageOthers) && (
                            <Button
                                variant="ghost"
                                size="sm"
                                text={tWatchers('detail.remove')}
                                aria-label={tWatchers('detail.removeWatcher', { name: nameOf(w.userId) })}
                                onClick={() => collab.removeWatcher(w.userId, w.userId === me)}
                            />
                        )}
                    </li>
                ))}
            </ul>
            <div className="flex flex-wrap items-center gap-tight">
                {!watching && <Button variant="secondary" size="sm" text={tWatchers('detail.watch')} onClick={() => collab.watch(me, true)} />}
                {canManageOthers && (
                    <AssigneePicker
                        label={tWatchers('detail.addWatcher')}
                        value={null}
                        onChange={(userId) => userId && collab.watch(userId, userId === me)}
                    />
                )}
                {/* Adding a list is an item edit, the key the route takes (2.7e). */}
                {perms.work_items.edit === true && <RecipientListWatcherPicker workItemId={workItemId} projectId={projectId} />}
            </div>
        </section>
    );
}
