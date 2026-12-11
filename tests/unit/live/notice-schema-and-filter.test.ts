/**
 * The change notice's schema and the stream's per-subscriber filter
 * (sub-phase 4.3a; ADR 0005 §4 and §8; owner decisions 428 and 424).
 *
 * The schema: every kind refuses content (a title, a name, a body, a value)
 * and anything past its fields; a serialised notice is bounded.
 * The filter: a table of kinds, keys and visibility, by role.
 */
import { getPermissionsForRole, type PermissionSet } from '@/lib/permissions';
import { noticeReaches, type NoticeViewer } from '@/lib/live/notice-filter';
import { CHANGE_NOTICE_KINDS, ChangeNoticeSchema, NOTICE_MAX_LENGTH, parseChangeNotice, type ChangeNotice } from '@/lib/live/notice-schema';

/** One valid notice of every kind. */
const ONE_OF_EACH: Record<ChangeNotice['kind'], ChangeNotice> = {
    access: { kind: 'access', userId: 'u1' },
    page: { kind: 'page', op: 'move', pageId: 'pg1' },
    workItem: { kind: 'workItem', op: 'upsert', id: 'w1', projectId: 'p1', version: 3 },
    workItemOrder: { kind: 'workItemOrder', id: 'w1', projectId: 'p1' },
    workItemPart: { kind: 'workItemPart', id: 'w1', projectId: 'p1', part: 'comments' },
    resync: { kind: 'resync', projectId: 'p1' },
    project: { kind: 'project', op: 'upsert', id: 'p1', version: 2 },
    cycle: { kind: 'cycle', op: 'delete', id: 'c1' },
    milestone: { kind: 'milestone', op: 'upsert', id: 'm1', projectId: 'p1' },
    savedView: { kind: 'savedView', op: 'upsert', id: 'v1', userId: 'u1' },
    notification: { kind: 'notification', userId: 'u1' },
    pageTree: { kind: 'pageTree', projectId: 'p1' },
    checklist: { kind: 'checklist', op: 'upsert', id: 'cl1', projectId: 'p1' },
    checklistRecord: { kind: 'checklistRecord', op: 'upsert', id: 'cw1', projectId: 'p1', version: 2 },
    automationRule: { kind: 'automationRule', id: 'ar1', projectId: 'p1' },
};

describe('the change-notice schema', () => {
    it('names every kind once', () => {
        expect([...CHANGE_NOTICE_KINDS].sort()).toEqual(Object.keys(ONE_OF_EACH).sort());
    });

    it.each(Object.values(ONE_OF_EACH))('accepts %o and refuses it with any content added', (notice) => {
        expect(ChangeNoticeSchema.safeParse(notice).success).toBe(true);
        for (const field of ['title', 'name', 'body', 'value', 'text', 'description']) {
            expect(ChangeNoticeSchema.safeParse({ ...notice, [field]: 'Quarterly salaries' }).success).toBe(false);
        }
    });

    it('refuses an id that is not one, a negative version and an unknown part', () => {
        expect(ChangeNoticeSchema.safeParse({ kind: 'notification', userId: 'a b' }).success).toBe(false);
        expect(ChangeNoticeSchema.safeParse({ kind: 'notification', userId: 'x'.repeat(65) }).success).toBe(false);
        expect(ChangeNoticeSchema.safeParse({ ...ONE_OF_EACH.workItem, version: -1 }).success).toBe(false);
        expect(ChangeNoticeSchema.safeParse({ ...ONE_OF_EACH.workItemPart, part: 'description' }).success).toBe(false);
    });

    it("a page notice's ops are 4.1b's three and `comments` (decision 487), and nothing else", () => {
        for (const op of ['delete', 'move', 'scope', 'comments']) expect(ChangeNoticeSchema.safeParse({ kind: 'page', op, pageId: 'pg1' }).success).toBe(true);
        expect(ChangeNoticeSchema.safeParse({ kind: 'page', op: 'edit', pageId: 'pg1' }).success).toBe(false);
        expect(ChangeNoticeSchema.safeParse({ kind: 'page', op: 'comments', pageId: 'pg1', commentId: 'c1' }).success).toBe(false);
    });

    it('parses at most NOTICE_MAX_LENGTH characters, and nothing malformed', () => {
        expect(parseChangeNotice(JSON.stringify(ONE_OF_EACH.workItem))).toEqual(ONE_OF_EACH.workItem);
        expect(parseChangeNotice(`${JSON.stringify(ONE_OF_EACH.notification)}${' '.repeat(NOTICE_MAX_LENGTH)}`)).toBeNull();
        expect(parseChangeNotice('{')).toBeNull();
        expect(parseChangeNotice(JSON.stringify({ kind: 'nope' }))).toBeNull();
        // The longest real notice fits with room to spare.
        const longest: ChangeNotice = { kind: 'workItem', op: 'upsert', id: 'x'.repeat(64), projectId: 'y'.repeat(64), fromProjectId: 'z'.repeat(64), version: 2_147_483_647 };
        expect(JSON.stringify(longest).length).toBeLessThan(NOTICE_MAX_LENGTH);
    });
});

describe('the per-subscriber filter', () => {
    const viewer = (role: Parameters<typeof getPermissionsForRole>[0], over: Partial<NoticeViewer> = {}): NoticeViewer => ({
        userId: 'u1',
        permissions: getPermissionsForRole(role),
        visibility: role === 'GUEST' ? { kind: 'GRANTED', projectIds: [] } : { kind: 'ALL' },
        ...over,
    });

    it('a person hears their own access and bell notices, and nobody else\'s', () => {
        for (const role of ['OWNER', 'MEMBER', 'VIEWER', 'GUEST'] as const) {
            expect(noticeReaches({ kind: 'notification', userId: 'u1' }, viewer(role))).toBe(true);
            expect(noticeReaches({ kind: 'notification', userId: 'u2' }, viewer(role))).toBe(false);
            expect(noticeReaches({ kind: 'access', userId: 'u2' }, viewer(role))).toBe(false);
        }
    });

    it('a guest (no keys, no projects before 8.4) hears nothing else', () => {
        const guest = viewer('GUEST');
        for (const notice of Object.values(ONE_OF_EACH)) {
            const own = (notice.kind === 'access' || notice.kind === 'notification') && notice.userId === 'u1';
            const ownView = notice.kind === 'savedView';
            expect([notice.kind, noticeReaches(notice, guest)]).toEqual([notice.kind, own && !ownView]);
        }
    });

    it.each(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'] as const)('a %s hears every record kind of a project they see', (role) => {
        // A Viewer holds no `automations.view` (decision 616), so it hears no rule's notice.
        for (const notice of Object.values(ONE_OF_EACH)) {
            const expected = !(role === 'VIEWER' && notice.kind === 'automationRule');
            expect([notice.kind, noticeReaches(notice, viewer(role))]).toEqual([notice.kind, expected]);
        }
    });

    it('an automation rule\'s notice needs `automations.view`, and a project rule\'s the project', () => {
        const granted = viewer('MEMBER', { visibility: { kind: 'GRANTED', projectIds: ['p2'] } });
        expect(noticeReaches(ONE_OF_EACH.automationRule, granted)).toBe(false);
        expect(noticeReaches({ kind: 'automationRule', id: 'ar2' }, granted)).toBe(true);
        expect(noticeReaches({ kind: 'automationRule', id: 'ar2' }, viewer('VIEWER'))).toBe(false);
    });

    it('item, part, order, resync, project, milestone and tree notices follow visibility, a move either project', () => {
        const granted = viewer('MEMBER', { visibility: { kind: 'GRANTED', projectIds: ['p2'] } });
        expect(noticeReaches(ONE_OF_EACH.workItem, granted)).toBe(false);
        expect(noticeReaches({ ...ONE_OF_EACH.workItem, projectId: 'p3', fromProjectId: 'p2' } as ChangeNotice, granted)).toBe(true);
        for (const kind of ['workItemOrder', 'workItemPart', 'resync', 'project', 'milestone', 'pageTree'] as const) {
            expect([kind, noticeReaches(ONE_OF_EACH[kind], granted)]).toEqual([kind, false]);
        }
        // The workspace's own tree is in no project.
        expect(noticeReaches({ kind: 'pageTree' }, granted)).toBe(true);
    });

    it('each kind needs its record\'s read key', () => {
        const without = (domain: keyof PermissionSet, key: string): NoticeViewer => {
            const permissions = structuredClone(getPermissionsForRole('MEMBER')) as unknown as Record<string, Record<string, boolean>>;
            permissions[domain]![key] = false;
            return viewer('MEMBER', { permissions: permissions as unknown as PermissionSet });
        };
        expect(noticeReaches(ONE_OF_EACH.workItem, without('work_items', 'view'))).toBe(false);
        expect(noticeReaches(ONE_OF_EACH.workItemPart, without('work_items', 'view'))).toBe(false);
        expect(noticeReaches(ONE_OF_EACH.resync, without('work_items', 'view'))).toBe(false);
        expect(noticeReaches(ONE_OF_EACH.project, without('projects', 'view'))).toBe(false);
        expect(noticeReaches(ONE_OF_EACH.milestone, without('projects', 'view'))).toBe(false);
        expect(noticeReaches(ONE_OF_EACH.cycle, without('cycles', 'view'))).toBe(false);
        expect(noticeReaches(ONE_OF_EACH.savedView, without('views', 'view'))).toBe(false);
        expect(noticeReaches(ONE_OF_EACH.page, without('pages', 'view'))).toBe(false);
        expect(noticeReaches({ kind: 'page', op: 'comments', pageId: 'pg1' }, without('pages', 'view'))).toBe(false);
        expect(noticeReaches({ kind: 'page', op: 'comments', pageId: 'pg1' }, viewer('MEMBER'))).toBe(true);
        expect(noticeReaches(ONE_OF_EACH.pageTree, without('pages', 'view'))).toBe(false);
    });

    it('a personal saved view\'s notice reaches its owner only; a shared one reaches every reader', () => {
        expect(noticeReaches({ kind: 'savedView', op: 'upsert', id: 'v', userId: 'u2' }, viewer('MEMBER'))).toBe(false);
        expect(noticeReaches({ kind: 'savedView', op: 'upsert', id: 'v' }, viewer('MEMBER'))).toBe(true);
    });
});
