/**
 * Every email that carries text a person typed escapes it (Hardening H4,
 * "collaborative content sanitised on the server before any export or email").
 *
 * A page's title, a work item's title, a checklist's, record's, project's and
 * section's names, a person's name and an intake decline's explanation each
 * reach an email. `tests/unit/notification-templates.test.ts` holds the
 * assigned email and the digest; this file holds every other builder that
 * takes text, so a template that renders one of them as markup (for example
 * through `dangerouslySetInnerHTML`) fails here. The plain-text body is text,
 * and the subject is a header: neither is HTML, and neither is asserted on.
 */
import {
    buildChecklistRecordCompletedEmail,
    buildChecklistSignOffRequestedEmail,
    buildIntakeRequesterEmail,
    buildPageMentionedEmail,
    buildTimesheetReturnedEmail,
    buildWorkItemMentionedEmail,
    buildWorkItemReviewEmail,
    buildWorkItemWaitingOnEmail,
} from '@/app-layer/notifications/templates';

const HOSTILE = '<img src=x onerror=alert(1)><script>alert(2)</script>';

let savedAppUrl: string | undefined;
beforeAll(() => {
    savedAppUrl = process.env.NEXT_PUBLIC_APP_URL;
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.test';
});
afterAll(() => {
    if (savedAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = savedAppUrl;
});

/** The typed text is in the body, as text: never a live element or handler. */
function expectEscaped(html: string) {
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<[^>]*\sonerror\s*=/i);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;script&gt;alert(2)&lt;/script&gt;');
}

describe('emails escape the text people typed (H4)', () => {
    it('a page mention: the page title and who mentioned', async () => {
        const email = await buildPageMentionedEmail({ recipientName: 'Ana', mentionedByName: HOSTILE, pageTitle: HOSTILE, linkPath: '/t/acme/pages/p1' });
        expectEscaped(email.bodyHtml);
        expect(email.bodyHtml.split('&lt;script&gt;').length - 1).toBeGreaterThanOrEqual(2);
    });

    it('a work-item mention, waiting on and a review: the item title and the actor', async () => {
        const item = { recipientName: 'Ana', workItemTitle: HOSTILE, workItemKey: 'ISL-1', linkPath: '/t/acme/work-items/w1' };
        expectEscaped((await buildWorkItemMentionedEmail({ ...item, mentionedByName: HOSTILE, where: 'comment' })).bodyHtml);
        expectEscaped((await buildWorkItemWaitingOnEmail({ ...item, setterName: HOSTILE })).bodyHtml);
        for (const kind of ['REQUESTED', 'RETURNED'] as const) {
            expectEscaped((await buildWorkItemReviewEmail(kind, { ...item, actorName: HOSTILE, stepName: HOSTILE })).bodyHtml);
        }
    });

    it('a returned week: who returned it', async () => {
        expectEscaped(
            (await buildTimesheetReturnedEmail({ recipientName: HOSTILE, actorName: HOSTILE, weekLabel: '23 November 2026', reopened: false, linkPath: '/t/acme/time' })).bodyHtml,
        );
    });

    it('checklists: the checklist, record, project and section names', async () => {
        expectEscaped(
            (
                await buildChecklistSignOffRequestedEmail({
                    recipientName: 'Ana',
                    checklistName: HOSTILE,
                    recordName: HOSTILE,
                    projectName: HOSTILE,
                    sectionName: HOSTILE,
                    linkPath: '/t/acme/checklists/records/r1',
                })
            ).bodyHtml,
        );
        expectEscaped(
            (
                await buildChecklistRecordCompletedEmail({
                    checklistName: HOSTILE,
                    recordName: HOSTILE,
                    projectName: HOSTILE,
                    counts: { passed: 1, failed: 0, notApplicable: 0, itemsOpened: 0 },
                    linkPath: '/t/acme/checklists/records/r1',
                })
            ).bodyHtml,
        );
    });

    it("an intake requester's notice: the form's name and a decline's explanation", async () => {
        expectEscaped(
            (await buildIntakeRequesterEmail('CONFIRM', { formName: HOSTILE, reference: 'REQ-1', confirmUrl: 'https://app.example.test/f/confirm/t1' })).bodyHtml,
        );
        expectEscaped(
            (await buildIntakeRequesterEmail('DECLINED', { formName: 'Support', reference: 'REQ-1', reasonLabel: 'Out of scope', explanation: HOSTILE })).bodyHtml,
        );
    });
});
