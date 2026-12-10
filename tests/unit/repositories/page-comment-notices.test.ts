/**
 * Every write of a page comment records a `page` notice of op `comments`
 * (sub-phase 4.3a; owner decision 487, amending 428; docs/live-updates.md):
 * the create always, an edit, a delete and a resolve or reopen only when a
 * row changed. The notice names the page alone: never the comment, its
 * author or its text.
 */
jest.mock('@/lib/observability/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { PageCommentRepository } from '@/app-layer/repositories/PageCommentRepository';
import { openNoticeCollector } from '@/lib/live/collector';

const CTX = { tenantId: 't1', userId: 'u1' };
const COMMENTS = { kind: 'page', op: 'comments', pageId: 'pg1' };

function fakeDb(count: number) {
    return {
        comment: {
            create: jest.fn(async () => ({ id: 'c1', pageId: 'pg1', body: 'Quarterly salaries' })),
            updateMany: jest.fn(async () => ({ count })),
        },
    };
}

async function intentsOf(count: number, write: (db: never) => Promise<unknown>) {
    const db = fakeDb(count);
    const collector = openNoticeCollector(db, 't1');
    await write(db as never);
    return collector.intents;
}

describe("a page comment's writes record the page's comments notice", () => {
    it('the create', async () => {
        const intents = await intentsOf(1, (db) => PageCommentRepository.create(db, CTX, { pageId: 'pg1', parentCommentId: null, body: 'Quarterly salaries', bodyJson: '{}', anchor: null }));
        expect(intents).toEqual([COMMENTS]);
        expect(JSON.stringify(intents)).not.toMatch(/c1|u1|salaries/);
    });

    it.each([
        ['an edit', (db: never) => PageCommentRepository.edit(db, CTX, 'pg1', 'c1', { body: 'b', bodyJson: '{}' })],
        ['a delete', (db: never) => PageCommentRepository.softDelete(db, CTX, 'pg1', ['c1', 'c2'])],
        ['a resolve', (db: never) => PageCommentRepository.setResolved(db, CTX, 'pg1', 'c1', true)],
        ['a reopen', (db: never) => PageCommentRepository.setResolved(db, CTX, 'pg1', 'c1', false)],
    ])('%s that changed a row, and nothing when it changed none', async (_name, write) => {
        await expect(intentsOf(1, write)).resolves.toEqual([COMMENTS]);
        await expect(intentsOf(0, write)).resolves.toEqual([]);
    });
});
