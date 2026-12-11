/**
 * A text page's header links to its versions, its Markdown export and its
 * print view (sub-phase 4.1e; docs/pages.md, "Versions" and "Export and
 * print"; owner decision 365). A server component: the page's route renders
 * it and hands it to `PageView` as a slot, so the links add no JavaScript to
 * the page's first load (the versions page, the export and the print view
 * load nothing until followed). Every reader of the page may follow all
 * three. The export is a download from the route; the print view opens in a
 * new tab with no prefetch, since opening it is audited. A canvas (4.2d)
 * links to its versions alone: its drawing is exported from the canvas's own
 * bar as PNG or SVG (decision 384). An electrical design canvas whose
 * workspace has the "Electrical design" setting on (4.6d, decision 408)
 * links to its print view too: the title block, the drawing, the string
 * table and the bill of materials.
 *
 * Written fresh for Islestone.
 */
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import { buttonVariants } from '@inflect/ui/components/ui/button-variants';

export async function PageDocumentLinks({
    tenantSlug,
    pageId,
    canvas = false,
    printable = !canvas,
}: {
    tenantSlug: string;
    pageId: string;
    canvas?: boolean;
    /** The print view: a text page's, and an electrical design's while the setting is on (4.6d). */
    printable?: boolean;
}) {
    const t = await getTranslations('pages.document');
    const id = encodeURIComponent(pageId);
    const slug = encodeURIComponent(tenantSlug);
    const cls = buttonVariants({ variant: 'secondary' });
    return (
        <>
            <Link href={`/t/${slug}/pages/${id}/versions`} prefetch={false} className={cls} data-testid="page-versions-link">
                {t('versions')}
            </Link>
            {!canvas && (
                <a href={`/api/t/${slug}/pages/${id}/export?format=md`} download className={cls} data-testid="page-export-markdown">
                    {t('exportMarkdown')}
                </a>
            )}
            {printable && (
                <a href={`/t/${slug}/pages/${id}/print`} target="_blank" rel="noopener noreferrer" className={cls} data-testid="page-print-link">
                    {t('print')}
                    <span className="sr-only"> {t('opensInNewTab')}</span>
                </a>
            )}
        </>
    );
}
