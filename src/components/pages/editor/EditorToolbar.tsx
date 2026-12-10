'use client';

/**
 * The page editor's toolbar (sub-phase 4.1b).
 *
 * Copied from inflect-compliance `src/components/ui/RichTextEditor.tsx`
 * (its `Toolbar`, `Divider` and `FormatButton`) at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e, BUSL-1.1, licensor Inflect Ltd.
 * (ADR 0001 D1; PROVENANCE.md). Changed: the Markdown mode toggle removed
 * (Collaboration owns the content); a third heading, the code block, the
 * table, toggle and callout buttons and the callout's tone added; "Page
 * break" renamed "Divider"; the copy keys moved to `pages.editor.*`; the
 * link prompt refuses a URL outside the page schema's schemes before Tiptap
 * does; a labelled `toolbar` role. The buttons keep inflect's
 * `aria-pressed` and `aria-label`. Since 4.1c (decision 446), "Create work
 * item from selection", only when the editor passes `onCreateWorkItem`
 * (the reader edits the page and may create work items). Since 4.1d,
 * `mode="item-text"` (a comment's editor, `ItemTextEditor.tsx`) offers only
 * the item-text set's formats: no table, toggle or callout. Since 4.4c,
 * "Image", only when the editor passes `onImage` (the reader may attach
 * to the page).
 */
import { useTranslations } from 'next-intl';
import type { Editor } from '@tiptap/react';
import {
    Bold,
    Code as CodeIcon,
    Heading1,
    Heading2,
    Heading3,
    Image as ImageIcon,
    Italic,
    Link as LinkIcon,
    List,
    ListCollapse,
    ListOrdered,
    MessageSquareWarning,
    Quote,
    SeparatorHorizontal,
    SquareCode,
    SquarePlus,
    Strikethrough,
    Table as TableIcon,
} from 'lucide-react';

import { CALLOUT_TONES, isAllowedPageUri, normaliseCalloutTone } from '@/lib/pages/schema';

export function EditorToolbar({ editor, onCreateWorkItem, onImage, mode = 'page' }: { editor: Editor; onCreateWorkItem?: () => void; onImage?: () => void; mode?: 'page' | 'item-text' }) {
    const t = useTranslations('pages.editor');
    const chain = () => editor.chain().focus();
    const page = mode === 'page';
    const inCallout = page && editor.isActive('callout');
    return (
        <div role="toolbar" aria-label={t('toolbarLabel')} className="flex flex-wrap items-center gap-1 border-b border-border-default px-2 py-1.5">
            <FormatButton action={() => chain().toggleBold().run()} active={editor.isActive('bold')} icon={<Bold size={12} />} label={t('bold')} />
            <FormatButton action={() => chain().toggleItalic().run()} active={editor.isActive('italic')} icon={<Italic size={12} />} label={t('italic')} />
            <FormatButton action={() => chain().toggleStrike().run()} active={editor.isActive('strike')} icon={<Strikethrough size={12} />} label={t('strikethrough')} />
            <FormatButton action={() => chain().toggleCode().run()} active={editor.isActive('code')} icon={<CodeIcon size={12} />} label={t('inlineCode')} />
            <Divider />
            <FormatButton action={() => chain().toggleHeading({ level: 1 }).run()} active={editor.isActive('heading', { level: 1 })} icon={<Heading1 size={12} />} label={t('heading1')} />
            <FormatButton action={() => chain().toggleHeading({ level: 2 }).run()} active={editor.isActive('heading', { level: 2 })} icon={<Heading2 size={12} />} label={t('heading2')} />
            <FormatButton action={() => chain().toggleHeading({ level: 3 }).run()} active={editor.isActive('heading', { level: 3 })} icon={<Heading3 size={12} />} label={t('heading3')} />
            <Divider />
            <FormatButton action={() => chain().toggleBulletList().run()} active={editor.isActive('bulletList')} icon={<List size={12} />} label={t('bulletList')} />
            <FormatButton action={() => chain().toggleOrderedList().run()} active={editor.isActive('orderedList')} icon={<ListOrdered size={12} />} label={t('numberedList')} />
            <FormatButton action={() => chain().toggleBlockquote().run()} active={editor.isActive('blockquote')} icon={<Quote size={12} />} label={t('quote')} />
            <FormatButton action={() => chain().toggleCodeBlock().run()} active={editor.isActive('codeBlock')} icon={<SquareCode size={12} />} label={t('codeBlock')} />
            <Divider />
            <FormatButton action={() => chain().setHorizontalRule().run()} active={false} icon={<SeparatorHorizontal size={12} />} label={t('divider')} />
            {page && (
                <>
                    <FormatButton action={() => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()} active={editor.isActive('table')} icon={<TableIcon size={12} />} label={t('table')} />
                    <FormatButton action={() => chain().setDetails().run()} active={editor.isActive('details')} icon={<ListCollapse size={12} />} label={t('toggle')} />
                    <FormatButton
                        action={() => (inCallout ? chain().lift('callout').run() : chain().wrapIn('callout', { tone: 'info' }).run())}
                        active={inCallout}
                        icon={<MessageSquareWarning size={12} />}
                        label={t('callout')}
                    />
                </>
            )}
            {inCallout && (
                <label className="inline-flex items-center gap-1 text-[11px] text-content-muted">
                    <span>{t('calloutTone')}</span>
                    <select
                        className="rounded-md border border-border-subtle bg-bg-default px-1 py-0.5 text-[11px]"
                        value={normaliseCalloutTone(editor.getAttributes('callout').tone)}
                        onChange={(e) => chain().updateAttributes('callout', { tone: normaliseCalloutTone(e.target.value) }).run()}
                    >
                        {CALLOUT_TONES.map((tone) => (
                            <option key={tone} value={tone}>
                                {t(`tones.${tone}`)}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            <Divider />
            <button
                type="button"
                onClick={() => {
                    const url = window.prompt(t('linkUrlPrompt'));
                    if (!url) return;
                    if (!isAllowedPageUri(url)) {
                        window.alert(t('linkRefused'));
                        return;
                    }
                    chain().extendMarkRange('link').setLink({ href: url.trim() }).run();
                }}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-content-muted hover:bg-bg-muted hover:text-content-emphasis"
                aria-label={t('insertLink')}
                data-testid="page-editor-link"
            >
                <LinkIcon size={12} />
            </button>
            {onImage && (
                <button
                    type="button"
                    onClick={onImage}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-content-muted hover:bg-bg-muted hover:text-content-emphasis"
                    aria-label={t('insertImage')}
                    data-testid="page-editor-image"
                >
                    <ImageIcon size={12} />
                </button>
            )}
            {onCreateWorkItem && (
                <>
                    <Divider />
                    <button
                        type="button"
                        onClick={onCreateWorkItem}
                        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-content-muted hover:bg-bg-muted hover:text-content-emphasis"
                        title={t('createFromSelection')}
                    >
                        <SquarePlus size={12} aria-hidden />
                        <span>{t('createFromSelection')}</span>
                    </button>
                </>
            )}
        </div>
    );
}

function Divider() {
    return <span aria-hidden className="mx-0.5 h-3 w-px bg-border-default" />;
}

function FormatButton({ action, active, icon, label }: { action: () => void; active: boolean; icon: React.ReactNode; label: string }) {
    return (
        <button
            type="button"
            onClick={action}
            className={`inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                active ? 'bg-bg-muted text-content-emphasis' : 'text-content-muted hover:bg-bg-muted hover:text-content-emphasis'
            }`}
            aria-label={label}
            aria-pressed={active}
            title={label}
            data-active={active ? 'true' : 'false'}
        >
            {icon}
        </button>
    );
}
