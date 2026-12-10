'use client';

/**
 * A page's body area (sub-phase 4.1b): the live document and its editor.
 *
 * The editor (Tiptap, ProseMirror, Yjs bindings) is loaded with
 * `next/dynamic` and `ssr: false`, so its code ships only on a page's own
 * view, and held behind an error boundary that says the editor could not
 * load (inflect-compliance's lazy-load posture, `PageEditor.tsx`). The
 * status line says what the connection is doing in the server's words: read
 * only, offline, no longer allowed, or past its size.
 *
 * Since 4.1c the loaded module is `PageEditorWithReferences`, which reads
 * what the editor's references need (the view configuration, the roster `@`
 * offers and the key resolver) for a reader of work items (`work`, asked on
 * the server): none of it ships in a page's first load (decision 481).
 *
 * Since 4.3c it hands its provider up (`onProvider`), so the page's view can
 * show "Here now" beside the title from the same awareness.
 *
 * Written fresh for Islestone.
 */
import type { HocuspocusProvider } from '@hocuspocus/provider';
import dynamic from 'next/dynamic';
import { useTranslations } from 'next-intl';
import { Component, useEffect, type ReactNode } from 'react';

import { Skeleton } from '@inflect/ui/components/ui/skeleton';

import type { CommentBridgeSlot } from '../comments/comment-bridge';
import type { PageEditorWork } from './PageEditorWithReferences';
import { usePageCollaboration } from './use-page-collaboration';

const PageEditor = dynamic(() => import('./PageEditorWithReferences'), {
    ssr: false,
    loading: () => <Skeleton className="h-64 w-full" />,
});

class EditorBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
    override state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    override render() {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

export function PageBody({
    pageId,
    work,
    comments = null,
    onProvider,
}: {
    pageId: string;
    work: PageEditorWork | null;
    comments?: CommentBridgeSlot | null;
    onProvider?: (provider: HocuspocusProvider | null) => void;
}) {
    const t = useTranslations('pages.editor');
    const { doc, provider, status, access } = usePageCollaboration(pageId);
    const live = status === 'forbidden' || status === 'tooLarge' ? null : provider;
    useEffect(() => {
        onProvider?.(live);
    }, [onProvider, live]);
    useEffect(() => () => onProvider?.(null), [onProvider]);
    const editable = access === 'write' && (status === 'connected' || status === 'offline');
    const note =
        status === 'forbidden'
            ? t('status.forbidden')
            : status === 'tooLarge'
              ? t('status.tooLarge')
              : status === 'offline'
                ? t('status.offline')
                : status === 'connecting'
                  ? t('status.connecting')
                  : access === 'read'
                    ? t('status.readOnly')
                    : null;
    return (
        <div className="space-y-tight" data-testid="page-body" data-status={status} data-access={access ?? ''}>
            {note && (
                <p role="status" className="text-xs text-content-muted" data-testid="page-body-status">
                    {note}
                </p>
            )}
            {status !== 'forbidden' && doc && provider ? (
                <EditorBoundary fallback={<p className="rounded-md border border-dashed border-border-subtle p-6 text-sm text-content-muted">{t('failedToLoad')}</p>}>
                    <PageEditor doc={doc} provider={provider} editable={editable} pageId={pageId} work={work} comments={comments} />
                </EditorBoundary>
            ) : status === 'forbidden' ? null : (
                <Skeleton className="h-64 w-full" />
            )}
        </div>
    );
}
