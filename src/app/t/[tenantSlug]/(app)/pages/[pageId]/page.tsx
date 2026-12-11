import { getTranslations } from 'next-intl/server';

import { PageDocumentLinks } from '@/components/pages/PageDocumentLinks';
import { PageView } from '@/components/pages/PageView';
import { canvasStarterOf } from '@/lib/pages/types';
import { pagePageContext } from '@/lib/server/page-pages.server';

/**
 * A page (sub-phase 4.1a): its breadcrumb, header and subpages, in either
 * kind of tree (the URL names the page alone, so a move keeps it). An
 * unknown, deleted or invisible page is a 404. For a reader of work items the
 * view configuration is handed to the editor, which loads it with its own
 * chunk, so "Create work item" opens the create dialog (4.1c; decision 481).
 * A text page's header also links to its versions, its Markdown export and
 * its print view (4.1e), rendered here so they add no client code; a
 * canvas's to its versions (4.2d). A canvas is handed what it offers
 * (`canvasAffordances`: its work-item acts, 4.2c; Tidy up and export, 4.2d),
 * and an electrical design canvas whether it shows its tools (4.6a, the
 * workspace's setting) and, with them, its print view's link (4.6d). `?starter=solar-sld` (4.6a, decision 412), set by
 * "New canvas" after it made an empty electrical design canvas, asks the
 * person's editor to draw the "Solar single-line diagram" on it.
 */
export default async function PagePage({
    params,
    searchParams,
}: {
    params: Promise<{ tenantSlug: string; pageId: string }>;
    searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
    const { tenantSlug, pageId } = await params;
    const query = await searchParams;
    const t = await getTranslations('pages');
    const { detail, trees, work, canvas, electrical } = await pagePageContext(tenantSlug, decodeURIComponent(pageId), t('workspaceTitle'));
    const isCanvas = detail.page.kind === 'CANVAS';
    const documentLinks = <PageDocumentLinks tenantSlug={tenantSlug} pageId={detail.page.id} canvas={isCanvas} printable={!isCanvas || electrical} />;
    return <PageView initialDetail={detail} trees={trees} work={work ? { createItems: work.createItems, config: work.config } : null} canvas={canvas} electrical={electrical} starter={canvasStarterOf(query.starter)} documentLinks={documentLinks} />;
}
