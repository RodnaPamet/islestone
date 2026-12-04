'use client';

/**
 * A work item's rich text in the views (sub-phase 4.1g; docs/porting/maps/4.1.md,
 * "The work-item views"; owner decisions 131, 340 and 368): its description,
 * its comments and the pinned answer.
 *
 *   - `ItemRichText` renders an item-text document with `RichText` (the static
 *     renderer to React elements, never `innerHTML`, loaded on demand with
 *     the first text it shows): a person mention is a
 *     chip only for a person the source's `Mention` rows name (`mentions`,
 *     from the server), any other is the person's name as plain text; a key
 *     whose prefix is one of the workspace's projects links to its item
 *     (decision 131), nothing stored for it.
 *   - `ItemTextBox` is the editor's item-text mode (`ItemTextEditor`), loaded
 *     on demand (`React.lazy`) only when it mounts, which a
 *     view does when a person starts writing (decision 481: never in a
 *     route's first load, never with the list, the board or the detail's
 *     first paint). `@` picks from the pickers' roster (`GET /users/assignable`).
 *   - `ItemTextPrompt` is what stands in for the editor until then: a
 *     button that reads like the text box it opens.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { Component, lazy, Suspense, useMemo, type ReactNode } from 'react';

import { Skeleton } from '@inflect/ui/components/ui/skeleton';
import type { RichTextKeyLinks } from '@/components/pages/RichText';
import type { ItemTextDocument } from '@/lib/pages/item-text';
import { useTenantHref } from '@/lib/tenant-context-provider';
import { workItemPath } from '@/lib/work-item-paths';

import { memberLabel, useMembers, useWorkConfig } from '../data/use-work-config';

// The renderer (the static renderer and its node mappings) and the editor load
// on demand, never in a route's first load (decision 481's 1 KB rule: every
// list, board, My Work, Workload and an item's page mount the detail).
// `React.lazy` rather than `next/dynamic`, as the detail's page panels do
// (`detail/lazy-page-panels.tsx`): `next/dynamic`'s own runtime would add
// about 1 KB of gzip to the routes that do not already carry it. The renderer
// is safe to render on the server; the editor mounts only after a person
// opens it, so it never renders there.
const RichText = lazy(() => import('@/components/pages/RichText').then((m) => ({ default: m.RichText })));
const ItemTextEditor = lazy(() => import('@/components/pages/editor/ItemTextEditor'));

/** A chunk that cannot load shows a sentence; the rest of the view is untouched. */
class LoadBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
    override state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    override render() {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

function LoadFailed() {
    const tItemText = useTranslations('workItems.detail');
    return (
        <p role="alert" className="text-sm text-content-muted">
            {tItemText('textLoadFailed')}
        </p>
    );
}

/** The roster as the renderer (names) and the editor's `@` (options) read it. */
export function useItemTextPeople(): { names: ReadonlyMap<string, string>; options: Array<{ id: string; label: string }> } {
    const { members } = useMembers();
    return useMemo(() => {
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
}

/** Keys of the workspace's projects link to their items (decision 131). */
function useKeyLinks(): RichTextKeyLinks {
    const config = useWorkConfig();
    const tenantHref = useTenantHref();
    return useMemo(() => {
        const prefixes = new Set(config.projects.map((p) => p.keyPrefix));
        return { isKnownPrefix: (p: string) => prefixes.has(p), href: (key: string) => tenantHref(workItemPath(key)) };
    }, [config.projects, tenantHref]);
}

export interface ItemRichTextProps {
    document: ItemTextDocument | null;
    /** The people the source's `Mention` rows name: only they are chips. */
    mentions?: readonly string[];
    className?: string;
}

export function ItemRichText({ document, mentions, className }: ItemRichTextProps) {
    const people = useItemTextPeople();
    const keyLinks = useKeyLinks();
    if (!document) return null;
    return (
        <LoadBoundary fallback={<LoadFailed />}>
            <Suspense fallback={<Skeleton className="h-4 w-2/3" />}>
                <RichText document={document} mentions={mentions ?? []} people={people.names} keyLinks={keyLinks} className={className ?? 'text-sm text-content-default'} />
            </Suspense>
        </LoadBoundary>
    );
}

export interface ItemTextBoxProps {
    initial: ItemTextDocument | null;
    onChange: (doc: ItemTextDocument) => void;
    onSubmit?: () => void;
    /** The text box's accessible name. */
    label: string;
    placeholder?: string;
    autoFocus?: boolean;
    disabled?: boolean;
}

export function ItemTextBox({ initial, onChange, onSubmit, label, placeholder, autoFocus, disabled }: ItemTextBoxProps) {
    const people = useItemTextPeople();
    return (
        <LoadBoundary fallback={<LoadFailed />}>
            <Suspense fallback={<Skeleton className="h-24 w-full" />}>
                <ItemTextEditor
                    initial={initial}
                    onChange={onChange}
                    onSubmit={onSubmit}
                    people={people.options}
                    label={label}
                    placeholder={placeholder}
                    autoFocus={autoFocus}
                    disabled={disabled}
                />
            </Suspense>
        </LoadBoundary>
    );
}

/** Opens the editor: a quiet box reading like the field it stands for. */
export function ItemTextPrompt({ label, text, onOpen, disabled }: { label: string; text: string; onOpen: () => void; disabled?: boolean }) {
    return (
        <button
            type="button"
            aria-label={label}
            onClick={onOpen}
            disabled={disabled}
            className="w-full rounded-md border border-border-subtle bg-bg-default px-3 py-2 text-left text-sm text-content-muted hover:border-border-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-emphasis disabled:cursor-not-allowed"
        >
            {text}
        </button>
    );
}
