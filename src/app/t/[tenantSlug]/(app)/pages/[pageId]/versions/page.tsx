import { PageVersionsView } from '@/components/pages/versions/PageVersionsView';
import { pageVersionsPageContext } from '@/lib/server/page-pages.server';

/**
 * A page's versions (sub-phase 4.1e; docs/pages.md, "Versions"): the list,
 * a version's content, save, restore and compare. A subpage of the page; a
 * canvas, or a page the caller cannot read, is a 404.
 */
export default async function PageVersionsPage({ params }: { params: Promise<{ tenantSlug: string; pageId: string }> }) {
    const { tenantSlug, pageId } = await params;
    const initial = await pageVersionsPageContext(tenantSlug, decodeURIComponent(pageId));
    return <PageVersionsView initial={initial} />;
}
