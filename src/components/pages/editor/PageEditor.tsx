'use client';

/**
 * `<PageEditor>` — a page's body, edited together (sub-phase 4.1b;
 * docs/pages.md, "The editor"; docs/collaboration.md; ADR 0015 §5 and §9;
 * owner decisions 351, 352 and 363).
 *
 * Copied from inflect-compliance `src/components/ui/RichTextEditor.tsx` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e, BUSL-1.1, licensor Inflect Ltd.
 * (ADR 0001 D1; PROVENANCE.md): the StarterKit configuration, the hardened
 * link, the placeholder, `immediatelyRender: false`, the accessible editor
 * surface (`role="textbox"`, `aria-multiline`, `aria-label`), the toolbar
 * (`EditorToolbar.tsx`) and the lazy-load posture (callers load it with
 * `next/dynamic({ ssr: false })`: `PageBody.tsx`). Changed: the Markdown
 * mode, its toggle and the `value`/`onChange` HTML contract are removed —
 * Collaboration owns the content, so the editor is never given `content`;
 * the extensions are the shared page schema (`src/lib/pages/schema.ts`, the
 * one the collaboration server projects with) plus Collaboration,
 * CollaborationCaret, the slash menu (`slash-menu.ts`) and the table of
 * contents' view; `prose-invert` replaced by token styles (`page-editor.css`);
 * the copy is `pages.editor.*`.
 *
 * Carets and selections carry each person's name as the collaboration
 * server read it (decision 363; ADR 0005 §5): the server rewrites every
 * awareness state's user, so this browser sends none of its own.
 */
import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useState } from 'react';
import { EditorContent, ReactNodeViewRenderer, useEditor } from '@tiptap/react';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import Placeholder from '@tiptap/extension-placeholder';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type * as Y from 'yjs';

import { Card } from '@inflect/ui/components/ui/card';
import { PAGE_FRAGMENT, TableOfContentsBlock, pageSchemaExtensions } from '@/lib/pages/schema';

import { EditorToolbar } from './EditorToolbar';
import { SlashMenu, type SlashMenuState } from './slash-menu';
import { TableOfContentsView } from './TableOfContentsView';
import './page-editor.css';

export interface PageEditorProps {
    doc: Y.Doc;
    provider: HocuspocusProvider;
    /** The server's answer: a `read` connection is shown, never edited. */
    editable: boolean;
}

export default function PageEditor({ doc, provider, editable }: PageEditorProps) {
    const t = useTranslations('pages.editor');
    const [slash, setSlash] = useState<SlashMenuState | null>(null);

    const extensions = useMemo(
        () => [
            ...pageSchemaExtensions().map((ext) =>
                ext.name === TableOfContentsBlock.name ? TableOfContentsBlock.extend({ addNodeView: () => ReactNodeViewRenderer(TableOfContentsView) }) : ext,
            ),
            Collaboration.configure({ document: doc, field: PAGE_FRAGMENT }),
            // The user is set by the server from the connection (its name and colour); nothing a browser sends is shown.
            CollaborationCaret.configure({ provider, user: {} }),
            Placeholder.configure({ placeholder: t('placeholder') }),
            SlashMenu.configure({ labelOf: (id: string) => t(`slash.${id}`), onState: setSlash }),
        ],
        // The document and provider identify the editor; the copy does not change while it is open.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [doc, provider],
    );

    const editor = useEditor(
        {
            extensions,
            editable,
            immediatelyRender: false,
            shouldRerenderOnTransaction: true,
            editorProps: {
                attributes: {
                    'data-testid': 'page-editor-content',
                    role: 'textbox',
                    'aria-multiline': 'true',
                    'aria-label': t('editorAria'),
                },
            },
        },
        [extensions],
    );

    useEffect(() => {
        if (editor && editor.isEditable !== editable) editor.setEditable(editable);
    }, [editor, editable]);

    return (
        <Card elevation="inset" density="none" data-testid="page-editor" data-editable={editable ? 'true' : 'false'} className="page-editor relative">
            {editor && editable && <EditorToolbar editor={editor} />}
            <EditorContent editor={editor} />
            {slash && slash.items.length > 0 && slash.rect && (
                <ul
                    role="listbox"
                    aria-label={t('slash.label')}
                    className="fixed z-50 max-h-72 w-60 overflow-y-auto rounded-md border border-border-default bg-bg-elevated p-1 text-sm shadow-lg"
                    style={{ left: slash.rect.left, top: slash.rect.bottom + 4 }}
                    data-testid="page-editor-slash-menu"
                >
                    {slash.items.map((item, i) => (
                        <li
                            key={item.id}
                            role="option"
                            aria-selected={i === slash.selected}
                            className={`cursor-pointer rounded px-2 py-1 ${i === slash.selected ? 'bg-bg-muted text-content-emphasis' : 'text-content-default'}`}
                            onMouseDown={(e) => {
                                // Keep the editor's selection: choose on press, before the editor blurs.
                                e.preventDefault();
                                slash.choose(i);
                            }}
                        >
                            {t(`slash.${item.id}`)}
                        </li>
                    ))}
                </ul>
            )}
        </Card>
    );
}
