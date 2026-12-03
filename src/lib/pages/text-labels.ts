/**
 * The words the server writes into a page's Markdown export, print view and
 * version views (sub-phase 4.1e): a callout's tone label, "No access" and
 * "Unknown person", read from the one catalogue (`messages/en.json`), the
 * same keys the editor shows. English only, as the catalogue is; a second
 * locale passes its own labels.
 *
 * Server-only (it carries the catalogue). Written fresh for Islestone.
 */
import messages from '../../../messages/en.json';
import type { PageTextLabels } from './markdown';

export function pageTextLabels(): PageTextLabels {
    const editor = messages.pages.editor;
    return {
        tones: { info: editor.tones.info, success: editor.tones.success, warning: editor.tones.warning, danger: editor.tones.danger },
        noAccess: editor.refs.noAccess,
        unknownPerson: editor.refs.unknownPerson,
    };
}
