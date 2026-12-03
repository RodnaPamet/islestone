import { getTranslations } from 'next-intl/server';

import { PageDocument } from '@/components/pages/versions/PageDocument';
import { PrintPageButton } from '@/components/pages/versions/PrintPageButton';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { pagePrintContext } from '@/lib/server/page-pages.server';

/**
 * A page's print view (sub-phase 4.1e; docs/pages.md, "Export and print";
 * owner decision 365): its title and its stored content as sanitised HTML
 * (`pageToHtml` through `sanitizeRichTextHtml` on the server, the three added
 * blocks written without widening it), which the browser prints or saves as
 * PDF. Opening it is audited `PAGE_EXPORTED` (format `print`). A page the
 * caller cannot read is a 404.
 */
export default async function PagePrintPage({ params }: { params: Promise<{ tenantSlug: string; pageId: string }> }) {
    const { tenantSlug, pageId } = await params;
    const t = await getTranslations('pages.print');
    const page = await pagePrintContext(tenantSlug, decodeURIComponent(pageId));
    return (
        <main className="h-full overflow-auto bg-bg-default print:h-auto print:overflow-visible">
            <article className="mx-auto max-w-3xl space-y-default px-6 py-8 print:max-w-none print:p-0">
                <header className="space-y-tight border-b border-border-subtle pb-4">
                    <div className="flex items-start justify-between gap-default">
                        <h1 className="text-2xl font-semibold text-content-emphasis" data-testid="page-print-title">
                            {page.title}
                        </h1>
                        <PrintPageButton label={t('print')} />
                    </div>
                    {page.contentUpdatedAt && <p className="text-xs text-content-muted">{t('storedAt', { when: formatDateTime(page.contentUpdatedAt) })}</p>}
                </header>
                {page.html.length > 0 ? <PageDocument html={page.html} data-testid="page-print-content" /> : <p className="text-sm text-content-muted">{t('empty')}</p>}
            </article>
        </main>
    );
}
