/**
 * The flow view's rule graph (sub-phase 5.1c; `src/lib/automation/rule-graph.ts`):
 * one card per rule, a Next and an Otherwise arrow from a rule's own fields,
 * the cards a filter left out and an archived end, a layout stable under the
 * rules' order and safe over a loop, and the pre-check of a new arrow equal to
 * the save's loop walk.
 */
import fc from 'fast-check';

import { chainWouldCycle } from '@/app-layer/usecases/automation-rule';
import { parseActionConfig } from '@/lib/automation/action-config';
import { actionKeysFor } from '@/lib/automation/action-keys';
import type { PermissionKey } from '@/lib/security/permission-key';
import {
    GONE_CARD,
    RULE_CARD,
    arrowWouldCycle,
    buildRuleGraph,
    checkArrow,
    goneCardId,
    layoutRuleGraph,
    type RuleGraphRule,
} from '@/lib/automation/rule-graph';

function rule(id: string, over: Partial<RuleGraphRule> = {}): RuleGraphRule {
    return {
        id,
        name: `Rule ${id}`,
        projectId: null,
        status: 'ENABLED',
        held: null,
        triggerEvent: 'COMMENT_ADDED',
        actionType: 'NOTIFY',
        actionConfig: { words: 'x', roles: ['ASSIGNEE'] },
        nextRuleId: null,
        elseRuleId: null,
        nextRuleDelayMinutes: 0,
        ...over,
    };
}

describe('buildRuleGraph', () => {
    it('draws one card per rule and a Next and an Otherwise arrow from its fields', () => {
        const rules = [rule('a', { nextRuleId: 'b', elseRuleId: 'c', nextRuleDelayMinutes: 15 }), rule('b'), rule('c')];
        const g = buildRuleGraph(rules);
        expect(g.cards.map((c) => [c.id, c.kind])).toEqual([
            ['a', 'rule'],
            ['b', 'rule'],
            ['c', 'rule'],
        ]);
        expect(g.arrows).toEqual([
            { id: 'next:a', source: 'a', target: 'b', branch: 'next', delayMinutes: 15 },
            { id: 'otherwise:a', source: 'a', target: 'c', branch: 'otherwise', delayMinutes: 0 },
        ]);
    });

    it('adds a rule a filter left out when an arrow leads to it, marked, and a placeholder for an end the read does not hold', () => {
        const all = [rule('a', { nextRuleId: 'b', elseRuleId: 'zz' }), rule('b'), rule('c')];
        const g = buildRuleGraph([all[0]!], all);
        expect(g.cards).toEqual([
            { id: 'a', kind: 'rule', rule: all[0], outsideFilter: false },
            { id: 'b', kind: 'rule', rule: all[1], outsideFilter: true },
            { id: goneCardId('zz'), kind: 'gone', ruleId: 'zz' },
        ]);
        expect(g.arrows.map((a) => a.target)).toEqual(['b', goneCardId('zz')]);
        // A rule no shown rule leads to is not drawn.
        expect(g.cards.some((c) => c.id === 'c')).toBe(false);
    });

    it('draws a gone end once however many arrows lead to it', () => {
        const g = buildRuleGraph([rule('a', { nextRuleId: 'x', elseRuleId: 'x' }), rule('b', { nextRuleId: 'x' })]);
        expect(g.cards.filter((c) => c.kind === 'gone')).toHaveLength(1);
        expect(g.arrows).toHaveLength(3);
    });

    it('is safe over a loop the engine would refuse (one pass, no walk)', () => {
        const g = buildRuleGraph([rule('a', { nextRuleId: 'b' }), rule('b', { nextRuleId: 'a' })]);
        expect(g.arrows).toHaveLength(2);
        const pos = layoutRuleGraph(g);
        expect([...pos.keys()].sort()).toEqual(['a', 'b']);
    });
});

/** A random workspace of rules whose arrows point among themselves, sometimes at a missing one. */
const ids = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'];
const target = fc.option(fc.constantFrom(...ids, 'gone1'), { nil: null });
const workspace = fc
    .uniqueArray(fc.constantFrom(...ids), { minLength: 1, maxLength: ids.length })
    .chain((present) =>
        fc.tuple(
            ...present.map((id) =>
                fc.record({ next: target, otherwise: target, delay: fc.integer({ min: 0, max: 60 }) }).map((f) => rule(id, { nextRuleId: f.next, elseRuleId: f.otherwise, nextRuleDelayMinutes: f.delay })),
            ),
        ),
    );

describe('layoutRuleGraph', () => {
    it('places every card, never two at the same place, whatever the order of the rules', () => {
        fc.assert(
            fc.property(workspace, fc.integer(), (rules, seed) => {
                const g = buildRuleGraph(rules);
                const pos = layoutRuleGraph(g);
                expect([...pos.keys()].sort()).toEqual(g.cards.map((c) => c.id));
                const places = new Set([...pos.values()].map((p) => `${p.x},${p.y}`));
                expect(places.size).toBe(pos.size);
                // The same rules in another order lay out the same.
                const shuffled = [...rules].sort((a, b) => ((a.id.charCodeAt(1) * 31 + seed) % 7) - ((b.id.charCodeAt(1) * 31 + seed) % 7));
                expect(layoutRuleGraph(buildRuleGraph(shuffled))).toEqual(pos);
            }),
            { numRuns: 60 },
        );
    });

    it('does not overlap two cards', () => {
        fc.assert(
            fc.property(workspace, (rules) => {
                const g = buildRuleGraph(rules);
                const pos = layoutRuleGraph(g);
                const boxes = g.cards.map((c) => ({ ...pos.get(c.id)!, ...(c.kind === 'rule' ? RULE_CARD : GONE_CARD) }));
                for (let i = 0; i < boxes.length; i++) {
                    for (let j = i + 1; j < boxes.length; j++) {
                        const a = boxes[i]!;
                        const b = boxes[j]!;
                        const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
                        expect(apart).toBe(true);
                    }
                }
            }),
            { numRuns: 60 },
        );
    });

    it('lays the rules no arrow touches out in rows below the connected ones', () => {
        const g = buildRuleGraph([rule('a', { nextRuleId: 'b' }), rule('b'), rule('c'), rule('d'), rule('e'), rule('f')]);
        const pos = layoutRuleGraph(g);
        const connectedBottom = Math.max(pos.get('a')!.y, pos.get('b')!.y) + RULE_CARD.height;
        for (const id of ['c', 'd', 'e', 'f']) expect(pos.get(id)!.y).toBeGreaterThan(connectedBottom);
        expect(pos.get('c')!.y).toBe(pos.get('e')!.y);
        expect(pos.get('f')!.y).toBeGreaterThan(pos.get('c')!.y);
        // The Next rule is laid to the right of its source.
        expect(pos.get('b')!.x).toBeGreaterThan(pos.get('a')!.x);
    });
});

/** The page's answer to "which of this rule's action keys does the person lack" (RuleFlowView's). */
const lacking = (held: readonly PermissionKey[]) => (r: RuleGraphRule) => {
    const action = parseActionConfig(r.actionType, r.actionConfig);
    return action ? actionKeysFor(action).filter((k) => !held.includes(k)) : [];
};

describe('checkArrow', () => {
    const all = lacking(['work_items.edit', 'work_items.assign', 'work_items.comment', 'work_items.create', 'projects.view', 'goals.view']);

    it('refuses the rule itself, an unknown rule and an unchanged arrow', () => {
        const rules = [rule('a', { nextRuleId: 'b' }), rule('b')];
        expect(checkArrow(rules, { sourceId: 'a', branch: 'next', targetId: 'a' }, all)).toEqual({ ok: false, reason: 'SELF' });
        expect(checkArrow(rules, { sourceId: 'a', branch: 'next', targetId: 'zz' }, all)).toEqual({ ok: false, reason: 'UNKNOWN_RULE' });
        expect(checkArrow(rules, { sourceId: 'a', branch: 'next', targetId: 'b' }, all)).toEqual({ ok: false, reason: 'UNCHANGED' });
        expect(checkArrow(rules, { sourceId: 'a', branch: 'otherwise', targetId: 'b' }, all)).toEqual({ ok: true });
    });

    it("holds the save's scope rule: a project rule only from the same project", () => {
        const rules = [rule('w'), rule('p', { projectId: 'P' }), rule('q', { projectId: 'Q' }), rule('p2', { projectId: 'P' })];
        expect(checkArrow(rules, { sourceId: 'w', branch: 'next', targetId: 'p' }, all)).toEqual({ ok: false, reason: 'OUT_OF_SCOPE' });
        expect(checkArrow(rules, { sourceId: 'q', branch: 'next', targetId: 'p' }, all)).toEqual({ ok: false, reason: 'OUT_OF_SCOPE' });
        expect(checkArrow(rules, { sourceId: 'p2', branch: 'next', targetId: 'p' }, all)).toEqual({ ok: true });
        expect(checkArrow(rules, { sourceId: 'p', branch: 'next', targetId: 'w' }, all)).toEqual({ ok: true });
    });

    it('refuses an arrow that would lead back to its rule, through either branch', () => {
        const rules = [rule('a', { nextRuleId: 'b' }), rule('b', { elseRuleId: 'c' }), rule('c')];
        expect(checkArrow(rules, { sourceId: 'c', branch: 'next', targetId: 'a' }, all)).toEqual({ ok: false, reason: 'RULE_WOULD_CYCLE' });
        expect(checkArrow(rules, { sourceId: 'c', branch: 'otherwise', targetId: 'b' }, all)).toEqual({ ok: false, reason: 'RULE_WOULD_CYCLE' });
        expect(checkArrow(rules, { sourceId: 'a', branch: 'otherwise', targetId: 'c' }, all)).toEqual({ ok: true });
    });

    it("names the source action's keys the person does not hold (decision 617)", () => {
        const rules = [rule('a', { actionType: 'ADD_COMMENT', actionConfig: { body: 'Hi' } }), rule('b')];
        expect(checkArrow(rules, { sourceId: 'a', branch: 'next', targetId: 'b' }, lacking(['work_items.edit']))).toEqual({ ok: false, reason: 'ACTION_KEY_MISSING', keys: ['work_items.comment'] });
        expect(checkArrow(rules, { sourceId: 'b', branch: 'next', targetId: 'a' }, lacking([]))).toEqual({ ok: true });
    });

    it('walks the loop exactly as the save does (`chainWouldCycle`)', () => {
        fc.assert(
            fc.property(workspace, fc.constantFrom(...ids), fc.uniqueArray(fc.constantFrom(...ids), { maxLength: 2 }), (rules, from, targets) => {
                expect(arrowWouldCycle(rules, from, targets)).toBe(chainWouldCycle(rules, from, targets));
            }),
            { numRuns: 300 },
        );
    });
});
