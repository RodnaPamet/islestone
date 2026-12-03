/**
 * The editor's reference inputs (sub-phase 4.1c; docs/pages.md, "Mentions,
 * embeds and links"; owner decisions 353 and 354), written in-house:
 *
 *   - `PersonSuggestion`: `@` opens the people a mention may name (the
 *     pickers' roster, `GET /users/assignable`), filtered as the person types,
 *     on `@tiptap/suggestion` as the slash menu is; choosing one inserts a
 *     `personMention` node holding the person's id.
 *   - `WorkItemKeyChips`: a known key typed before a space (`ISL-123 `,
 *     decision 131's grammar through `keyBeforeCaret`) turns into a
 *     `workItemMention` chip once the server resolves the key
 *     (`GET /work-items/by-key/:key`); a key the reader cannot see stays text.
 *
 * Keys are the editor's own (the suggestion plugin's `onKeyDown`), never a
 * window listener; the popups are drawn by React from the state handed to
 * `onState`, so these extensions stay free of React.
 *
 * Written fresh for Islestone.
 */
import { Extension } from '@tiptap/react';
import Suggestion from '@tiptap/suggestion';
import { Plugin, PluginKey } from '@tiptap/pm/state';

import { keyBeforeCaret } from '@/app-layer/domain/mention';

/** One person the `@` popup offers. */
export interface PersonOption {
    id: string;
    label: string;
}

/** What the `@` popup draws. */
export interface PersonPickState {
    items: PersonOption[];
    selected: number;
    rect: { left: number; top: number; bottom: number } | null;
    choose: (index: number) => void;
}

export interface PersonSuggestionOptions {
    find: (query: string) => PersonOption[];
    onState: (state: PersonPickState | null) => void;
}

export const personSuggestionKey = new PluginKey('personSuggestion');

export const PersonSuggestion = Extension.create<PersonSuggestionOptions>({
    name: 'personSuggestion',

    addOptions() {
        return { find: () => [], onState: () => undefined };
    },

    addProseMirrorPlugins() {
        const options = this.options;
        let items: PersonOption[] = [];
        let selected = 0;
        let command: ((item: PersonOption) => void) | null = null;
        let rect: PersonPickState['rect'] = null;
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
        const take = (props: { items: PersonOption[]; command: (item: PersonOption) => void; clientRect?: (() => DOMRect | null) | null }) => {
            items = props.items;
            selected = Math.min(selected, Math.max(items.length - 1, 0));
            command = props.command;
            const r = props.clientRect?.();
            rect = r ? { left: r.left, top: r.top, bottom: r.bottom } : null;
            publish();
        };
        return [
            Suggestion<PersonOption, PersonOption>({
                editor: this.editor,
                pluginKey: personSuggestionKey,
                char: '@',
                allowSpaces: true,
                allow: ({ state, range }) => !state.doc.resolve(range.from).parent.type.spec.code,
                items: ({ query }) => options.find(query),
                command: ({ editor, range, props }) =>
                    editor
                        .chain()
                        .focus()
                        .insertContentAt(range, [{ type: 'personMention', attrs: { id: props.id } }, { type: 'text', text: ' ' }])
                        .run(),
                render: () => ({
                    onStart: (props) => {
                        selected = 0;
                        take(props);
                    },
                    onUpdate: (props) => take(props),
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
                        if (event.key === 'Enter' || event.key === 'Tab') {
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

export interface WorkItemKeyChipsOptions {
    /** The item a key names for the reader, or `null` (unknown or not visible). */
    resolve: (key: string) => Promise<string | null>;
}

export const WorkItemKeyChips = Extension.create<WorkItemKeyChipsOptions>({
    name: 'workItemKeyChips',

    addOptions() {
        return { resolve: async () => null };
    },

    addProseMirrorPlugins() {
        const editor = this.editor;
        const options = this.options;
        return [
            new Plugin({
                key: new PluginKey('workItemKeyChips'),
                props: {
                    handleTextInput: (view, from, _to, text) => {
                        if (text !== ' ') return false;
                        const $from = view.state.doc.resolve(from);
                        if ($from.parent.type.spec.code) return false;
                        const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 24), $from.parentOffset, undefined, '￼');
                        const key = keyBeforeCaret(before);
                        if (!key) return false;
                        const start = from - key.length;
                        void options.resolve(key).then((id) => {
                            if (!id || editor.isDestroyed || !editor.isEditable) return;
                            // Only while the key is still there, as typed: a later edit wins.
                            const { doc } = editor.state;
                            if (start < 0 || start + key.length > doc.content.size || doc.textBetween(start, start + key.length) !== key) return;
                            editor.chain().insertContentAt({ from: start, to: start + key.length }, { type: 'workItemMention', attrs: { id } }).run();
                        });
                        return false;
                    },
                },
            }),
        ];
    },
});
