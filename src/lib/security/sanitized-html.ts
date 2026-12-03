/**
 * HTML that has been through `sanitizeRichTextHtml` (owner decision 492;
 * `tests/guards/inner-html-sanitized.test.ts`). A brand on `string`: only
 * `sanitizeRichTextHtml` (`src/lib/security/sanitize.ts`) mints it, and the
 * guard refuses a cast to it anywhere else, so a prop typed `SanitizedHtml`
 * can be handed nothing the sanitiser did not write. A component that
 * inserts HTML with `dangerouslySetInnerHTML` takes it as `SanitizedHtml`.
 *
 * Types only, so client code may import it. Written fresh for Islestone.
 */
declare const sanitized: unique symbol;

export type SanitizedHtml = string & { readonly [sanitized]: true };
