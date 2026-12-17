/**
 * The words Islestone writes into Slack (sub-phase 5.4a; the map's "The UI":
 * "Chat-side words … are `chat.*` in `messages/en.json`, rendered on the
 * server"). The modal, the answers to a shortcut or a command, the help and
 * the previews' labels read the one catalogue through the server formatter
 * the PDF uses (`src/lib/i18n/catalogue-format.ts`), so they are the same
 * English the rest of the product speaks. Server-only (it carries the
 * catalogue). Written fresh for Islestone.
 */
import messages from '../../../messages/en.json';
import { catalogueTranslator, type CatalogueTranslator } from '@/lib/i18n/catalogue-format';

let translator: CatalogueTranslator | null = null;

/** `chat.*` formatted: `chatWords()('modal.title')`, `chatWords()('answers.created', { key })`. */
export function chatWords(): CatalogueTranslator {
    translator ??= catalogueTranslator(messages, 'chat');
    return translator;
}
