'use client';

/**
 * The documentation pack in the side panel's Tables view (sub-phase 4.6g;
 * owner decisions 408 and 417; `docs/electrical.md`, "The documentation pack
 * and its PDF"): a link to the pack's print view, and the server PDF, made
 * on request ("Make PDF", offered only as the server's `viewer.request`
 * says), shown while it is prepared and checked, and downloaded through the
 * page's own file route once it is available. A PDF made before the drawing
 * last changed says so. Part of the editor's chunk, so no page's first load
 * carries it.
 *
 * Written fresh for Islestone.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { ApiClientError } from '@/lib/data/api-client';
import { pageFileReadPath } from '@/lib/files/attachments';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { useElectricalPackPdf } from './use-electrical-pdf';

export function ElectricalPackPanel({ pageId, printHref }: { pageId: string; printHref: string }) {
    const tPack = useTranslations('electrical.pack.panel');
    const apiUrl = useTenantApiUrl();
    const { read, phase, request } = useElectricalPackPdf(pageId);
    const [asking, setAsking] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);
    const data = read.data;
    const pdf = data?.pdf ?? null;
    const ask = async () => {
        setAsking(true);
        setFailure(null);
        try {
            await request();
        } catch (err) {
            setFailure(err instanceof ApiClientError && err.message ? err.message : tPack('failed'));
        } finally {
            setAsking(false);
        }
    };
    return (
        <section aria-labelledby="electrical-pack-heading" className="space-y-tight border-t border-border-subtle pt-2" data-testid="electrical-pack-panel">
            <h3 id="electrical-pack-heading" className="text-xs font-semibold text-content-emphasis">
                {tPack('heading')}
            </h3>
            <p className="text-xs text-content-muted">{tPack('hint')}</p>
            <Link href={printHref} className="block text-xs text-content-emphasis underline" data-testid="electrical-pack-print-link">
                {tPack('openPrint')}
            </Link>
            <div role="status" aria-live="polite" className="space-y-tight text-xs" data-testid="electrical-pack-pdf-state">
                {phase === 'preparing' ? (
                    <p className="text-content-muted">{tPack('preparing')}</p>
                ) : phase === 'notMade' ? (
                    <p className="text-content-error">{tPack('notMade')}</p>
                ) : pdf === null ? (
                    data && <p className="text-content-muted">{tPack('none')}</p>
                ) : pdf.state === 'checking' ? (
                    <p className="text-content-muted">{tPack('checking')}</p>
                ) : pdf.state === 'held' ? (
                    <p className="text-content-error">{tPack('held')}</p>
                ) : (
                    <>
                        <a href={apiUrl(pageFileReadPath(pageId, pdf.id, 'download'))} className="block text-content-emphasis underline" data-testid="electrical-pack-pdf-download">
                            {tPack('download')}
                        </a>
                        <p className="text-content-muted">{tPack('madeAt', { when: formatDateTime(pdf.createdAt) })}</p>
                    </>
                )}
                {pdf !== null && data?.stale && phase !== 'preparing' && <p className="text-content-muted">{tPack('stale')}</p>}
                {failure && <p className="text-content-error">{failure}</p>}
            </div>
            {data?.viewer.request && (
                <Button
                    variant="secondary"
                    size="sm"
                    text={pdf ? tPack('makeAgain') : tPack('make')}
                    disabled={asking || phase === 'preparing'}
                    onClick={() => void ask()}
                    data-testid="electrical-pack-make-pdf"
                />
            )}
        </section>
    );
}
