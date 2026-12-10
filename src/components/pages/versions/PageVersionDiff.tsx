'use client';

/**
 * `PageVersionDiff` — a line diff between two of a page's versions (sub-phase
 * 4.1e; docs/pages.md, "Versions"; owner decision 350).
 *
 * Copied from inflect-compliance's `src/components/ui/VersionDiff.tsx` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1, the same licensor;
 * `PROVENANCE.md`) and adapted:
 *
 *   - the diff runs over each version's Markdown, written by the server from
 *     its validated content (`src/lib/pages/markdown.ts`, the export's own
 *     serializer), one block a line, so a change reads as the lines an
 *     export would show; inflect's `htmlToLines` and HTML handling are gone;
 *   - each side's text is read on demand (`usePageVersionContent`), and
 *     "Current" (the page's stored content) is a side like any version;
 *   - the two `<select>`s are the shared `Combobox`, labelled;
 *   - the `approval.*` keys are `pages.versions.compare.*`, and the empty
 *     state names the two versions picked.
 *
 * Kept from inflect: jsdiff's `diffLines`, the inline layout (one column, no
 * side-by-side scroll), the colour band and marker per chunk, the dropped
 * trailing empty line of a chunk, and its test ids.
 *
 * Loaded on demand by the versions page (`next/dynamic`), so jsdiff is in no
 * route's first load.
 */
import { diffLines } from 'diff';
import { useTranslations } from 'next-intl';
import { useMemo } from 'react';

import { Card } from '@inflect/ui/components/ui/card';
import { Skeleton } from '@inflect/ui/components/ui/skeleton';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';

import { usePageVersionContent } from './use-page-versions';

export interface PageVersionDiffOption {
    id: string;
    label: string;
}

export interface PageVersionDiffProps {
    pageId: string;
    /** Newest first; "Current" leads when the page has stored content. */
    options: ReadonlyArray<PageVersionDiffOption>;
    fromId: string;
    toId: string;
    onChange: (sel: { fromId: string; toId: string }) => void;
}

export default function PageVersionDiff({ pageId, options, fromId, toId, onChange }: PageVersionDiffProps) {
    const t = useTranslations('pages.versions.compare');
    const from = usePageVersionContent(pageId, fromId);
    const to = usePageVersionContent(pageId, toId);
    const comboOptions = useMemo<ComboboxOption[]>(() => options.map((o) => ({ value: o.id, label: o.label })), [options]);
    const labelOf = (id: string) => options.find((o) => o.id === id)?.label ?? '';
    const sameVersion = fromId === toId;

    const chunks = useMemo(() => {
        if (sameVersion || from.data === undefined || to.data === undefined) return null;
        return diffLines(from.data.markdown, to.data.markdown);
    }, [from.data, sameVersion, to.data]);

    if (options.length < 2) {
        return (
            <Card elevation="inset" density="compact" className="text-sm text-content-muted" data-testid="version-diff-empty">
                {t('needTwo')}
            </Card>
        );
    }

    return (
        <Card elevation="inset" density="none" data-testid="version-diff">
            <div className="flex flex-wrap items-center gap-compact border-b border-border-default px-3 py-2 text-xs text-content-muted">
                <label className="inline-flex items-center gap-1.5" htmlFor="version-diff-from">
                    <span className="text-content-subtle">{t('from')}</span>
                </label>
                <div className="min-w-48" data-testid="version-diff-from">
                    <Combobox
                        id="version-diff-from"
                        buttonProps={{ 'aria-label': `${t('from')}: ${labelOf(fromId)}` }}
                        selected={comboOptions.find((o) => o.value === fromId) ?? null}
                        setSelected={(o) => o && onChange({ fromId: o.value, toId })}
                        options={comboOptions}
                        caret
                    />
                </div>
                <span aria-hidden>→</span>
                <label className="inline-flex items-center gap-1.5" htmlFor="version-diff-to">
                    <span className="text-content-subtle">{t('to')}</span>
                </label>
                <div className="min-w-48" data-testid="version-diff-to">
                    <Combobox
                        id="version-diff-to"
                        buttonProps={{ 'aria-label': `${t('to')}: ${labelOf(toId)}` }}
                        selected={comboOptions.find((o) => o.value === toId) ?? null}
                        setSelected={(o) => o && onChange({ fromId, toId: o.value })}
                        options={comboOptions}
                        caret
                    />
                </div>
                {sameVersion && <span className="text-content-subtle">{t('pickTwo')}</span>}
            </div>
            {sameVersion ? null : chunks === null ? (
                <div className="p-3" aria-busy="true">
                    <Skeleton className="h-16 w-full" />
                </div>
            ) : chunks.every((c) => !c.added && !c.removed) ? (
                <div className="p-4 text-sm text-content-muted">{t('noChanges', { from: labelOf(fromId), to: labelOf(toId) })}</div>
            ) : (
                <pre className="m-0 overflow-x-auto whitespace-pre-wrap p-3 font-mono text-xs leading-relaxed" data-testid="version-diff-body" aria-label={t('bodyLabel', { from: labelOf(fromId), to: labelOf(toId) })}>
                    {chunks.map((chunk, i) => (
                        <DiffChunk key={i} chunk={chunk} />
                    ))}
                </pre>
            )}
        </Card>
    );
}

function DiffChunk({ chunk }: { chunk: { added?: boolean; removed?: boolean; value: string } }) {
    const tChunk = useTranslations('pages.versions.compare');
    const lines = chunk.value.split('\n');
    // jsdiff appends an empty trailing element for chunks ending in '\n' —
    // drop it so the rendered marker count matches the visible line count.
    const effective = lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;

    if (chunk.added) {
        return (
            <span data-testid="version-diff-added">
                {effective.map((line, i) => (
                    <span key={i} className="block bg-bg-success text-content-success">
                        <span className="inline-block w-4 select-none text-content-success" aria-label={tChunk('added')}>
                            +
                        </span>
                        {line}
                    </span>
                ))}
            </span>
        );
    }
    if (chunk.removed) {
        return (
            <span data-testid="version-diff-removed">
                {effective.map((line, i) => (
                    <span key={i} className="block bg-bg-error text-content-error">
                        <span className="inline-block w-4 select-none text-content-error" aria-label={tChunk('removed')}>
                            −
                        </span>
                        {line}
                    </span>
                ))}
            </span>
        );
    }
    return (
        <span data-testid="version-diff-unchanged">
            {effective.map((line, i) => (
                <span key={i} className="block text-content-muted">
                    <span className="inline-block w-4 select-none"> </span>
                    {line}
                </span>
            ))}
        </span>
    );
}
