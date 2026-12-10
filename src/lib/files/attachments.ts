/**
 * Attachments' client-safe shapes and rules (sub-phase 4.4b;
 * docs/porting/maps/4.4.md, "Attachments on items, comments and pages",
 * "Downloads and previews"; ADR 0017; owner decisions 456, 458 to 461).
 * Read by the routes' answers, the attachments section, the comments panel
 * and the list's row; nothing here reads the server.
 *
 * Written fresh for Islestone.
 */

/** At most this many attachments on one parent (409 `TOO_MANY_ATTACHMENTS`); the list reads are bounded by it. */
export const ATTACHMENTS_PER_PARENT = 200;

/** At most this many uploads one comment binds when it is posted. */
export const COMMENT_UPLOADS_MAX = 20;

/** tus chunks: under Caddy's 10 MB body limit, which stays. */
export const UPLOAD_CHUNK_BYTES = 5 * 1024 * 1024;

/** Uppy's waits before each retry of a failed chunk (milliseconds). */
export const UPLOAD_RETRY_DELAYS_MS = [0, 1_000, 3_000, 5_000] as const;

/** The detected types that have a preview (rule 3): every other type is downloaded only. */
export const PREVIEW_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'] as const;

/** The images a thumbnail and a stripped preview copy are made of (decision 458): PDFs are drawn in the browser. */
export const THUMBNAIL_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

export type PreviewKind = 'image' | 'pdf';

/** How a stored, detected type is previewed, or `null`: download only. */
export function previewKindOf(contentType: string | null | undefined): PreviewKind | null {
    if (!contentType) return null;
    if (contentType === 'application/pdf') return 'pdf';
    return (THUMBNAIL_CONTENT_TYPES as readonly string[]).includes(contentType) ? 'image' : null;
}

/**
 * What a viewer sees of a file: `checking` while the malware check runs,
 * `available` once it is clean (or allowed), `held` when it was quarantined or
 * could not be checked (no bytes are ever served).
 */
export type AttachmentState = 'checking' | 'available' | 'held';

/** One attachment as the routes answer it: never a storage key, a hash or a URL to the store. */
export interface AttachmentData {
    id: string;
    fileName: string;
    byteCount: number;
    /** The detected type, once checked; `null` while checking. */
    contentType: string | null;
    state: AttachmentState;
    /** `quarantined` or `unchecked` for a held file, so the panel says which. */
    held: 'quarantined' | 'unchecked' | null;
    preview: PreviewKind | null;
    /** A thumbnail exists (an available image the thumbnail job reached). */
    thumbnail: boolean;
    imageWidth: number | null;
    imageHeight: number | null;
    createdAt: string;
    createdBy: { id: string; name: string | null } | null;
    /** The comment it belongs to; `null`: the item's own. */
    commentId: string | null;
    /** The caller may remove it (asked on the server). */
    removable: boolean;
}

export interface WorkItemAttachmentsData {
    attachments: AttachmentData[];
    /**
     * What the caller may do here, asked on the server: attach to the item
     * (`work_items.edit`), and attach while writing a comment
     * (`work_items.comment`); both false while the workspace's attachments are
     * off, no store is configured or the project is archived.
     */
    viewer: { attach: boolean; attachToComment: boolean };
}

/** `as` of the read route. */
export type FileReadAs = 'download' | 'preview' | 'thumbnail';

/** The read route's path for an attachment, relative to the workspace's API (`useTenantApiUrl`). */
export function fileReadPath(attachmentId: string, as: FileReadAs): string {
    return `/files/${encodeURIComponent(attachmentId)}?as=${as}`;
}
