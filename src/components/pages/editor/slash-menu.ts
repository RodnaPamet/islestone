/**
 * The slash menu (sub-phase 4.1b; docs/pages.md, "The editor"; ADR 0006
 * "Slash menu"; owner decisions 351 and 352): `/` at a line's start or after
 * a space opens a filtered list of blocks, written in-house on
 * `@tiptap/suggestion` (MIT). Nothing is copied from Tiptap's examples or
 * templates.
 *
 * The list is the page blocks of decision 351. The work-item, mention, page
 * link and "Create work item" entries arrive with 4.1c. There is no
 * checkbox-list entry: tracked work is a work item (decision 352).
 *
 * The keys are the editor's own (`onKeyDown` from the suggestion plugin),
 * never a window listener. The popup is drawn by React from the state this
 * extension hands to `onState`, so the extension stays free of React.
 *
 * Written fresh for Islestone.
 */
import { Extension, type Editor, type Range } from '@tiptap/react';
import Suggestion from '@tiptap/suggestion';
import { PluginKey } from '@tiptap/pm/state';

/** One entry: its copy key under `pages.editor.slash`, extra words to find it by, and what it does. */
export interface SlashItem {
    id: string;
    keywords: readonly string[];
    run: (editor: Editor, range: Range) => void;
}

const start = (editor: Editor, range: Range) => editor.chain().focus().deleteRange(range);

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
];

/** The entries a query keeps, by their label or a keyword, in order. */
export function filterSlashItems(query: string, labelOf: (id: string) => string): SlashItem[] {
    const q = query.trim().toLowerCase();
    if (!q) return [...SLASH_ITEMS];
    return SLASH_ITEMS.filter((item) => labelOf(item.id).toLowerCase().includes(q) || item.keywords.some((k) => k.startsWith(q)));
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
    /** Receives the menu's state as it opens, changes and closes (`null`). */
    onState: (state: SlashMenuState | null) => void;
}

export const slashMenuKey = new PluginKey('slashMenu');

export const SlashMenu = Extension.create<SlashMenuOptions>({
    name: 'slashMenu',

    addOptions() {
        return { labelOf: (id: string) => id, onState: () => undefined };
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
                items: ({ query }) => filterSlashItems(query, options.labelOf),
                command: ({ editor, range, props }) => props.run(editor, range),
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
