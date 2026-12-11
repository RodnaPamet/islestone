/**
 * What a conductor may be bound by (sub-phase 4.6c's fix of 4.6a): tldraw asks
 * both shapes' utils before it creates a binding (`Editor.canBindShapes`), so
 * a conductor util refusing every binding made tldraw drop each terminal
 * binding the starter or a dragged end asked for, and no conductor was ever
 * joined in a live editor. A conductor takes its own ends' terminal bindings
 * and nothing else; an arrow never binds to it. The end to end case is the
 * checks step of `tests/e2e/electrical.spec.ts` (the starter connected).
 */
import { conductorCanBind } from '@/components/canvas/electrical/electrical-tldraw';
import { CONDUCTOR_SHAPE_TYPE, ELECTRICAL_SHAPE_TYPE, TERMINAL_BINDING_TYPE } from '@/lib/electrical/spec';

describe('conductorCanBind', () => {
    it("takes its own ends' terminal bindings", () => {
        expect(conductorCanBind({ fromShapeType: CONDUCTOR_SHAPE_TYPE, bindingType: TERMINAL_BINDING_TYPE })).toBe(true);
    });

    it('takes no other binding, and is never bound to', () => {
        expect(conductorCanBind({ fromShapeType: 'arrow', bindingType: 'arrow' })).toBe(false);
        expect(conductorCanBind({ fromShapeType: CONDUCTOR_SHAPE_TYPE, bindingType: 'arrow' })).toBe(false);
        expect(conductorCanBind({ fromShapeType: ELECTRICAL_SHAPE_TYPE, bindingType: TERMINAL_BINDING_TYPE })).toBe(false);
    });
});
