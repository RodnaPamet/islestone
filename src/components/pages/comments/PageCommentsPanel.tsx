'use client';

/**
 * A page's comments panel (sub-phase 4.1d; docs/pages.md, "Comments"; owner
 * decisions 355 and 356; ADR 0006's Comment anchor, Reply and Resolved).
 *
 * Conversations, oldest first: a root comment, on the whole page or on a
 * range of its text (a comment anchor), and its replies, one level. A
 * conversation on text quotes the live text at its anchor, read through the
 * page's comment bridge from the editor; when that text has been removed it
 * says so and stays, to be resolved or deleted like any other. "Show in page"
 * scrolls the page to the text, and a click on a highlighted range shows its
 * conversation. Resolved conversations fold away under "Resolved", each with
 * "Reopen". Every button follows what the server answered (`mayComment`, each
 * comment's `affordances`): never a role or a key asked here. A delete goes
 * through the undo toast (`use-page-comments.ts`). `?comment=<id>` (the
 * `PAGE_COMMENTED` bell's link) opens that conversation.
 *
 * The text is rendered by `RichText` and written in the editor's item-text
 * mode (`ItemTextEditor`), loaded when a person starts writing. People's names
 * come from the roster a reader of work items reads (4.1c's rule 8); anyone
 * else reads "A member".
 *
 * This module is loaded on demand by the page's view (decision 481).
 * Written fresh for Islestone.
 */
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Skeleton } from '@inflect/ui/components/ui/skeleton';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { useToast } from '@/components/ui/hooks';
import { AttachmentList, UploadingRows } from '@/components/work-items/attachments/AttachmentList';
import { PageFilePathsProvider } from '@/components/work-items/data/page-file-paths';
import { useUploads } from '@/components/work-items/data/use-uploads';
import { memberLabel, useMembers } from '@/components/work-items/data/use-work-config';
import { conversationsOf, type CommentAnchor, type PageCommentConversation, type PageCommentData } from '@/lib/pages/comments';
import type { AttachmentData } from '@/lib/files/attachments';
import { itemTextHasContent, type ItemTextDocument } from '@/lib/pages/item-text';

import { RichText } from '../RichText';
import { usePageAttachmentRemoval, usePageAttachments } from '../use-page-attachments';
import { pageRefusal } from '../use-pages';
import { bridgeOf, type CommentBridge, type CommentBridgeSlot } from './comment-bridge';
import { usePageCommentWrites, usePageComments } from './use-page-comments';
import './comments.css';

const ItemTextEditor = dynamic(() => import('../editor/ItemTextEditor'), {
    ssr: false,
    loading: () => <Skeleton className="h-24 w-full" />,
});

interface People {
    names: ReadonlyMap<string, string>;
    options: Array<{ id: string; label: string }>;
}

/** The bridge's editor and its document's version, re-read when either changes. */
function useBridgeVersion(bridge: CommentBridge | null): number {
    return useSyncExternalStore(
        (listener) => (bridge ? bridge.subscribe(listener) : () => undefined),
        () => bridge?.snapshot() ?? 0,
        () => 0,
    );
}

/** The editor box with its Comment and Cancel buttons. */
function Composer({
    people,
    label,
    submitText,
    initial,
    onSubmit,
    onCancel,
    attachTo,
}: {
    people: People;
    label: string;
    submitText: string;
    initial: ItemTextDocument | null;
    onSubmit: (doc: ItemTextDocument, uploadIds: string[]) => Promise<boolean>;
    onCancel: () => void;
    /** The page a new comment's files are drafted on (4.4c), where the server offers it; an edit takes none. */
    attachTo?: string | null;
}) {
    const tComposer = useTranslations('pages.comments');
    const toast = useToast();
    const [doc, setDoc] = useState<ItemTextDocument | null>(initial);
    const [busy, setBusy] = useState(false);
    const [uploadIds, setUploadIds] = useState<string[]>([]);
    const [uploading, setUploading] = useState(false);
    const submit = useCallback(async () => {
        if (busy) return;
        if (!doc || !itemTextHasContent(doc)) {
            toast.error(tComposer('empty'));
            return;
        }
        if (uploading) {
            toast.error(tComposer('filesUploading'));
            return;
        }
        setBusy(true);
        try {
            await onSubmit(doc, uploadIds);
        } finally {
            setBusy(false);
        }
    }, [busy, doc, onSubmit, tComposer, toast, uploadIds, uploading]);
    return (
        <div className="space-y-tight" data-testid="page-comment-composer">
            <ItemTextEditor initial={initial} onChange={setDoc} onSubmit={() => void submit()} people={people.options} label={label} placeholder={tComposer('placeholder')} autoFocus disabled={busy} />
            {attachTo && (
                <CommentDraftFiles
                    pageId={attachTo}
                    onChange={(ids, inFlight) => {
                        setUploadIds(ids);
                        setUploading(inFlight);
                    }}
                />
            )}
            <div className="flex gap-tight">
                <Button variant="primary" size="sm" text={submitText} loading={busy} onClick={() => void submit()} />
                <Button variant="ghost" size="sm" text={tComposer('cancel')} onClick={onCancel} disabled={busy} />
            </div>
        </div>
    );
}

/** The files being attached to a comment that is not posted yet: drafts, bound when it is (`uploadIds`). */
function CommentDraftFiles({ pageId, onChange }: { pageId: string; onChange: (uploadIds: string[], inFlight: boolean) => void }) {
    const tFiles = useTranslations('workItems.attachments');
    const input = useRef<HTMLInputElement>(null);
    const uploads = useUploads({ pageId, target: 'COMMENT' });
    const key = uploads.finishedUploadIds.join(',');
    const report = useRef(onChange);
    useEffect(() => {
        report.current = onChange;
    });
    useEffect(() => {
        report.current(key ? key.split(',') : [], uploads.busy);
    }, [key, uploads.busy]);
    return (
        <div className="space-y-tight">
            <input
                ref={input}
                type="file"
                multiple
                className="sr-only"
                tabIndex={-1}
                aria-label={tFiles('attachToComment')}
                onChange={(e) => {
                    const chosen = Array.from(e.target.files ?? []);
                    e.target.value = '';
                    void uploads.add(chosen);
                }}
            />
            <UploadingRows files={uploads.files} onDismiss={uploads.dismiss} />
            <Button variant="ghost" size="sm" text={tFiles('attachToComment')} onClick={() => input.current?.click()} />
        </div>
    );
}

function CommentItem({
    comment,
    people,
    editing,
    onEdit,
    onCancelEdit,
    onSave,
    onDelete,
    onRemoveFile,
}: {
    comment: PageCommentData;
    people: People;
    editing: boolean;
    onEdit: () => void;
    onCancelEdit: () => void;
    onSave: (doc: ItemTextDocument) => Promise<boolean>;
    onDelete: () => void;
    onRemoveFile: (attachment: AttachmentData, opts: { hide: () => void; restore: () => void }) => void;
}) {
    const tItem = useTranslations('pages.comments');
    const tItemFiles = useTranslations('workItems.attachments');
    const name = people.names.get(comment.authorUserId) ?? tItem('aMember');
    const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
    const files = comment.attachments.filter((a) => !hidden.has(a.id));
    return (
        <li className="space-y-tight" data-testid="page-comment" data-comment-id={comment.id}>
            <p className="text-xs text-content-muted">
                <span className="font-medium text-content-emphasis">{name}</span> · {formatDateTime(comment.createdAt)}
                {comment.editedAt ? ` · ${tItem('edited')}` : ''}
            </p>
            {editing ? (
                <Composer people={people} label={tItem('editLabel')} submitText={tItem('save')} initial={comment.body} onSubmit={onSave} onCancel={onCancelEdit} />
            ) : (
                <RichText document={comment.body} mentions={comment.mentions} people={people.names} className="text-sm text-content-default" />
            )}
            {files.length > 0 && (
                <AttachmentList
                    attachments={files}
                    nameOf={(userId) => (userId ? (people.names.get(userId) ?? tItem('aMember')) : tItem('aMember'))}
                    label={tItemFiles('commentFiles', { name })}
                    onRemove={(a) =>
                        onRemoveFile(a, {
                            hide: () => setHidden((h) => new Set(h).add(a.id)),
                            restore: () =>
                                setHidden((h) => {
                                    const next = new Set(h);
                                    next.delete(a.id);
                                    return next;
                                }),
                        })
                    }
                />
            )}
            {!editing && (comment.affordances.edit || comment.affordances.deleteBasis) && (
                <div className="flex gap-tight">
                    {comment.affordances.edit && <Button variant="ghost" size="sm" text={tItem('edit')} aria-label={tItem('editBy', { name })} onClick={onEdit} />}
                    {comment.affordances.deleteBasis && <Button variant="ghost" size="sm" text={tItem('delete')} aria-label={tItem('deleteBy', { name })} onClick={onDelete} />}
                </div>
            )}
        </li>
    );
}

function AnchorLine({ anchor, bridge, version, onReveal }: { anchor: CommentAnchor | null; bridge: CommentBridge | null; version: number; onReveal: () => void }) {
    const tAnchor = useTranslations('pages.comments');
    // `version` moves when the editor or its document changes; the text is read again then.
    const editor = bridge?.editor() ?? null;
    const text = useMemo(() => (anchor && editor ? editor.textAt(anchor) : null), [anchor, editor, version]); // eslint-disable-line react-hooks/exhaustive-deps
    if (!anchor) return <p className="text-xs text-content-muted">{tAnchor('wholePage')}</p>;
    if (!editor) return <p className="text-xs text-content-muted">{tAnchor('onText')}</p>;
    if (text === null)
        return (
            <p className="text-xs italic text-content-muted" data-testid="page-comment-anchor-removed">
                {tAnchor('anchorRemoved')}
            </p>
        );
    return (
        <div className="flex items-start gap-tight">
            <blockquote className="page-comment-quote min-w-0 flex-1 text-xs text-content-default" data-testid="page-comment-quote">
                {text}
            </blockquote>
            <Button variant="ghost" size="sm" text={tAnchor('showInPage')} onClick={onReveal} />
        </div>
    );
}

export interface PageCommentsPanelProps {
    pageId: string;
    /** The page's bridge slot (a text page), or none (a canvas: whole-page comments only). */
    bridge: CommentBridgeSlot | null;
    /** Whether the reader reads the roster (a reader of work items): names and `@` come from it. */
    readsPeople: boolean;
}

type Writing = { kind: 'new'; anchor: CommentAnchor | null; quote: string | null } | { kind: 'reply'; rootId: string } | { kind: 'edit'; commentId: string } | null;

export default function PageCommentsPanel({ pageId, bridge: slot, readsPeople }: PageCommentsPanelProps) {
    const bridge = useMemo(() => bridgeOf(slot), [slot]);
    const t = useTranslations('pages.comments');
    const toast = useToast();
    const { data, error } = usePageComments(pageId);
    const writes = usePageCommentWrites(pageId);
    // What the caller may attach while writing (asked on the server), and a comment file's removal.
    const files = usePageAttachments(pageId);
    const attachTo = files.data?.viewer.attachToComment ? pageId : null;
    const { remove: removeFile } = usePageAttachmentRemoval(pageId);
    const { members } = useMembers(readsPeople);
    const people = useMemo<People>(() => {
        const names = new Map<string, string>();
        const options: Array<{ id: string; label: string }> = [];
        for (const m of members) {
            const label = memberLabel(m);
            if (!label) continue;
            names.set(m.id, label);
            options.push({ id: m.id, label });
        }
        return { names, options };
    }, [members]);
    const version = useBridgeVersion(bridge);
    const [writing, setWriting] = useState<Writing>(null);
    const [active, setActive] = useState<string | null>(null);
    const [showResolved, setShowResolved] = useState(false);
    const listRef = useRef<HTMLDivElement>(null);
    const searchParams = useSearchParams();
    const linked = searchParams?.get('comment') ?? null;

    const conversations = useMemo(() => conversationsOf(data?.comments ?? []), [data]);
    const open = useMemo(() => conversations.filter((c) => c.root.resolvedAt === null), [conversations]);
    const resolved = useMemo(() => conversations.filter((c) => c.root.resolvedAt !== null), [conversations]);

    // The open conversations' anchors are highlighted in the page; the active one stands out.
    useEffect(() => {
        if (!bridge) return undefined;
        const highlights = open.flatMap((c) => (c.root.anchor ? [{ id: c.root.id, anchor: c.root.anchor }] : []));
        bridge.setHighlights(highlights, active);
        return () => bridge.setHighlights([], null);
    }, [active, bridge, open]);

    const show = useCallback(
        (rootId: string) => {
            setActive(rootId);
            if (resolved.some((c) => c.root.id === rootId)) setShowResolved(true);
            requestAnimationFrame(() => {
                const el = listRef.current?.querySelector<HTMLElement>(`[data-conversation-id="${CSS.escape(rootId)}"]`);
                el?.scrollIntoView?.({ block: 'nearest' });
                el?.focus();
            });
        },
        [resolved],
    );

    useEffect(() => {
        if (!bridge) return undefined;
        bridge.setShowConversation(show);
        return () => bridge.setShowConversation(null);
    }, [bridge, show]);

    // `?comment=<id>`: open the conversation the link names (a reply names its root's conversation).
    const linkedRoot = useMemo(() => {
        if (!linked || !data) return null;
        const c = data.comments.find((x) => x.id === linked);
        return c ? (c.parentCommentId ?? c.id) : null;
    }, [data, linked]);
    const shownLinked = useRef<string | null>(null);
    useEffect(() => {
        if (!linkedRoot || shownLinked.current === linkedRoot) return;
        shownLinked.current = linkedRoot;
        show(linkedRoot);
    }, [linkedRoot, show]);

    const failed = useCallback((err: unknown) => toast.error(pageRefusal(err, t('failed'))), [t, toast]);

    const startOnSelection = () => {
        const editor = bridge?.editor();
        const asked = editor?.selectionAnchor() ?? { refused: 'notReady' as const };
        if ('refused' in asked) {
            toast.error(asked.refused === 'empty' ? t('selectFirst') : t('editorNotReady'));
            return;
        }
        setWriting({ kind: 'new', anchor: asked.anchor, quote: asked.text });
    };

    const submitNew = async (doc: ItemTextDocument, anchor: CommentAnchor | null, uploadIds: string[]): Promise<boolean> => {
        try {
            const created = await writes.add({ body: doc, ...(anchor ? { anchor } : {}), ...(uploadIds.length > 0 ? { uploadIds } : {}) });
            setWriting(null);
            setActive(created.id);
            return true;
        } catch (err) {
            failed(err);
            return false;
        }
    };

    const conversationView = (c: PageCommentConversation) => {
        const rootId = c.root.id;
        const isResolved = c.root.resolvedAt !== null;
        const headingId = `page-conversation-${rootId}`;
        const firstAuthor = people.names.get(c.root.authorUserId) ?? t('aMember');
        const comments = [c.root, ...c.replies];
        return (
            <article
                key={rootId}
                aria-labelledby={headingId}
                tabIndex={-1}
                data-conversation-id={rootId}
                data-testid="page-conversation"
                data-active={active === rootId ? 'true' : 'false'}
                data-resolved={isResolved ? 'true' : 'false'}
                className={`space-y-tight rounded-md border p-3 outline-none ${active === rootId ? 'border-border-emphasis' : 'border-border-subtle'}`}
                onFocus={() => setActive(rootId)}
            >
                <h3 id={headingId} className="sr-only">
                    {t('conversationBy', { name: firstAuthor })}
                </h3>
                <AnchorLine
                    anchor={c.root.anchor}
                    bridge={bridge}
                    version={version}
                    onReveal={() => {
                        setActive(rootId);
                        if (c.root.anchor) bridge?.editor()?.reveal(c.root.anchor);
                    }}
                />
                <ul className="space-y-default">
                    {comments.map((comment) => (
                        <CommentItem
                            key={comment.id}
                            comment={comment}
                            people={people}
                            editing={writing?.kind === 'edit' && writing.commentId === comment.id}
                            onEdit={() => setWriting({ kind: 'edit', commentId: comment.id })}
                            onCancelEdit={() => setWriting(null)}
                            onSave={async (doc) => {
                                try {
                                    await writes.edit(comment.id, doc);
                                    setWriting(null);
                                    return true;
                                } catch (err) {
                                    failed(err);
                                    return false;
                                }
                            }}
                            onDelete={() => writes.remove(comment)}
                            onRemoveFile={(a, opts) => removeFile(a, { ...opts, onRemoved: () => void writes.reread() })}
                        />
                    ))}
                </ul>
                {writing?.kind === 'reply' && writing.rootId === rootId ? (
                    <Composer
                        people={people}
                        label={t('replyLabel')}
                        submitText={t('reply')}
                        initial={null}
                        attachTo={attachTo}
                        onCancel={() => setWriting(null)}
                        onSubmit={async (doc, uploadIds) => {
                            try {
                                await writes.add({ body: doc, parentCommentId: rootId, ...(uploadIds.length > 0 ? { uploadIds } : {}) });
                                setWriting(null);
                                return true;
                            } catch (err) {
                                failed(err);
                                return false;
                            }
                        }}
                    />
                ) : (
                    data?.mayComment && (
                        <div className="flex flex-wrap gap-tight">
                            {!isResolved && <Button variant="secondary" size="sm" text={t('reply')} aria-label={t('replyTo', { name: firstAuthor })} onClick={() => setWriting({ kind: 'reply', rootId })} />}
                            <Button
                                variant="secondary"
                                size="sm"
                                text={isResolved ? t('reopen') : t('resolve')}
                                aria-label={isResolved ? t('reopenBy', { name: firstAuthor }) : t('resolveBy', { name: firstAuthor })}
                                onClick={async () => {
                                    try {
                                        await writes.resolve(rootId, !isResolved);
                                        toast.success(isResolved ? t('reopened') : t('resolved'));
                                    } catch (err) {
                                        failed(err);
                                    }
                                }}
                            />
                        </div>
                    )
                )}
            </article>
        );
    };

    return (
        <PageFilePathsProvider pageId={pageId}>
        <div className="space-y-default" ref={listRef} data-testid="page-comments">
            {error && <p role="alert">{t('loadFailed')}</p>}
            {!data && !error && <Skeleton className="h-16 w-full" />}
            {data?.mayComment &&
                (writing?.kind === 'new' ? (
                    <div className="space-y-tight">
                        <p className="text-xs text-content-muted">{writing.anchor ? t('commentingOn') : t('wholePage')}</p>
                        {writing.quote && <blockquote className="page-comment-quote text-xs text-content-default">{writing.quote}</blockquote>}
                        <Composer people={people} label={t('newLabel')} submitText={t('comment')} initial={null} attachTo={attachTo} onCancel={() => setWriting(null)} onSubmit={(doc, uploadIds) => submitNew(doc, writing.anchor, uploadIds)} />
                    </div>
                ) : (
                    <div className="flex flex-wrap gap-tight">
                        {data.anchors && bridge && (
                            <Button
                                variant="secondary"
                                size="sm"
                                text={t('onSelection')}
                                data-testid="page-comment-on-selection"
                                // Keep the page's selection: decide on press, before focus moves.
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={startOnSelection}
                            />
                        )}
                        <Button variant="secondary" size="sm" text={t('onWholePage')} data-testid="page-comment-on-page" onClick={() => setWriting({ kind: 'new', anchor: null, quote: null })} />
                    </div>
                ))}
            {data && conversations.length === 0 && <p className="text-sm text-content-muted">{t('none')}</p>}
            {open.length > 0 && <div className="space-y-default">{open.map(conversationView)}</div>}
            {resolved.length > 0 && (
                <div className="space-y-default">
                    <Button
                        variant="ghost"
                        size="sm"
                        text={showResolved ? t('hideResolved', { count: resolved.length }) : t('showResolved', { count: resolved.length })}
                        aria-expanded={showResolved}
                        onClick={() => setShowResolved((v) => !v)}
                    />
                    {showResolved && <div className="space-y-default">{resolved.map(conversationView)}</div>}
                </div>
            )}
            {data?.truncated && <p className="text-xs text-content-muted">{t('truncated')}</p>}
        </div>
        </PageFilePathsProvider>
    );
}
