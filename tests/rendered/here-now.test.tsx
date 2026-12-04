/**
 * "Here now" (sub-phase 4.3c; owner decisions 433 and 435; ADR 0006,
 * "Presence"): up to five people, then "+N"; each named, with what they are
 * doing on an item, to hover, focus and a screen reader; an idle person
 * dimmed and said to be away; nothing while nobody else is here; no axe
 * violations.
 */
import { render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';

import { TooltipProvider } from '@inflect/ui/components/ui/tooltip';

import { HereNow } from '@/components/presence/HereNow';
import type { HereNowPerson } from '@/lib/collab/presence';

const person = (userId: string, name: string, extra: Partial<HereNowPerson> = {}): HereNowPerson => ({ userId, name, color: '#000', doing: 'viewing', idle: false, ...extra });

function show(shown: HereNowPerson[], more: HereNowPerson[] = []) {
    return render(
        <TooltipProvider>
            <HereNow people={{ shown, more }} />
        </TooltipProvider>,
    );
}

describe('Here now', () => {
    it('renders nothing while nobody else is here', () => {
        const { container } = show([]);
        expect(container).toBeEmptyDOMElement();
    });

    it('names each person with what they are doing, and an idle one as away and dimmed', async () => {
        const { container } = show([
            person('a', 'Ana Ivanova', { doing: 'editingDescription' }),
            person('b', 'Boris', { doing: 'writingComment' }),
            person('c', 'Cvetan', { idle: true }),
        ]);
        const group = screen.getByRole('group', { name: 'Here now' });
        expect(within(group).getByRole('img', { name: 'Ana Ivanova: Editing the description' })).toBeInTheDocument();
        expect(within(group).getByRole('img', { name: 'Boris: Writing a comment' })).toBeInTheDocument();
        const away = within(group).getByRole('img', { name: 'Cvetan: Viewing (away)' });
        expect(away.className).toMatch(/opacity-50/);
        expect(within(group).getAllByRole('img')).toHaveLength(3);
        for (const img of within(group).getAllByRole('img')) expect(img).toHaveAttribute('tabindex', '0');
        expect(await axe(container)).toHaveNoViolations();
    });

    it('says only who on a page, and the rest after five as "+N" with their names', () => {
        const shown = ['A', 'B', 'C', 'D', 'E'].map((n) => person(n, n, { doing: null }));
        const more = [person('F', 'Fay', { doing: null }), person('G', 'Gus', { doing: null, idle: true })];
        show(shown, more);
        const group = screen.getByRole('group', { name: 'Here now' });
        expect(within(group).getByRole('img', { name: 'A' })).toBeInTheDocument();
        const plus = within(group).getByRole('img', { name: '2 more: Fay, Gus (away)' });
        expect(plus).toHaveTextContent('+2');
        expect(within(group).getAllByRole('img')).toHaveLength(6);
    });
});
