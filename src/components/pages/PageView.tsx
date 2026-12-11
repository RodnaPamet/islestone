'use client';

/**
 * A page's own view (sub-phase 4.1a): the breadcrumb (its tree, then its
 * ancestors), the header with its title and, where the server offered them,
 * "New subpage", "Rename", "Move…" and "Delete" (through the undo toast),
 * the body area (4.1b: the live document in the collaborative editor,
 * `editor/PageBody.tsx`; 4.2a: a canvas's editor, `CanvasBody.tsx`, chosen by
 * the page's kind) and the page's subpages. Since 4.1c the header also
 * says whether the reader watches the page, with "Watch" or "Stop watching"
 * (decision 364; a plain toggle, nothing is lost by it), and the body's
 * references read work items only for a reader of them (`work`, asked on the
 * server). Since 4.1d the page's comments follow its subpages: the panel
 * (`comments/PageCommentsPanel.tsx`) is loaded on demand (decision 481),
 * and a text page's editor and the panel meet through one comment bridge
 * (`comments/comment-bridge.ts`), held in a slot the two chunks fill; a
 * canvas takes whole-page comments only. Since 4.1e a text page's header
 * carries the server-rendered links to its versions, export and print view
 * (`PageDocumentLinks`, handed in as `documentLinks`). Since 4.2c a canvas
 * is handed what it offers with work items (`canvas`, asked on the server).
 *
 * Written fresh for Islestone.
 */
import dynamic from 'next/dynamic';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useMemo, useState, type ReactNode } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Skeleton } from '@inflect/ui/components/ui/skeleton';
import { useToast } from '@/components/ui/hooks';
import { EntityDetailLayout } from '@/components/layout/EntityDetailLayout';
import { useTenantHref } from '@/lib/tenant-context-provider';
import type { CanvasAffordances } from '@/lib/canvas/work-items';
import type { CanvasStarter, PageData, PageDetail } from '@/lib/pages/types';

import { CanvasBody } from '@/components/canvas/CanvasBody';
import { LazyPageHereNow } from '@/components/presence/lazy-here-now';

import type { CommentBridgeSlot } from './comments/comment-bridge';
import { PageBody } from './editor/PageBody';
import { MovePageDialog, type PageTreeOption } from './MovePageDialog';
import { PageTitleDialog, type PageTitleDialogTarget } from './PageTitleDialog';
import { PageTreeList } from './PageTree';
import { treeKeyOf } from './PageTreeView';
import { pageRefusal, usePage, usePageWatch, usePageWrites } from './use-pages';
import type { PageEditorWork } from './editor/PageEditorWithReferences';

const PageCommentsPanel = dynamic(() => import('./comments/PageCommentsPanel'), {
    ssr: false,
    loading: () => <Skeleton className="h-16 w-full" />,
});

const PageAttachmentsPanel = dynamic(() => import('./PageAttachmentsPanel'), {
    ssr: false,
    loading: () => <Skeleton className="h-10 w-full" />,
});

/** What the page offers with work items (4.1c); `null` for a reader of none. Read by the editor's own chunk. */
export type PageViewWork = PageEditorWork;

function WatchButton({ pageId }: { pageId: string }) {
    const tWatch = useTranslations('pages.watch');
    const toast = useToast();
    const { data, toggle } = usePageWatch(pageId);
    const [busy, setBusy] = useState(false);
    if (!data) return null;
    return (
        <Button
            variant="secondary"
            text={data.watching ? tWatch('stop') : tWatch('start')}
            loading={busy}
            data-testid="page-watch"
            aria-pressed={data.watching}
            onClick={async () => {
                setBusy(true);
                try {
                    const next = await toggle(!data.watching);
                    toast.success(next.watching ? tWatch('started') : tWatch('stopped'));
                } catch (err) {
                    toast.error(pageRefusal(err, tWatch('failed')));
                } finally {
                    setBusy(false);
                }
            }}
        />
    );
}

export function PageView({
    initialDetail,
    trees,
    work,
    canvas = null,
    electrical = false,
    starter = null,
    documentLinks,
}: {
    initialDetail: PageDetail;
    trees: readonly PageTreeOption[];
    work: PageViewWork | null;
    /** What a canvas offers (4.2c's work-item acts, 4.2d's Tidy up and export), asked on the server; `null` on a text page. */
    canvas?: CanvasAffordances | null;
    /** An electrical design canvas's tool group and inspector (4.6a, decision 411), asked on the server. */
    electrical?: boolean;
    /** A starter the person's editor draws on this new, empty canvas (4.6a, decision 412). */
    starter?: CanvasStarter | null;
    /** A text page's links to its versions, export and print view (4.1e), rendered on the server. */
    documentLinks?: ReactNode;
}) {
    const t = useTranslations('pages');
    const router = useRouter();
    const tenantHref = useTenantHref();
    const { data } = usePage(initialDetail.page.id, initialDetail);
    const detail = data ?? initialDetail;
    const { page, scope, affordances } = detail;
    const writes = usePageWrites();
    const [titleTarget, setTitleTarget] = useState<PageTitleDialogTarget | null>(null);
    const [moving, setMoving] = useState<PageData | null>(null);
    const [provider, setProvider] = useState<HocuspocusProvider | null>(null);
    // One bridge per page between the editor and the comments panel (4.1d); a canvas has no text to anchor to.
    const bridge = useMemo<CommentBridgeSlot | null>(() => (page.kind === 'CANVAS' ? null : {}), [page.kind]);
    const tree = treeKeyOf(scope);
    const treeHref = scope.kind === 'project' ? tenantHref(`/projects/${encodeURIComponent(scope.keyPrefix)}/pages`) : tenantHref('/pages');

    const breadcrumbs = useMemo(
        () => [
            { label: scope.kind === 'project' ? t('projectTitle', { project: scope.name }) : t('workspaceTitle'), href: treeHref },
            ...detail.ancestors.map((a) => ({ label: a.title, href: tenantHref(`/pages/${encodeURIComponent(a.id)}`) })),
            { label: page.title },
        ],
        [detail.ancestors, page.title, scope, t, tenantHref, treeHref],
    );

    return (
        <EntityDetailLayout
            back={{ smart: true }}
            breadcrumbs={breadcrumbs}
            title={page.title}
            meta={
                (scope.kind === 'project' && scope.archived) || provider ? (
                    <span className="flex flex-wrap items-center gap-tight">
                        {scope.kind === 'project' && scope.archived && <span className="text-xs text-content-muted">{t('archived')}</span>}
                        {provider && <LazyPageHereNow provider={provider} />}
                    </span>
                ) : undefined
            }
            actions={
                <span className="flex flex-wrap gap-tight">
                    <WatchButton pageId={page.id} />
                    {documentLinks}
                    {affordances.create && detail.subpageFits && (
                        <Button variant="secondary" text={t('tree.newSubpage')} onClick={() => setTitleTarget({ mode: 'create', tree, parentId: page.id })} />
                    )}
                    {affordances.edit && (
                        <>
                            <Button variant="secondary" text={t('tree.rename')} onClick={() => setTitleTarget({ mode: 'rename', page })} />
                            <Button variant="secondary" text={t('tree.move')} onClick={() => setMoving(page)} />
                        </>
                    )}
                    {affordances.delete && <Button variant="secondary" text={t('tree.delete')} onClick={() => writes.remove(page, () => router.push(treeHref))} />}
                </span>
            }
        >
            <section aria-labelledby="page-body-heading" className="space-y-default">
                <h2 id="page-body-heading" className="sr-only">
                    {t('bodyHeading')}
                </h2>
                {page.kind === 'CANVAS' ? (
                    <CanvasBody
                        pageId={page.id}
                        title={page.title}
                        onProvider={setProvider}
                        work={work}
                        affordances={canvas}
                        projectId={page.projectId}
                        canvasKind={page.canvasKind}
                        electrical={electrical}
                        starter={starter}
                    />
                ) : <PageBody pageId={page.id} work={work} comments={bridge} onProvider={setProvider} />}
            </section>
            <section aria-labelledby="page-subpages-heading" className="space-y-default">
                <h2 id="page-subpages-heading" className="text-lg font-semibold text-content-emphasis">
                    {t('subpagesHeading')}
                </h2>
                {detail.children.pages.length === 0 ? (
                    <p className="text-sm text-content-muted">{t('noSubpages')}</p>
                ) : (
                    <PageTreeList
                        tree={tree}
                        parentId={page.id}
                        level={detail.level}
                        affordances={affordances}
                        fallback={detail.children}
                        label={t('tree.subpagesOf', { title: page.title })}
                        actions={{
                            onNewSubpage: (parent) => setTitleTarget({ mode: 'create', tree, parentId: parent.id }),
                            onRename: (p) => setTitleTarget({ mode: 'rename', page: p }),
                            onMove: (p) => setMoving(p),
                        }}
                    />
                )}
            </section>
            {/* The page's listed files (4.4c); the images in its content live with the content. */}
            <PageAttachmentsPanel key={`files-${page.id}`} pageId={page.id} nameOf={() => t('comments.aMember')} />
            <section aria-labelledby="page-comments-heading" className="space-y-default">
                <h2 id="page-comments-heading" className="text-lg font-semibold text-content-emphasis">
                    {t('comments.heading')}
                </h2>
                <PageCommentsPanel key={page.id} pageId={page.id} bridge={bridge} readsPeople={work !== null} />
            </section>
            <PageTitleDialog target={titleTarget} onClose={() => setTitleTarget(null)} />
            <MovePageDialog page={moving} trees={trees} onClose={() => setMoving(null)} />
        </EntityDetailLayout>
    );
}
