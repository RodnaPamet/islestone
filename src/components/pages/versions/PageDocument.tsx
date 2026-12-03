/**
 * A page's content as the server wrote it (sub-phase 4.1e; docs/pages.md,
 * "Versions" and "Export and print"): the HTML `pageToHtml` built from the
 * validated content JSON and passed through `sanitizeRichTextHtml` on the
 * server, the version view's and the print view's one renderer. Nothing but
 * that sanitised string is inserted (H4: collaborative content is sanitised
 * on the server before any export): `html` is `SanitizedHtml`, which only
 * the sanitiser mints (owner decision 492;
 * `tests/guards/inner-html-sanitized.test.ts`).
 *
 * No `'use client'`: it renders on either side. Written fresh for Islestone.
 */
import type { SanitizedHtml } from '@/lib/security/sanitized-html';

import './page-document.css';

export function PageDocument({ html, className, 'data-testid': testId }: { html: SanitizedHtml; className?: string; 'data-testid'?: string }) {
    return <div className={['page-document', className].filter(Boolean).join(' ')} data-testid={testId} dangerouslySetInnerHTML={{ __html: html }} />;
}
