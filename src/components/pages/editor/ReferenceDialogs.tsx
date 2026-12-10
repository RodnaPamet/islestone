'use client';

/**
 * The slash menu's reference dialogs (sub-phase 4.1c; decisions 352 and
 * 353): "Work item" (an embed) and "Mention work item" pick an item by key
 * or title (`WorkItemPicker`, the list's own `q`); "Link to page" picks a
 * page by title (`GET /pages/search`); "Create work item" opens the normal
 * create dialog prefilled with the line's text (or, from the toolbar's
 * "Create work item from selection", the selected text; decision 446) as
 * the title and puts the new item's chip in the text's place. Each inserts a node holding the id alone.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import type { Editor } from '@tiptap/react';

import { SettingsFormModal } from '@/components/settings/SettingsFormModal';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { NewWorkItemModal } from '@/components/work-items/NewWorkItemModal';
import { WorkItemPicker } from '@/components/work-items/WorkItemPicker';

import { usePageSearch } from '../use-pages';

/** What the slash menu asked for; `create` carries the text it turns into an item and where it stands. */
export type ReferenceRequest = { kind: 'embed' } | { kind: 'mention' } | { kind: 'page' } | { kind: 'create'; title: string; from: number; to: number };

export function ReferenceDialogs({ editor, request, onClose }: { editor: Editor; request: ReferenceRequest | null; onClose: () => void }) {
    const t = useTranslations('pages.editor.refs');
    const [item, setItem] = useState<{ id: string; label: string } | null>(null);
    const [page, setPage] = useState<ComboboxOption | null>(null);
    const [search, setSearch] = useState('');
    const found = usePageSearch(request?.kind === 'page' ? search : '').data?.pages;
    const pageOptions: ComboboxOption[] = (found ?? []).map((p) => ({ value: p.id, label: p.title }));

    const close = () => {
        setItem(null);
        setPage(null);
        setSearch('');
        onClose();
    };

    if (request?.kind === 'create') {
        return (
            <NewWorkItemModal
                open
                onOpenChange={(open) => !open && close()}
                initial={{ title: request.title }}
                onCreated={(created) => {
                    const { doc } = editor.state;
                    const from = Math.min(request.from, doc.content.size);
                    const to = Math.min(Math.max(request.to, from), doc.content.size);
                    editor.chain().focus().insertContentAt({ from, to }, { type: 'workItemMention', attrs: { id: created.id } }).run();
                    close();
                }}
            />
        );
    }

    const itemKind = request?.kind === 'embed' || request?.kind === 'mention' ? request.kind : null;
    return (
        <>
            <SettingsFormModal
                open={itemKind !== null}
                onOpenChange={(open) => !open && close()}
                title={itemKind === 'embed' ? t('embedTitle') : t('mentionTitle')}
                submitLabel={t('insert')}
                submitDisabled={!item}
                onSubmit={async () => {
                    if (!item) return t('pickItem');
                    const node = itemKind === 'embed' ? { type: 'workItemEmbed', attrs: { id: item.id } } : [{ type: 'workItemMention', attrs: { id: item.id } }, { type: 'text', text: ' ' }];
                    editor.chain().focus().insertContent(node).run();
                    setItem(null);
                    onClose();
                    return null;
                }}
            >
                <FormField label={t('item')}>
                    <WorkItemPicker id="page-ref-item-input" value={item} onChange={setItem} label={t('item')} />
                </FormField>
            </SettingsFormModal>
            <SettingsFormModal
                open={request?.kind === 'page'}
                onOpenChange={(open) => !open && close()}
                title={t('pageTitle')}
                submitLabel={t('insert')}
                submitDisabled={!page}
                onSubmit={async () => {
                    if (!page) return t('pickPage');
                    editor.chain().focus().insertContent([{ type: 'pageLink', attrs: { id: page.value } }, { type: 'text', text: ' ' }]).run();
                    setPage(null);
                    setSearch('');
                    onClose();
                    return null;
                }}
            >
                <FormField label={t('page')}>
                    <Combobox id="page-ref-page-input" selected={page} setSelected={setPage} options={pageOptions} onSearchChange={setSearch} shouldFilter={false} caret />
                </FormField>
            </SettingsFormModal>
        </>
    );
}
