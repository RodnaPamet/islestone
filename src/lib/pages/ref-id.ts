/**
 * What a reference node's `id` may be (sub-phase 4.1c): a cuid, or a test
 * fixture's id (the mention grammar's). Its own module, free of Tiptap, so a
 * route can check an id without loading the editor's schema (4.1b, rule 18).
 * Written fresh for Islestone.
 */
export const REF_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isRefId(raw: unknown): raw is string {
    return typeof raw === 'string' && REF_ID.test(raw);
}
