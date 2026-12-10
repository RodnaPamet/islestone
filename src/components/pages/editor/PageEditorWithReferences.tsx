'use client';

/**
 * The page editor with what its references read (sub-phase 4.1c; decision
 * 481): the workspace's view configuration (for "Create work item"'s
 * dialog), the roster `@` offers and the key resolver, for a reader of work
 * items; for anyone else the references read nothing of work items and
 * "Create work item" is not offered.
 *
 * It is the module `PageBody` loads with `next/dynamic`, so the work-item
 * reads, the view configuration and the editor's references ship with the
 * editor, never in a page's first load (decision 481).
 *
 * Written fresh for Islestone.
 */
import { useMemo } from 'react';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type * as Y from 'yjs';

import { WorkConfigProvider, memberLabel, useMembers } from '@/components/work-items/data/use-work-config';
import { useResolveWorkItemKey } from '@/components/work-items/data/use-work-item-refs';
import type { WorkItemViewConfig } from '@/lib/work-items/types';

import type { CommentBridgeSlot } from '../comments/comment-bridge';
import PageEditor, { type PageEditorReferences } from './PageEditor';

/** What the page offers with work items: the view configuration and whether the reader may create them. */
export interface PageEditorWork {
    createItems: boolean;
    config: WorkItemViewConfig;
}

interface Props {
    doc: Y.Doc;
    provider: HocuspocusProvider;
    editable: boolean;
    pageId: string;
    work: PageEditorWork | null;
    /** The page's comment bridge (4.1d). */
    comments?: CommentBridgeSlot | null;
}

const noKey = async () => null;

/** What the editor's references read: the roster and the key resolver for a reader of work items. */
function useReferences(pageId: string, work: PageEditorWork | null): PageEditorReferences {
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

function EditorWithReferences({ doc, provider, editable, pageId, work, comments }: Props) {
    const references = useReferences(pageId, work);
    return <PageEditor doc={doc} provider={provider} editable={editable} references={references} comments={comments} />;
}

export default function PageEditorWithReferences(props: Props) {
    if (!props.work) return <EditorWithReferences {...props} />;
    return (
        <WorkConfigProvider config={props.work.config}>
            <EditorWithReferences {...props} />
        </WorkConfigProvider>
    );
}
