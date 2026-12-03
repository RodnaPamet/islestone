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
 * Since 4.1c it hands the editor what its references read (`references`):
 * the roster `@` offers and the key resolver, for a reader of work items
 * (`work`, asked on the server); for anyone else the references read nothing
 * of work items and "Create work item" is not offered.
 *
 * Written fresh for Islestone.
 */
import dynamic from 'next/dynamic';
import { useTranslations } from 'next-intl';
import { Component, useMemo, type ReactNode } from 'react';

import { Skeleton } from '@inflect/ui/components/ui/skeleton';
import { memberLabel, useMembers } from '@/components/work-items/data/use-work-config';
import { useResolveWorkItemKey } from '@/components/work-items/data/use-work-item-refs';

import type { PageEditorReferences } from './PageEditor';
import { usePageCollaboration } from './use-page-collaboration';

const PageEditor = dynamic(() => import('./PageEditor'), {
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

const noKey = async () => null;

/** What the editor's references read: the roster and the key resolver for a reader of work items. */
function useReferences(pageId: string, work: { createItems: boolean } | null): PageEditorReferences {
    const { members } = useMembers(work !== null);
    const resolve = useResolveWorkItemKey();
    return useMemo(() => {
        if (!work) return { pageId, readsItems: false, createItems: false, people: [], resolveKey: noKey };
        const people = members.flatMap((m) => {
            const label = memberLabel(m);
            return label ? [{ id: m.id, label }] : [];
        });
        return { pageId, readsItems: true, createItems: work.createItems, people, resolveKey: resolve };
    }, [members, pageId, resolve, work]);
}

export function PageBody({ pageId, work }: { pageId: string; work: { createItems: boolean } | null }) {
    const t = useTranslations('pages.editor');
    const references = useReferences(pageId, work);
    const { doc, provider, status, access } = usePageCollaboration(pageId);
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
                    <PageEditor doc={doc} provider={provider} editable={editable} references={references} />
                </EditorBoundary>
            ) : status === 'forbidden' ? null : (
                <Skeleton className="h-64 w-full" />
            )}
        </div>
    );
}
