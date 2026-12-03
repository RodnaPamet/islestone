/**
 * A page's path in the app (sub-phase 4.1c): one page view serves both trees
 * (`/t/<slug>/pages/<id>`), so a bell, an email and a chip link the same way.
 * Client-safe. Written fresh for Islestone.
 */

/** `/pages/<id>`, relative to a workspace (`useTenantHref`). */
export function pagePath(pageId: string): string {
    return `/pages/${encodeURIComponent(pageId)}`;
}

/** `/t/<slug>/pages/<id>`. */
export function tenantPagePath(tenantSlug: string, pageId: string): string {
    return `/t/${tenantSlug}${pagePath(pageId)}`;
}
