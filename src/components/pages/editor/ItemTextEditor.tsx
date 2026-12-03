'use client';

/**
 * `<ItemTextEditor>` — the editor's item-text mode (sub-phase 4.1d; docs/pages.md,
 * "Comments"; docs/porting/maps/4.1.md, "Rich text in work items"; owner
 * decisions 340, 356 and 368): a page comment's composer and its edit, and
 * from 4.1g a work item's description and comments.
 *
 * Copied from inflect-compliance `src/components/ui/RichTextEditor.tsx` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e, BUSL-1.1, licensor Inflect Ltd.
 * (ADR 0001 D1; PROVENANCE.md), the same source as `PageEditor.tsx`: the
 * StarterKit configuration, the hardened link, the placeholder,
 * `immediatelyRender: false`, the accessible editor surface (`role="textbox"`,
 * `aria-multiline`, `aria-label`) and the toolbar (`EditorToolbar.tsx` with
 * `mode="item-text"`). Changed: no collaboration (a comment is a form write
 * with its own author, not a CRDT), so it holds the content itself and keeps
 * Tiptap's own undo (`UndoRedo`); the extensions are the item-text set
 * (`itemTextSchemaExtensions()`: the core blocks and marks and person
 * mentions, no tables, toggles, callouts, embeds or page links); `@` picks a
 * person through the page editor's `PersonSuggestion`; the value is the
 * editor's JSON document, which the server validates and sanitises
 * (`sanitizeRichTextDocument`); `Mod-Enter` submits.
 *
 * Loaded on demand (`next/dynamic`, `ssr: false`) when a person starts
 * writing, never in a page's first load (decision 481).
 */
import { useTranslations } from 'next-intl';
import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { EditorContent, Extension, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps } from '@tiptap/react';
import Placeholder from '@tiptap/extension-placeholder';
import { UndoRedo } from '@tiptap/extensions/undo-redo';

import { Card } from '@inflect/ui/components/ui/card';
import { PersonMention, itemTextSchemaExtensions } from '@/lib/pages/schema';
import type { ItemTextDocument } from '@/lib/pages/item-text';

import { EditorToolbar } from './EditorToolbar';
import { findPeople } from './find-people';
import { PersonSuggestion, type PersonOption, type PersonPickState } from './reference-extensions';
import './page-editor.css';

export interface ItemTextEditorProps {
    /** The document to start from (an edit), or none (a new comment). */
    initial: ItemTextDocument | null;
    /** Called with the editor's document on every change. */
    onChange: (doc: ItemTextDocument) => void;
    /** `Mod-Enter`. */
    onSubmit?: () => void;
    /** The people `@` may name. */
    people: readonly PersonOption[];
    /** The text box's accessible name. */
    label: string;
    placeholder?: string;
    autoFocus?: boolean;
    disabled?: boolean;
}

const PeopleContext = createContext<ReadonlyMap<string, string>>(new Map());

/** A person in the text being written: their current name. */
function DraftPersonView({ node }: NodeViewProps) {
    const tRef = useTranslations('pages.editor.refs');
    const people = useContext(PeopleContext);
    const id = typeof node.attrs.id === 'string' ? node.attrs.id : '';
    const name = people.get(id);
    return (
        <NodeViewWrapper as="span" className="page-ref page-ref-person" data-person-mention="" data-id={id}>
            {name ? `@${name}` : `@${tRef('unknownPerson')}`}
        </NodeViewWrapper>
    );
}

interface BoxedProps {
    people: readonly PersonOption[];
    onSubmit?: () => void;
    onChange: (doc: ItemTextDocument) => void;
}

/** What the extensions read when they run (never during a render): the latest props. */
class PropsBox {
    private value: BoxedProps = { people: [], onChange: () => undefined };
    get(): BoxedProps {
        return this.value;
    }
    set(value: BoxedProps): void {
        this.value = value;
    }
}

export default function ItemTextEditor({ initial, onChange, onSubmit, people, label, placeholder, autoFocus = false, disabled = false }: ItemTextEditorProps) {
    const t = useTranslations('pages.editor');
    const [pick, setPick] = useState<PersonPickState | null>(null);
    // The extensions are built once per editor; what they call changes, so they read it through a box.
    const box = useMemo(() => new PropsBox(), []);
    useEffect(() => box.set({ people, onSubmit, onChange }), [box, people, onChange, onSubmit]);
    const names = useMemo(() => new Map(people.map((p) => [p.id, p.label])), [people]);

    const extensions = useMemo(
        () => [
            ...itemTextSchemaExtensions().map((ext) => (ext.name === PersonMention.name ? PersonMention.extend({ addNodeView: () => ReactNodeViewRenderer(DraftPersonView) }) : ext)),
            UndoRedo,
            Placeholder.configure({ placeholder: placeholder ?? '' }),
            PersonSuggestion.configure({ find: (q: string) => findPeople(box.get().people, q), onState: setPick }),
            Extension.create({
                name: 'itemTextSubmit',
                addKeyboardShortcuts: () => ({
                    'Mod-Enter': () => {
                        box.get().onSubmit?.();
                        return true;
                    },
                }),
            }),
        ],
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [],
    );

    const editor = useEditor({
        extensions,
        content: initial ?? undefined,
        editable: !disabled,
        immediatelyRender: false,
        autofocus: autoFocus ? 'end' : false,
        onUpdate: ({ editor: e }) => box.get().onChange(e.getJSON() as ItemTextDocument),
        editorProps: {
            attributes: {
                'data-testid': 'item-text-editor-content',
                role: 'textbox',
                'aria-multiline': 'true',
                'aria-label': label,
            },
        },
    });

    useEffect(() => {
        if (editor && editor.isEditable === disabled) editor.setEditable(!disabled);
    }, [editor, disabled]);

    return (
        <PeopleContext.Provider value={names}>
            <Card elevation="inset" density="none" data-testid="item-text-editor" className="page-editor page-editor-item-text relative">
                {editor && !disabled && <EditorToolbar editor={editor} mode="item-text" />}
                <EditorContent editor={editor} />
                {pick && pick.items.length > 0 && pick.rect && (
                    <ul
                        role="listbox"
                        aria-label={t('people.label')}
                        className="fixed z-50 max-h-72 w-64 overflow-y-auto rounded-md border border-border-default bg-bg-elevated p-1 text-sm shadow-lg"
                        style={{ left: pick.rect.left, top: pick.rect.bottom + 4 }}
                        data-testid="item-text-editor-people"
                    >
                        {pick.items.map((person, i) => (
                            <li
                                key={person.id}
                                role="option"
                                aria-selected={i === pick.selected}
                                className={`cursor-pointer rounded px-2 py-1 ${i === pick.selected ? 'bg-bg-muted text-content-emphasis' : 'text-content-default'}`}
                                onMouseDown={(e) => {
                                    e.preventDefault();
                                    pick.choose(i);
                                }}
                            >
                                {person.label}
                            </li>
                        ))}
                    </ul>
                )}
            </Card>
        </PeopleContext.Provider>
    );
}
