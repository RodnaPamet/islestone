'use client';

/**
 * The reference nodes' views (sub-phase 4.1c; docs/pages.md, "Mentions,
 * embeds and links"; owner decisions 353 and 354; ADR 0005 §6.3). A node
 * stores an id and nothing else; its view shows what the reader may see NOW:
 *
 *   - a person mention: a chip with `@` and the person's current name from
 *     the roster, only for a person the page has recorded as mentioned
 *     (`GET /pages/:id/mentions`, decision 354: the rows are the authority,
 *     as 2.7d's are); anyone else reads as plain text, no chip, and an id the
 *     roster does not hold (a former member, another workspace's) as
 *     "@Unknown person";
 *   - a work-item chip and embed: the item's current key, title and state
 *     (the embed adds the assignee, the due date and the review mark), from
 *     the refs read (`useWorkItemRefs`, registered with the work-item cache);
 *     an item the reader may not see reads "No access";
 *   - a page link: the page's current title (`usePageRefs`), or "No access".
 *
 * `ReferenceProvider` reads every id the document names (on each change) and
 * hands the answers to the views through context (Tiptap renders node views
 * in portals inside the editor's React tree). Written fresh for Islestone.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { NodeViewWrapper, type Editor, type NodeViewProps } from '@tiptap/react';

import { memberLabel, useMembers } from '@/components/work-items/data/use-work-config';
import { useWorkItemRefs } from '@/components/work-items/data/use-work-item-refs';
import { pagePath } from '@/lib/pages/paths';
import type { PageRefData } from '@/lib/pages/types';
import { useTenantHref } from '@/lib/tenant-context-provider';
import type { WorkItemRef } from '@/lib/work-items/refs';
import { workItemPath } from '@/lib/work-item-paths';

import { usePageMentions, usePageRefs } from './use-page-references';

interface ReferenceData {
    /** False for a reader of no work items: every work-item reference reads "No access". */
    readsItems: boolean;
    people: Map<string, string>;
    /** The people the page has recorded as mentioned: only they are chips. */
    recorded: Set<string>;
    items: Map<string, WorkItemRef>;
    pages: Map<string, PageRefData>;
}

const ReferenceContext = createContext<ReferenceData>({ readsItems: true, people: new Map(), recorded: new Set(), items: new Map(), pages: new Map() });

/** The ids a document names, by kind. */
export function referenceIdsOf(editor: Editor | null): { items: string[]; pages: string[]; people: string[] } {
    const items = new Set<string>();
    const pages = new Set<string>();
    const people = new Set<string>();
    editor?.state.doc.descendants((node) => {
        const id = node.attrs.id as unknown;
        if (typeof id !== 'string') return true;
        if (node.type.name === 'workItemMention' || node.type.name === 'workItemEmbed') items.add(id);
        else if (node.type.name === 'pageLink') pages.add(id);
        else if (node.type.name === 'personMention') people.add(id);
        return true;
    });
    return { items: [...items].sort(), pages: [...pages].sort(), people: [...people].sort() };
}

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

const NONE: string[] = [];

export function ReferenceProvider({ editor, pageId, readsItems, children }: { editor: Editor | null; pageId: string | null; readsItems: boolean; children: ReactNode }) {
    const [ids, setIds] = useState<{ items: string[]; pages: string[]; people: string[] }>(() => referenceIdsOf(editor));
    useEffect(() => {
        if (!editor) return undefined;
        const refresh = () =>
            setIds((current) => {
                const next = referenceIdsOf(editor);
                return sameIds(current.items, next.items) && sameIds(current.pages, next.pages) && sameIds(current.people, next.people) ? current : next;
            });
        refresh();
        editor.on('update', refresh);
        editor.on('create', refresh);
        return () => {
            editor.off('update', refresh);
            editor.off('create', refresh);
        };
    }, [editor]);
    const items = useWorkItemRefs(readsItems ? ids.items : NONE);
    const pages = usePageRefs(ids.pages);
    const recorded = usePageMentions(pageId, ids.people);
    const { members } = useMembers(readsItems);
    const people = useMemo(() => {
        const out = new Map<string, string>();
        for (const m of members) {
            const label = memberLabel(m);
            if (label) out.set(m.id, label);
        }
        return out;
    }, [members]);
    const value = useMemo(() => ({ readsItems, people, recorded, items, pages }), [readsItems, people, recorded, items, pages]);
    return <ReferenceContext.Provider value={value}>{children}</ReferenceContext.Provider>;
}

const NO_ACCESS: WorkItemRef = { id: '', access: 'none' };

const idOf = (node: NodeViewProps['node']): string => (typeof node.attrs.id === 'string' ? node.attrs.id : '');

export function PersonMentionView({ node }: NodeViewProps) {
    const tPerson = useTranslations('pages.editor.refs');
    const data = useContext(ReferenceContext);
    const id = idOf(node);
    const name = data.people.get(id);
    const chip = name !== undefined && data.recorded.has(id);
    return (
        <NodeViewWrapper as="span" className={chip ? 'page-ref page-ref-person' : name ? undefined : 'text-content-muted'} data-person-mention="" data-recorded={chip ? 'true' : 'false'} data-id={id}>
            {name ? `@${name}` : `@${tPerson('unknownPerson')}`}
        </NodeViewWrapper>
    );
}

function NoAccess() {
    const tNone = useTranslations('pages.editor.refs');
    return <span className="page-ref page-ref-none">{tNone('noAccess')}</span>;
}

export function WorkItemMentionView({ node }: NodeViewProps) {
    const tChip = useTranslations('pages.editor.refs');
    const tenantHref = useTenantHref();
    const id = idOf(node);
    const data = useContext(ReferenceContext);
    const ref = data.readsItems ? data.items.get(id) : NO_ACCESS;
    return (
        <NodeViewWrapper as="span" data-work-item-mention="" data-id={id}>
            {!ref ? (
                <span className="page-ref page-ref-loading">{tChip('loading')}</span>
            ) : ref.access === 'none' ? (
                <NoAccess />
            ) : (
                <Link href={tenantHref(workItemPath(id))} className="page-ref page-ref-item" data-state={ref.stateCategory} title={`${ref.key} ${ref.title} · ${ref.stateName}`}>
                    <span className="page-ref-key">{ref.key}</span> {ref.title}
                </Link>
            )}
        </NodeViewWrapper>
    );
}

export function WorkItemEmbedView({ node }: NodeViewProps) {
    const tEmbed = useTranslations('pages.editor.refs');
    const tenantHref = useTenantHref();
    const id = idOf(node);
    const data = useContext(ReferenceContext);
    const ref = data.readsItems ? data.items.get(id) : NO_ACCESS;
    return (
        <NodeViewWrapper as="div" className="page-embed" data-work-item-embed="" data-id={id} contentEditable={false}>
            {!ref ? (
                <p className="text-sm text-content-muted">{tEmbed('loading')}</p>
            ) : ref.access === 'none' ? (
                <p className="text-sm text-content-muted">{tEmbed('noAccessItem')}</p>
            ) : (
                <div className="space-y-tight">
                    <Link href={tenantHref(workItemPath(id))} className="font-medium text-content-emphasis hover:underline">
                        <span className="page-ref-key">{ref.key}</span> {ref.title}
                    </Link>
                    <dl className="flex flex-wrap gap-x-default gap-y-tight text-xs text-content-muted">
                        <div className="flex gap-1">
                            <dt>{tEmbed('state')}</dt>
                            <dd data-state={ref.stateCategory}>{ref.stateName}</dd>
                        </div>
                        <div className="flex gap-1">
                            <dt>{tEmbed('assignee')}</dt>
                            <dd>{ref.assigneeId ? (data.people.get(ref.assigneeId) ?? tEmbed('unknownPerson')) : tEmbed('unassigned')}</dd>
                        </div>
                        {ref.dueDate && (
                            <div className="flex gap-1">
                                <dt>{tEmbed('due')}</dt>
                                <dd>{ref.dueDate}</dd>
                            </div>
                        )}
                        {ref.review && (
                            <div className="flex gap-1">
                                <dt>{tEmbed('review')}</dt>
                                <dd>{tEmbed(`reviewState.${ref.review.state}`)}</dd>
                            </div>
                        )}
                    </dl>
                </div>
            )}
        </NodeViewWrapper>
    );
}

export function PageLinkView({ node }: NodeViewProps) {
    const tPage = useTranslations('pages.editor.refs');
    const tenantHref = useTenantHref();
    const id = idOf(node);
    const ref = useContext(ReferenceContext).pages.get(id);
    return (
        <NodeViewWrapper as="span" data-page-link="" data-id={id}>
            {!ref ? (
                <span className="page-ref page-ref-loading">{tPage('loading')}</span>
            ) : ref.access === 'none' ? (
                <NoAccess />
            ) : (
                <Link href={tenantHref(pagePath(id))} className="page-ref page-ref-page">
                    {ref.title}
                </Link>
            )}
        </NodeViewWrapper>
    );
}
