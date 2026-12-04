'use client';

/**
 * `RichText` — an item-text document rendered to React elements (sub-phase
 * 4.1d; docs/pages.md, "Comments"; docs/porting/maps/4.1.md, "Rich text in
 * work items: Validation and sanitisation"; owner decisions 340, 356 and
 * 368).
 *
 * The static renderer (`@tiptap/static-renderer`'s JSON-to-React renderer,
 * MIT) walks the stored document with one mapping per node and mark of the
 * item-text set (`src/lib/pages/item-text.ts`); a node or mark it does not
 * know renders nothing of itself (its text is dropped with it), never through
 * `dangerouslySetInnerHTML`. A link renders only when its target passes the
 * page schemes again (`isAllowedPageUri`), opening in a new tab with a safe
 * `rel`; otherwise its text shows unlinked. A person mention is a chip only
 * for a person the comment has a recorded mention row for (`mentions`, the
 * rows are the authority, as 2.7d's are), else plain text: the person's
 * current name from `people`, or "@Unknown person".
 *
 * A work-item key in a text node (`ISL-123`) links to its item at display
 * time when the caller passes `keyLinks` (decision 131, 4.1g: a work item's
 * description and comments): only a key whose prefix the reader knows, never
 * inside a link or inline code; nothing is stored for it.
 *
 * Client-safe: no Tiptap editor, no ProseMirror. Written fresh for Islestone.
 */
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { renderJSONContentToReactElement } from '@tiptap/static-renderer/json/react';

import { segmentKeys } from '@/app-layer/domain/mention';

import { isAllowedPageUri } from '@/lib/pages/link-uri';
import type { ItemTextDocument, ItemTextMark, ItemTextNode } from '@/lib/pages/item-text';

/** How keys in text link (decision 131): which prefixes the reader knows, and a key's page. */
export interface RichTextKeyLinks {
    isKnownPrefix: (prefix: string) => boolean;
    href: (key: string) => string;
}

interface MentionData {
    people: ReadonlyMap<string, string>;
    recorded: ReadonlySet<string>;
    keyLinks: RichTextKeyLinks | null;
}

const MentionContext = createContext<MentionData>({ people: new Map(), recorded: new Set(), keyLinks: null });

/** A text node: its text, with known keys linked unless it is a link's or code's text. */
function TextNode({ node }: NodeProps) {
    const data = useContext(MentionContext);
    const text = node.text ?? '';
    const marked = (node.marks ?? []).some((m) => m.type === 'link' || m.type === 'code');
    if (!data.keyLinks || marked) return <>{text}</>;
    const links = data.keyLinks;
    return (
        <>
            {segmentKeys(text, links.isKnownPrefix).map((s, i) =>
                s.kind === 'text' ? (
                    <span key={i}>{s.text}</span>
                ) : (
                    <NextLink key={i} href={links.href(s.key)} className="font-medium text-content-info underline-offset-2 hover:underline" data-item-key={s.key}>
                        {s.key}
                    </NextLink>
                ),
            )}
        </>
    );
}

type NodeProps = { node: ItemTextNode; children?: ReactNode };
type MarkProps = { mark: ItemTextMark; children?: ReactNode };

function PersonMentionChip({ node }: NodeProps) {
    const t = useTranslations('pages.editor.refs');
    const data = useContext(MentionContext);
    const id = typeof node.attrs?.id === 'string' ? node.attrs.id : '';
    const name = data.people.get(id);
    const chip = name !== undefined && data.recorded.has(id);
    return (
        <span className={chip ? 'page-ref page-ref-person' : name ? undefined : 'text-content-muted'} data-person-mention="" data-recorded={chip ? 'true' : 'false'} data-id={id}>
            {name ? `@${name}` : `@${t('unknownPerson')}`}
        </span>
    );
}

function headingLevel(node: ItemTextNode): 1 | 2 | 3 {
    const level = node.attrs?.level;
    return level === 1 || level === 2 ? level : 3;
}

const nodeMapping: Record<string, (props: NodeProps) => ReactNode> = {
    doc: ({ children }) => <>{children}</>,
    paragraph: ({ children }) => <p>{children}</p>,
    heading: ({ node, children }) => {
        // Inside a comment a heading reads one level below the panel's own headings.
        const level = headingLevel(node);
        if (level === 1) return <h4 className="font-semibold">{children}</h4>;
        if (level === 2) return <h5 className="font-semibold">{children}</h5>;
        return <h6 className="font-semibold">{children}</h6>;
    },
    blockquote: ({ children }) => <blockquote>{children}</blockquote>,
    bulletList: ({ children }) => <ul>{children}</ul>,
    orderedList: ({ node, children }) => {
        const start = node.attrs?.start;
        return <ol start={typeof start === 'number' && Number.isInteger(start) && start > 0 ? start : undefined}>{children}</ol>;
    },
    listItem: ({ children }) => <li>{children}</li>,
    codeBlock: ({ children }) => (
        <pre>
            <code>{children}</code>
        </pre>
    ),
    horizontalRule: () => <hr />,
    hardBreak: () => <br />,
    text: TextNode,
    personMention: PersonMentionChip,
};

const markMapping: Record<string, (props: MarkProps) => ReactNode> = {
    bold: ({ children }) => <strong>{children}</strong>,
    italic: ({ children }) => <em>{children}</em>,
    strike: ({ children }) => <s>{children}</s>,
    code: ({ children }) => <code>{children}</code>,
    link: ({ mark, children }) => {
        const href = mark.attrs?.href;
        if (typeof href !== 'string' || !isAllowedPageUri(href)) return <>{children}</>;
        return (
            <a href={href.trim()} target="_blank" rel="noopener noreferrer nofollow">
                {children}
            </a>
        );
    },
};

/** Nodes and marks outside the item-text set render nothing of themselves. */
const unhandledNode = () => null;
const unhandledMark = ({ children }: MarkProps) => <>{children}</>;

const render = renderJSONContentToReactElement({
    nodeMapping: nodeMapping as never,
    markMapping: markMapping as never,
    unhandledNode: unhandledNode as never,
    unhandledMark: unhandledMark as never,
});

export interface RichTextProps {
    document: ItemTextDocument;
    /** The people with a recorded mention row in this text: only they are chips. */
    mentions: readonly string[];
    /** The roster's names by user id. */
    people: ReadonlyMap<string, string>;
    /** Link work-item keys in the text (decision 131); omitted, keys stay text. */
    keyLinks?: RichTextKeyLinks;
    className?: string;
}

export function RichText({ document, mentions, people, keyLinks, className }: RichTextProps) {
    const value = useMemo(() => ({ people, recorded: new Set(mentions), keyLinks: keyLinks ?? null }), [mentions, people, keyLinks]);
    const content = useMemo(() => (document && document.type === 'doc' && Array.isArray(document.content) ? render({ content: document }) : null), [document]);
    return (
        <MentionContext.Provider value={value}>
            <div className={['page-rich-text', className].filter(Boolean).join(' ')} data-testid="rich-text">
                {content}
            </div>
        </MentionContext.Provider>
    );
}
