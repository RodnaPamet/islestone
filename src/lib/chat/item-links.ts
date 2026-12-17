/**
 * Which links Islestone previews in Slack (sub-phase 5.4a; decision 708; the
 * map's "Item previews", "Which links", and rule 16).
 *
 * A URL on the deployment's own origin (`NEXT_PUBLIC_APP_URL`: the same
 * scheme, host and port) whose path is a work item's page,
 * `/t/<slug>/work-items/<key>`, with nothing after the key but an optional
 * query or fragment. Pages, canvases and every other route are not
 * previewed. The slug must be the connection's workspace's: a link to
 * another workspace previews nothing (checked by the caller, which knows the
 * workspace). Pure; client-safe. Written fresh for Islestone.
 */
const PATH = /^\/t\/([a-z0-9-]{1,80})\/work-items\/([A-Za-z][A-Za-z0-9]{1,9}-[0-9]{1,10})\/?$/;

export interface PreviewableItemLink {
    url: string;
    tenantSlug: string;
    key: string;
}

/** The item a URL names, when it is a work item's page on `appOrigin`; null otherwise. */
export function previewableItemLink(raw: string, appOrigin: string | null | undefined): PreviewableItemLink | null {
    if (!appOrigin) return null;
    let url: URL;
    let origin: URL;
    try {
        url = new URL(raw);
        origin = new URL(appOrigin);
    } catch {
        return null;
    }
    if (url.username || url.password) return null;
    if (url.origin !== origin.origin) return null;
    const m = PATH.exec(url.pathname);
    if (!m) return null;
    return { url: raw, tenantSlug: m[1]!, key: m[2]!.toUpperCase() };
}

/** At most this many links of one message are previewed (Slack sends up to twenty). */
export const PREVIEW_LINKS_MAX = 5;
