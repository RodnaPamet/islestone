/**
 * Comment by email's pure parts (sub-phase 5.4d; docs/porting/maps/5.4.md,
 * "Comment by email"): the comment address's token, the comment as an email
 * carries it, the switch and the production check.
 */
import { commentEmailText, commentPlainText, COMMENT_EMAIL_TEXT_MAX } from '@/lib/comment-email/comment-text';
import { isEmailCommentsOpen } from '@/lib/comment-email/switch';
import { commentTokenFor, commentTokenHash, mintCommentAddressId, resetCommentTokenKeyForTests } from '@/lib/comment-email/token';
import { commentAddress, COMMENT_TOKEN_LENGTH, parseCommentAddress, parseIntakeAddress, TOKEN_ALPHABET } from '@/lib/intake/email/address';
import type { ItemTextDocument } from '@/lib/pages/item-text';
import { checkProductionEmailComments } from '@/lib/security/startup-intake-email-check';

const DOMAIN = 'in.islestone.cloud';

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    try {
        fn();
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

describe('the comment address token (the map rule 33)', () => {
    beforeEach(() => resetCommentTokenKeyForTests());

    it('is 20 characters of the alphabet, the same for the same row and different for another', () => {
        const id = mintCommentAddressId();
        const token = commentTokenFor(id);
        expect(token).toHaveLength(COMMENT_TOKEN_LENGTH);
        expect([...token].every((c) => TOKEN_ALPHABET.includes(c))).toBe(true);
        expect(commentTokenFor(id)).toBe(token);
        expect(commentTokenFor(mintCommentAddressId())).not.toBe(token);
    });

    it('depends on the deployment key, so another deployment cannot compute it', () => {
        const id = 'row-1';
        let first = '';
        withEnv({ DERIVED_SUBKEY_KEY: 'a'.repeat(40) }, () => {
            resetCommentTokenKeyForTests();
            first = commentTokenFor(id);
        });
        withEnv({ DERIVED_SUBKEY_KEY: 'b'.repeat(40) }, () => {
            resetCommentTokenKeyForTests();
            expect(commentTokenFor(id)).not.toBe(first);
        });
        resetCommentTokenKeyForTests();
    });

    it('is stored only as its SHA-256, and its address parses back to it, never as an intake address', () => {
        const token = commentTokenFor(mintCommentAddressId());
        expect(commentTokenHash(token)).toMatch(/^[0-9a-f]{64}$/);
        expect(commentTokenHash(token)).not.toContain(token);
        const address = commentAddress(token, DOMAIN);
        expect(address).toBe(`c.${token}@${DOMAIN}`);
        expect(parseCommentAddress(address, DOMAIN)).toBe(token);
        expect(parseCommentAddress(address.toUpperCase(), DOMAIN)).toBe(token);
        expect(parseIntakeAddress(address, DOMAIN)).toBeNull();
        expect(parseCommentAddress(`c.${token}@other.example`, DOMAIN)).toBeNull();
        expect(parseCommentAddress(`c.${token.slice(1)}@${DOMAIN}`, DOMAIN)).toBeNull();
    });

    it('an intake address is never a comment address', () => {
        expect(parseCommentAddress(`abcdefghjkmn@${DOMAIN}`, DOMAIN)).toBeNull();
        expect(parseCommentAddress(`abcdefghjkmn+rabcdefghjkmnpqrs@${DOMAIN}`, DOMAIN)).toBeNull();
    });
});

const doc = (content: ItemTextDocument['content']): ItemTextDocument => ({ type: 'doc', content });

describe('the comment as an email carries it (decision 714)', () => {
    const names = new Map([['u-ada', 'Ada Lovelace']]);
    const nameOf = (id: string) => names.get(id) ?? null;

    it('writes the blocks a blank line apart, lists and quotes marked, mentions as names', () => {
        const d = doc([
            { type: 'paragraph', content: [{ type: 'text', text: 'Can you look, ' }, { type: 'personMention', attrs: { id: 'u-ada' } }, { type: 'text', text: '?' }] },
            { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] }] },
            { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quoted' }] }] },
            { type: 'paragraph', content: [{ type: 'personMention', attrs: { id: 'u-gone' } }] },
        ]);
        expect(commentPlainText(d, nameOf)).toBe('Can you look, @Ada Lovelace?\n\n- one\n\n> quoted\n\n@someone');
    });

    it('cuts a long text at the bound', () => {
        const d = doc([{ type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(COMMENT_EMAIL_TEXT_MAX + 50) }] }]);
        expect(commentPlainText(d, nameOf)).toHaveLength(COMMENT_EMAIL_TEXT_MAX + 1);
    });

    it('renders HTML through the sanitiser: text is escaped, an unsafe link dropped, the mention a name', () => {
        const d = doc([
            {
                type: 'paragraph',
                content: [
                    { type: 'text', text: '<script>alert(1)</script> and ' },
                    { type: 'text', text: 'here', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] },
                    { type: 'text', text: ' ' },
                    { type: 'personMention', attrs: { id: 'u-ada' } },
                ],
            },
        ]);
        const { html, text } = commentEmailText(d, nameOf);
        expect(html).not.toMatch(/<script/i);
        expect(html).not.toMatch(/javascript:/i);
        expect(html).toContain('&lt;script&gt;');
        expect(html).toContain('Ada Lovelace');
        expect(text).toContain('@Ada Lovelace');
    });
});

describe('the EMAIL_COMMENTS switch (the map rule 1)', () => {
    it('is closed in production unless set, open elsewhere, and 0 closes it anywhere', () => {
        withEnv({ NODE_ENV: 'production', EMAIL_COMMENTS: undefined }, () => expect(isEmailCommentsOpen()).toBe(false));
        withEnv({ NODE_ENV: 'production', EMAIL_COMMENTS: '1' }, () => expect(isEmailCommentsOpen()).toBe(true));
        withEnv({ NODE_ENV: 'test', EMAIL_COMMENTS: undefined }, () => expect(isEmailCommentsOpen()).toBe(true));
        withEnv({ NODE_ENV: 'test', EMAIL_COMMENTS: '0' }, () => expect(isEmailCommentsOpen()).toBe(false));
    });

    it('production refuses it open without Resend: a reply could be neither verified nor fetched', () => {
        const prod = { NODE_ENV: 'production' };
        expect(checkProductionEmailComments({ ...prod, EMAIL_COMMENTS: '1' })).toMatchObject({ ok: false, reason: expect.stringMatching(/RESEND_API_KEY and RESEND_WEBHOOK_SECRET/) });
        expect(checkProductionEmailComments({ ...prod, EMAIL_COMMENTS: '1', RESEND_API_KEY: 're_x', RESEND_WEBHOOK_SECRET: 'plain' })).toMatchObject({ ok: false });
        expect(checkProductionEmailComments({ ...prod, EMAIL_COMMENTS: '1', RESEND_API_KEY: 're_x', RESEND_WEBHOOK_SECRET: 'whsec_abc' })).toEqual({ ok: true });
        expect(checkProductionEmailComments(prod)).toEqual({ ok: true });
        expect(checkProductionEmailComments({ NODE_ENV: 'development', EMAIL_COMMENTS: '1' })).toEqual({ ok: true });
    });
});
