'use client';

/**
 * The table of contents block's view (sub-phase 4.1b; decision 351): the
 * page's headings, read from the heading-anchors extension's storage each
 * time the document changes, never stored as text. Each entry links to its
 * heading's anchor id.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';

interface Entry {
    id: string;
    level: number;
    text: string;
}

function entriesOf(editor: NodeViewProps['editor']): Entry[] {
    const storage = (editor.storage as unknown as Record<string, { content?: Array<{ id: string; level: number; textContent: string }> }>).headingAnchors;
    return (storage?.content ?? []).map((h) => ({ id: h.id, level: h.level, text: h.textContent }));
}

export function TableOfContentsView({ editor }: NodeViewProps) {
    const t = useTranslations('pages.editor');
    const [entries, setEntries] = useState<Entry[]>(() => entriesOf(editor));
    useEffect(() => {
        const refresh = () => setEntries(entriesOf(editor));
        editor.on('update', refresh);
        editor.on('create', refresh);
        return () => {
            editor.off('update', refresh);
            editor.off('create', refresh);
        };
    }, [editor]);
    return (
        <NodeViewWrapper as="nav" aria-label={t('toc.label')} className="page-editor-toc" data-table-of-contents="" contentEditable={false}>
            <p className="page-editor-toc-title">{t('toc.label')}</p>
            {entries.length === 0 ? (
                <p className="text-sm text-content-muted">{t('toc.empty')}</p>
            ) : (
                <ul>
                    {entries.map((e) => (
                        <li key={e.id} style={{ paddingLeft: `${(e.level - 1) * 1}rem` }}>
                            <a href={`#${e.id}`}>{e.text}</a>
                        </li>
                    ))}
                </ul>
            )}
        </NodeViewWrapper>
    );
}
