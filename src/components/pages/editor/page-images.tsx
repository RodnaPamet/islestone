'use client';

/**
 * Images in a page's text (sub-phase 4.4c; decision 457;
 * docs/porting/maps/4.4.md, "Attachments on items, comments and pages";
 * `docs/pages.md`, "Images"; ADR 0005 §6.7).
 *
 * An image node holds an attachment's id and nothing else. This module is
 * what the editor adds to it:
 *
 *   - `PageImageView`, the node's view: the page's embedded files are read
 *     once for the page (`usePageAttachments`), and the node draws its own
 *     from the preview route, "Checking…" until the file is available and its
 *     preview copy made, the held wording when the check held it, and "not
 *     available" for an id the page does not hold. The picture's alternative
 *     text is the file's name; nothing of it is stored in the document.
 *   - `PageImageFiles`, the drop and paste of image files
 *     (`@tiptap/extension-file-handler`): each file is uploaded as an
 *     `EMBEDDED` attachment of the page through the page's own tus route, and
 *     the node is inserted with the id the finished upload named. Only PNG,
 *     JPEG, GIF and WebP are taken; anything else is left to the browser.
 *   - `usePageImageUpload`, the same path for the toolbar's and the slash
 *     menu's "Image" (a file picker).
 *
 * Offered only where the server said the caller may attach to the page
 * (`viewer.attach`). Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { createContext, useCallback, useContext, useMemo, useRef, type ReactNode } from 'react';
import FileHandler from '@tiptap/extension-file-handler';
import { NodeViewWrapper, type Editor, type NodeViewProps } from '@tiptap/react';

import { useToast } from '@/components/ui/hooks';
import { uploadEmbeddedImage } from '@/components/work-items/data/upload-embedded-image';
import { refusalOf } from '@/components/work-items/data/use-uploads';
import { EMBEDDED_IMAGE_CONTENT_TYPES, pageFileReadPath, type AttachmentData } from '@/lib/files/attachments';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { embeddedImageReady, usePageAttachments } from '../use-page-attachments';

interface PageImages {
    pageId: string;
    /** The page's embedded files by id; `null` until the read answers. */
    files: ReadonlyMap<string, AttachmentData> | null;
}

const PageImagesContext = createContext<PageImages | null>(null);

/** The page's embedded files, for every image node below. */
export function PageImagesProvider({ pageId, children }: { pageId: string; children: ReactNode }) {
    const { data } = usePageAttachments(pageId);
    const value = useMemo<PageImages>(() => ({ pageId, files: data ? new Map(data.embedded.map((a) => [a.id, a])) : null }), [pageId, data]);
    return <PageImagesContext.Provider value={value}>{children}</PageImagesContext.Provider>;
}

/** How one image stands for its reader. */
export type PageImageState = 'loading' | 'missing' | 'checking' | 'held' | 'ready';

export function pageImageStateOf(files: ReadonlyMap<string, AttachmentData> | null, id: string | null): PageImageState {
    if (files === null) return 'loading';
    const file = id ? files.get(id) : undefined;
    if (!file) return 'missing';
    if (file.state === 'held') return 'held';
    return embeddedImageReady(file) ? 'ready' : file.state === 'available' && file.preview !== 'image' ? 'missing' : 'checking';
}

/** One image, read-only: shared by the editor's node view and the static renderer. */
export function PageImageFigure({ pageId, attachmentId, files }: { pageId: string; attachmentId: string | null; files: ReadonlyMap<string, AttachmentData> | null }) {
    const tImage = useTranslations('pages.editor.image');
    const apiUrl = useTenantApiUrl();
    const state = pageImageStateOf(files, attachmentId);
    const file = attachmentId ? files?.get(attachmentId) : undefined;
    if (state === 'ready' && attachmentId && file) {
        return (
            // eslint-disable-next-line @next/next/no-img-element -- a same-origin stream behind the session; next/image's optimiser would fetch it without one
            <img
                src={apiUrl(pageFileReadPath(pageId, attachmentId, 'preview'))}
                alt={file.fileName}
                width={file.imageWidth ?? undefined}
                height={file.imageHeight ?? undefined}
                className="page-image"
                loading="lazy"
                draggable={false}
            />
        );
    }
    return (
        <span className="page-image-note" role="status" data-state={state}>
            {state === 'held' ? tImage('held') : state === 'missing' ? tImage('missing') : tImage('checking')}
        </span>
    );
}

export function PageImageView({ node, selected }: NodeViewProps) {
    const images = useContext(PageImagesContext);
    const raw = (node.attrs as { attachmentId?: unknown }).attachmentId;
    const attachmentId = typeof raw === 'string' ? raw : null;
    return (
        <NodeViewWrapper as="figure" data-page-image="" data-attachment-id={attachmentId ?? ''} data-selected={selected ? 'true' : 'false'} contentEditable={false}>
            {images ? <PageImageFigure pageId={images.pageId} attachmentId={attachmentId} files={images.files} /> : null}
        </NodeViewWrapper>
    );
}

const TAKEN = new Set<string>(EMBEDDED_IMAGE_CONTENT_TYPES);

/** What the drop and paste handler reads when it runs: where to upload and whether the caller may. */
export interface PageImageUploads {
    /** Upload the files and insert a node for each at `pos` (or at the selection). */
    place: (editor: Editor, files: readonly File[], pos?: number) => void;
}

/** The drop and paste of image files; `uploads()` is read when a file arrives, never during a render. */
export function pageImageFiles(uploads: () => PageImageUploads | null) {
    return FileHandler.configure({
        allowedMimeTypes: [...EMBEDDED_IMAGE_CONTENT_TYPES],
        // Files only: a paste that also carries HTML keeps its text (the image's bytes are the files').
        consumePasteEvent: false,
        onDrop: (editor, files, pos) => uploads()?.place(editor, files, pos),
        onPaste: (editor, files) => uploads()?.place(editor, files),
    });
}

/** Upload image files into the page and insert each where asked; `null` while the caller may not attach here. */
export function usePageImageUploads(pageId: string | null, mayAttach: boolean): PageImageUploads | null {
    const tUpload = useTranslations('pages.editor.image');
    const tFiles = useTranslations('workItems.attachments');
    const apiUrl = useTenantApiUrl();
    const toast = useToast();
    const { mutate } = usePageAttachments(pageId);
    const place = useCallback(
        (editor: Editor, files: readonly File[], pos?: number) => {
            if (!pageId) return;
            const images = files.filter((f) => TAKEN.has(f.type));
            if (images.length < files.length) toast.error(tUpload('typeRefused'));
            let at = pos;
            for (const file of images) {
                const where = at;
                void uploadEmbeddedImage(apiUrl, pageId, file)
                    .then((attachmentId) => {
                        if (editor.isDestroyed) return;
                        const node = { type: 'image', attrs: { attachmentId } };
                        if (where === undefined) editor.chain().focus().insertContent(node).run();
                        else editor.chain().insertContentAt(Math.min(where, editor.state.doc.content.size), node).run();
                        void mutate();
                    })
                    .catch((err: unknown) => {
                        const refusal = refusalOf(err);
                        toast.error(
                            refusal?.status === 413 || refusal?.code === 'FILE_TOO_LARGE'
                                ? tFiles('tooLarge')
                                : refusal?.code === 'FILE_LIMIT_REACHED'
                                  ? tFiles('workspaceFull')
                                  : refusal?.code === 'TOO_MANY_ATTACHMENTS'
                                    ? tUpload('tooMany')
                                    : refusal?.status === 503
                                      ? tFiles('unavailable')
                                      : (refusal?.message ?? tUpload('uploadFailed')),
                        );
                    });
                at = undefined;
            }
        },
        [apiUrl, mutate, pageId, tFiles, tUpload, toast],
    );
    return useMemo(() => (pageId && mayAttach ? { place } : null), [mayAttach, pageId, place]);
}

/** A hidden file input for "Image": `open()` asks for files, `input` is rendered once by the editor. */
export function usePageImagePicker(editor: Editor | null, uploads: PageImageUploads | null) {
    const tPick = useTranslations('pages.editor.image');
    const ref = useRef<HTMLInputElement>(null);
    const input = uploads ? (
        <input
            ref={ref}
            type="file"
            accept={EMBEDDED_IMAGE_CONTENT_TYPES.join(',')}
            multiple
            className="sr-only"
            tabIndex={-1}
            aria-label={tPick('choose')}
            data-testid="page-image-input"
            onChange={(e) => {
                const chosen = Array.from(e.target.files ?? []);
                e.target.value = '';
                if (editor && chosen.length > 0) uploads.place(editor, chosen);
            }}
        />
    ) : null;
    return { input, open: uploads ? () => ref.current?.click() : null };
}
