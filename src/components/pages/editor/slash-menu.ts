/**
 * The slash menu (sub-phase 4.1b; docs/pages.md, "The editor"; ADR 0006
 * "Slash menu"; owner decisions 351 and 352): `/` at a line's start or after
 * a space opens a filtered list of blocks, written in-house on
 * `@tiptap/suggestion` (MIT). Nothing is copied from Tiptap's examples or
 * templates.
 *
 * The list is the page blocks of decision 351 and, since 4.1c, "Work item"
 * (an embed), "Mention work item", "Link to page", "Mention person" and
 * "Create work item" (decision 352): the first three and the last ask the
 * editor to open their dialog (`SlashActions.reference`), "Mention person"
 * types the `@` that opens the people. There is no checkbox-list entry:
 * tracked work is a work item (decision 352).
 *
 * "Create work item" has a second door since decision 446: the toolbar's
 * "Create work item from selection" (`workItemFromSelection`), which turns
 * the selected text of one block into the same request, so both open the
 * same dialog and leave the same chip.
 *
 * The keys are the editor's own (`onKeyDown` from the suggestion plugin),
 * never a window listener. The popup is drawn by React from the state this
 * extension hands to `onState`, so the extension stays free of React.
 *
 * Written fresh for Islestone.
 */
import { Extension, type Editor, type Range } from '@tiptap/react';
import Suggestion from '@tiptap/suggestion';
import { PluginKey, type EditorState } from '@tiptap/pm/state';

/** A reference the editor picks in a dialog (4.1c). `create` names the text it turns into a work item. */
export type SlashReference = { kind: 'embed' } | { kind: 'mention' } | { kind: 'page' } | { kind: 'create'; title: string; from: number; to: number };

/** What the editor offers the menu's reference entries. */
export interface SlashActions {
    reference: (request: SlashReference) => void;
    /** Whether the reader reads work items and the roster (the item and person entries are offered only then). */
    readsItems: boolean;
    /** Whether the reader may create work items here ("Create work item" is offered only then). */
    createItems: boolean;
    /** Open the image picker (4.4c), or `null` where the reader may not attach to the page. */
    image: (() => void) | null;
}

/** One entry: its copy key under `pages.editor.slash`, extra words to find it by, and what it does. */
export interface SlashItem {
    id: string;
    keywords: readonly string[];
    run: (editor: Editor, range: Range, actions: SlashActions) => void;
    /** Offered only when it holds (default: always). */
    offered?: (actions: SlashActions) => boolean;
}

const start = (editor: Editor, range: Range) => editor.chain().focus().deleteRange(range);

/** Remove the slash and its query, then hand the line's text and place to "Create work item". */
function createFromLine(editor: Editor, range: Range, actions: SlashActions): void {
    start(editor, range).run();
    const { $from } = editor.state.selection;
    const from = $from.start();
    const to = $from.end();
    actions.reference({ kind: 'create', title: $from.parent.textContent.trim(), from, to });
}

/** Why a selection cannot become a work item (decision 446). */
export type SelectionRefusal = 'empty' | 'blocks';

/**
 * The toolbar's "Create work item from selection" (decision 446): the selected
 * text of ONE text block, trimmed, and where it stands, as the slash menu's
 * `create` request; a selection across blocks (a table's cells, the whole
 * document included) or holding no text is refused.
 */
export function workItemFromSelection(state: EditorState): Extract<SlashReference, { kind: 'create' }> | { kind: 'refused'; reason: SelectionRefusal } {
    const { $from, $to, from, to } = state.selection;
    const title = state.doc.textBetween(from, to, ' ').trim();
    if (title === '') return { kind: 'refused', reason: 'empty' };
    // Text outside one text block (two paragraphs, table cells, the whole document) is several blocks.
    if (!$from.sameParent($to) || !$from.parent.isTextblock) return { kind: 'refused', reason: 'blocks' };
    return { kind: 'create', title, from, to };
}

export const SLASH_ITEMS: readonly SlashItem[] = [
    { id: 'text', keywords: ['paragraph', 'plain'], run: (e, r) => start(e, r).setParagraph().run() },
    { id: 'heading1', keywords: ['h1', 'title'], run: (e, r) => start(e, r).setHeading({ level: 1 }).run() },
    { id: 'heading2', keywords: ['h2', 'subtitle'], run: (e, r) => start(e, r).setHeading({ level: 2 }).run() },
    { id: 'heading3', keywords: ['h3'], run: (e, r) => start(e, r).setHeading({ level: 3 }).run() },
    { id: 'bulletList', keywords: ['ul', 'unordered', 'bullets'], run: (e, r) => start(e, r).toggleBulletList().run() },
    { id: 'numberedList', keywords: ['ol', 'ordered', 'numbers'], run: (e, r) => start(e, r).toggleOrderedList().run() },
    { id: 'quote', keywords: ['blockquote'], run: (e, r) => start(e, r).toggleBlockquote().run() },
    { id: 'codeBlock', keywords: ['code', 'pre'], run: (e, r) => start(e, r).toggleCodeBlock().run() },
    { id: 'divider', keywords: ['hr', 'rule', 'line'], run: (e, r) => start(e, r).setHorizontalRule().run() },
    { id: 'table', keywords: ['grid', 'columns'], run: (e, r) => start(e, r).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
    { id: 'toggle', keywords: ['details', 'fold', 'collapse'], run: (e, r) => start(e, r).setDetails().run() },
    { id: 'callout', keywords: ['note', 'info', 'warning', 'highlight'], run: (e, r) => start(e, r).wrapIn('callout', { tone: 'info' }).run() },
    { id: 'tableOfContents', keywords: ['toc', 'contents', 'outline'], run: (e, r) => start(e, r).insertContent({ type: 'tableOfContents' }).run() },
    // 4.1c (decisions 352 to 354).
    { id: 'image', keywords: ['picture', 'photo', 'screenshot', 'upload'], run: (e, r, a) => (start(e, r).run(), a.image?.()), offered: (a) => a.image !== null },
    { id: 'workItem', keywords: ['embed', 'issue', 'task', 'item'], run: (e, r, a) => (start(e, r).run(), a.reference({ kind: 'embed' })), offered: (a) => a.readsItems },
    { id: 'mentionWorkItem', keywords: ['chip', 'issue', 'task', 'item', 'key'], run: (e, r, a) => (start(e, r).run(), a.reference({ kind: 'mention' })), offered: (a) => a.readsItems },
    { id: 'linkPage', keywords: ['page', 'link'], run: (e, r, a) => (start(e, r).run(), a.reference({ kind: 'page' })) },
    { id: 'mentionPerson', keywords: ['person', 'people', 'member', '@'], run: (e, r) => start(e, r).insertContent('@').run(), offered: (a) => a.readsItems },
    { id: 'createWorkItem', keywords: ['todo', 'task', 'issue', 'new'], run: createFromLine, offered: (a) => a.createItems },
];

/** The entries a query keeps, by their label or a keyword, in order. */
export function filterSlashItems(query: string, labelOf: (id: string) => string, actions?: SlashActions): SlashItem[] {
    const q = query.trim().toLowerCase();
    const offered = SLASH_ITEMS.filter((item) => !item.offered || (actions !== undefined && item.offered(actions)));
    if (!q) return offered;
    return offered.filter((item) => labelOf(item.id).toLowerCase().includes(q) || item.keywords.some((k) => k.startsWith(q)));
}

/** What the popup draws: the entries, the one chosen, and where the caret is. */
export interface SlashMenuState {
    items: SlashItem[];
    selected: number;
    rect: { left: number; top: number; bottom: number } | null;
    choose: (index: number) => void;
}

export interface SlashMenuOptions {
    labelOf: (id: string) => string;
    actions: SlashActions;
    /** Receives the menu's state as it opens, changes and closes (`null`). */
    onState: (state: SlashMenuState | null) => void;
}

export const slashMenuKey = new PluginKey('slashMenu');

export const SlashMenu = Extension.create<SlashMenuOptions>({
    name: 'slashMenu',

    addOptions() {
        return { labelOf: (id: string) => id, actions: { reference: () => undefined, readsItems: false, createItems: false, image: null }, onState: () => undefined };
    },

    addProseMirrorPlugins() {
        const options = this.options;
        let items: SlashItem[] = [];
        let selected = 0;
        let command: ((item: SlashItem) => void) | null = null;
        let rect: SlashMenuState['rect'] = null;
        const publish = () =>
            options.onState({
                items,
                selected,
                rect,
                choose: (index) => {
                    const item = items[index];
                    if (item && command) command(item);
                },
            });
        return [
            Suggestion<SlashItem, SlashItem>({
                editor: this.editor,
                pluginKey: slashMenuKey,
                char: '/',
                startOfLine: false,
                allowSpaces: false,
                // Not inside a code block: a slash there is code.
                allow: ({ state, range }) => !state.doc.resolve(range.from).parent.type.spec.code,
                items: ({ query }) => filterSlashItems(query, options.labelOf, options.actions),
                command: ({ editor, range, props }) => props.run(editor, range, options.actions),
                render: () => ({
                    onStart: (props) => {
                        items = props.items;
                        selected = 0;
                        command = props.command;
                        const r = props.clientRect?.();
                        rect = r ? { left: r.left, top: r.top, bottom: r.bottom } : null;
                        publish();
                    },
                    onUpdate: (props) => {
                        items = props.items;
                        selected = Math.min(selected, Math.max(items.length - 1, 0));
                        command = props.command;
                        const r = props.clientRect?.();
                        rect = r ? { left: r.left, top: r.top, bottom: r.bottom } : null;
                        publish();
                    },
                    onKeyDown: ({ event }) => {
                        if (event.key === 'Escape') {
                            options.onState(null);
                            return true;
                        }
                        if (items.length === 0) return false;
                        if (event.key === 'ArrowDown') {
                            selected = (selected + 1) % items.length;
                            publish();
                            return true;
                        }
                        if (event.key === 'ArrowUp') {
                            selected = (selected - 1 + items.length) % items.length;
                            publish();
                            return true;
                        }
                        if (event.key === 'Enter') {
                            const item = items[selected];
                            if (item && command) command(item);
                            return true;
                        }
                        return false;
                    },
                    onExit: () => {
                        items = [];
                        command = null;
                        options.onState(null);
                    },
                }),
            }),
        ];
    },
});
