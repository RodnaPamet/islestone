import { getTranslations } from 'next-intl/server';

import { PageView } from '@/components/pages/PageView';
import { WorkConfigProvider } from '@/components/work-items/data/use-work-config';
import { pagePageContext } from '@/lib/server/page-pages.server';

/**
 * A page (sub-phase 4.1a): its breadcrumb, header and subpages, in either
 * kind of tree (the URL names the page alone, so a move keeps it). An
 * unknown, deleted or invisible page is a 404. For a reader of work items the
 * view configuration wraps it, so "Create work item" opens the create dialog
 * (4.1c).
 */
export default async function PagePage({ params }: { params: Promise<{ tenantSlug: string; pageId: string }> }) {
    const { tenantSlug, pageId } = await params;
    const t = await getTranslations('pages');
    const { detail, trees, work } = await pagePageContext(tenantSlug, decodeURIComponent(pageId), t('workspaceTitle'));
    if (!work) return <PageView initialDetail={detail} trees={trees} work={null} />;
    return (
        <WorkConfigProvider config={work.config}>
            <PageView initialDetail={detail} trees={trees} work={{ createItems: work.createItems }} />
        </WorkConfigProvider>
    );
}
