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
 * References (sub-phase 4.1c; decisions 352 to 354): the four reference
 * nodes draw through their views (`references.tsx`), fed by
 * `ReferenceProvider`; `@` picks a person (`PersonSuggestion`), a known key
 * typed before a space becomes a chip (`WorkItemKeyChips`), and the slash
 * menu's "Work item", "Mention work item", "Link to page" and "Create work
 * item" open their dialogs (`ReferenceDialogs.tsx`); the toolbar's "Create
 * work item from selection" (decision 446) opens the same dialog over the
 * selected text of one block, offered only with `createItems` in an editable
 * editor, and refuses any other selection with a sentence. Given no `references`
 * (a caller outside a workspace), the views draw and nothing is read.
 *
 * Carets and selections carry each person's name as the collaboration
 * server read it (decision 363; ADR 0005 §5): the server rewrites every
 * awareness state's user, so this browser sends none of its own.
 */
import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { EditorContent, ReactNodeViewRenderer, useEditor } from '@tiptap/react';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import Placeholder from '@tiptap/extension-placeholder';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type * as Y from 'yjs';

import { Card } from '@inflect/ui/components/ui/card';
import { useToast } from '@/components/ui/hooks';
import { PAGE_FRAGMENT, PageImage, PageLink, PersonMention, TableOfContentsBlock, WorkItemEmbed, WorkItemMention, pageSchemaExtensions } from '@/lib/pages/schema';

import { EditorToolbar } from './EditorToolbar';
import { findPeople } from './find-people';
import { PersonSuggestion, WorkItemKeyChips, type PersonOption, type PersonPickState } from './reference-extensions';
import { ReferenceDialogs, type ReferenceRequest } from './ReferenceDialogs';
import { PageLinkView, PersonMentionView, ReferenceProvider, WorkItemEmbedView, WorkItemMentionView } from './references';
import { SlashMenu, workItemFromSelection, type SlashActions, type SlashMenuState } from './slash-menu';
import { PageImageView, PageImagesProvider, pageImageFiles, usePageImagePicker, usePageImageUploads, type PageImageUploads } from './page-images';
import { usePageAttachments } from '../use-page-attachments';
import { TableOfContentsView } from './TableOfContentsView';
import { CommentAnchors, commentEditorHandle } from './comment-anchors';
import { bridgeOf, type CommentBridgeSlot } from '../comments/comment-bridge';
import './page-editor.css';

export interface PageEditorProps {
    doc: Y.Doc;
    provider: HocuspocusProvider;
    /** The server's answer: a `read` connection is shown, never edited. */
    editable: boolean;
    /** What the reference inputs read (4.1c); absent, the views draw and nothing is read. */
    references?: PageEditorReferences;
    /** The page's comment bridge (4.1d): anchors from the selection, highlights from the comments. */
    comments?: CommentBridgeSlot | null;
}

/** The workspace's answers the reference inputs need (4.1c). */
export interface PageEditorReferences {
    /** The page, whose recorded mentions decide the person chips. */
    pageId: string;
    /** Whether the reader reads work items (and the roster): otherwise nothing of them is read. */
    readsItems: boolean;
    /** Whether "Create work item" is offered (asked on the server). */
    createItems: boolean;
    /** The people `@` may name (the pickers' roster). */
    people: readonly PersonOption[];
    /** The item a typed key names for the reader, or `null`. */
    resolveKey: (key: string) => Promise<string | null>;
}

export { findPeople } from './find-people';

const REFERENCE_VIEWS = new Map<string, Parameters<typeof ReactNodeViewRenderer>[0]>([
    [PersonMention.name, PersonMentionView],
    [WorkItemMention.name, WorkItemMentionView],
    [WorkItemEmbed.name, WorkItemEmbedView],
    [PageLink.name, PageLinkView],
    [PageImage.name, PageImageView],
]);

/** What the extensions read when they run (never during a render): the latest `references`. */
class ReferenceBox {
    private value: PageEditorReferences | undefined;
    get(): PageEditorReferences | undefined {
        return this.value;
    }
    set(value: PageEditorReferences | undefined): void {
        this.value = value;
    }
}

/** The same for the page's image uploads and the file picker (4.4c). */
class ImageBox {
    private value: { uploads: PageImageUploads | null; open: (() => void) | null } = { uploads: null, open: null };
    get() {
        return this.value;
    }
    set(value: { uploads: PageImageUploads | null; open: (() => void) | null }): void {
        this.value = value;
    }
}

export default function PageEditor({ doc, provider, editable, references, comments: slot = null }: PageEditorProps) {
    const t = useTranslations('pages.editor');
    const [slash, setSlash] = useState<SlashMenuState | null>(null);
    const [people, setPeople] = useState<PersonPickState | null>(null);
    const [request, setRequest] = useState<ReferenceRequest | null>(null);
    const toast = useToast();
    // The extensions are built once per document; what they read changes, so they read it through a box.
    const refs = useMemo(() => new ReferenceBox(), []);
    const comments = useMemo(() => bridgeOf(slot), [slot]);
    useEffect(() => refs.set(references), [refs, references]);
    // Images (4.4c): offered where the server said the caller may attach to this page.
    const pageId = references?.pageId ?? null;
    const files = usePageAttachments(pageId);
    const imageUploads = usePageImageUploads(pageId, editable && files.data?.viewer.attach === true);
    const imageBox = useMemo(() => new ImageBox(), []);

    const extensions = useMemo(() => {
        const actions: SlashActions = {
            reference: (r) => (refs.get() ? setRequest(r) : undefined),
            get readsItems() {
                return refs.get()?.readsItems ?? false;
            },
            get createItems() {
                return refs.get()?.createItems ?? false;
            },
            get image() {
                return imageBox.get().open;
            },
        };
        return [
            ...pageSchemaExtensions().map((ext) => {
                if (ext.name === TableOfContentsBlock.name) return TableOfContentsBlock.extend({ addNodeView: () => ReactNodeViewRenderer(TableOfContentsView) });
                const view = REFERENCE_VIEWS.get(ext.name);
                return view ? ext.extend({ addNodeView: () => ReactNodeViewRenderer(view) }) : ext;
            }),
            Collaboration.configure({ document: doc, field: PAGE_FRAGMENT }),
            // The user is set by the server from the connection (its name and colour); nothing a browser sends is shown.
            CollaborationCaret.configure({ provider, user: {} }),
            Placeholder.configure({ placeholder: t('placeholder') }),
            SlashMenu.configure({ labelOf: (id: string) => t(`slash.${id}`), actions, onState: setSlash }),
            PersonSuggestion.configure({ find: (q: string) => findPeople(refs.get()?.people ?? [], q), onState: setPeople }),
            WorkItemKeyChips.configure({ resolve: async (key: string) => (refs.get()?.resolveKey(key) ?? null) }),
            CommentAnchors.configure({ bridge: comments }),
            pageImageFiles(() => imageBox.get().uploads),
        ];
    },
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

    const picker = usePageImagePicker(editor, imageUploads);
    useEffect(() => {
        imageBox.set({ uploads: imageUploads, open: picker.open });
    });

    // The comments panel reaches the editor through the page's bridge (4.1d).
    useEffect(() => {
        if (!editor || !comments) return undefined;
        comments.setEditor(commentEditorHandle(editor));
        return () => comments.setEditor(null);
    }, [comments, editor]);

    const editorContent = <EditorContent editor={editor} />;
    const content: ReactNode = pageId ? <PageImagesProvider pageId={pageId}>{editorContent}</PageImagesProvider> : editorContent;
    return (
        <Card elevation="inset" density="none" data-testid="page-editor" data-editable={editable ? 'true' : 'false'} className="page-editor relative">
            {editor && editable && (
                <EditorToolbar
                    editor={editor}
                    onImage={picker.open ?? undefined}
                    onCreateWorkItem={
                        references?.createItems
                            ? () => {
                                  const asked = workItemFromSelection(editor.state);
                                  if (asked.kind === 'refused') toast.error(t(`createFromSelectionRefused.${asked.reason}`));
                                  else setRequest(asked);
                              }
                            : undefined
                    }
                />
            )}
            {references ? <ReferenceProvider editor={editor} pageId={references.pageId} readsItems={references.readsItems}>
                    {content}
                </ReferenceProvider> : content}
            {picker.input}
            {references && editor && editable && <ReferenceDialogs editor={editor} request={request} onClose={() => setRequest(null)} />}
            {people && people.items.length > 0 && people.rect && (
                <ul
                    role="listbox"
                    aria-label={t('people.label')}
                    className="fixed z-50 max-h-72 w-64 overflow-y-auto rounded-md border border-border-default bg-bg-elevated p-1 text-sm shadow-lg"
                    style={{ left: people.rect.left, top: people.rect.bottom + 4 }}
                    data-testid="page-editor-people"
                >
                    {people.items.map((person, i) => (
                        <li
                            key={person.id}
                            role="option"
                            aria-selected={i === people.selected}
                            className={`cursor-pointer rounded px-2 py-1 ${i === people.selected ? 'bg-bg-muted text-content-emphasis' : 'text-content-default'}`}
                            onMouseDown={(e) => {
                                e.preventDefault();
                                people.choose(i);
                            }}
                        >
                            {person.label}
                        </li>
                    ))}
                </ul>
            )}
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
