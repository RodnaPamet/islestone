/**
 * The words an electrical design's pack PDF is drawn in (sub-phase 4.6g):
 * the catalogue's `electrical.*` (`messages/en.json`), read in the worker
 * through `catalogueTranslator`, so the PDF says what the print view, the
 * side panel and the CSV say. English only, as the catalogue is; the drawing
 * is in whatever language people wrote, which is why the font covers
 * Cyrillic (ADR 0007 E12).
 *
 * Server-only (it carries the catalogue): imported by the render usecase,
 * which the worker alone reaches (`tests/guards/pdf-renderer-seam.test.ts`).
 * Written fresh for Islestone.
 */
import messages from '../../../messages/en.json';
import type { ElectricalTranslator } from '@/components/canvas/electrical/table-words';

import { catalogueTranslator } from '@/lib/i18n/catalogue-format';

/** The document's language: the catalogue's. */
export const PACK_PDF_LANG = 'en';

/** A translator rooted at `electrical`, shaped as next-intl's. */
export function electricalPackTranslator(): ElectricalTranslator {
    return catalogueTranslator(messages, 'electrical');
}
