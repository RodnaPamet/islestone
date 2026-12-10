'use client';

/**
 * "Here now" (sub-phase 4.3c; owner decisions 433 and 435; ADR 0006,
 * "Presence"): the people who have this item or page open besides the
 * viewer, up to five avatars, then "+N". Each is named, with what they are
 * doing on an item ("Viewing", "Editing the description", "Writing a
 * comment"), on hover and focus and to a screen reader; an idle person (their
 * tab hidden for 2 minutes) shows dimmed and is said to be away. Renders
 * nothing while nobody else is here.
 *
 * Presentational: the people come from `hereNowPeople` (`src/lib/collab/presence.ts`).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';

import { Tooltip } from '@inflect/ui/components/ui/tooltip';
import { cn } from '@inflect/ui/lib/cn';

import { InitialsAvatar } from '@/components/ui/initials-avatar';
import type { HereNowPeople, HereNowPerson } from '@/lib/collab/presence';

export function HereNow({ people }: { people: HereNowPeople }) {
    const t = useTranslations('panels.hereNow');
    if (people.shown.length === 0) return null;
    const describe = (p: HereNowPerson): string => {
        const name = p.name || '—';
        if (p.doing) {
            const doing = t(p.doing);
            return p.idle ? t('personDoingAway', { name, doing }) : t('personDoing', { name, doing });
        }
        return p.idle ? t('personAway', { name }) : t('person', { name });
    };
    const moreLabel = t('moreLabel', { count: people.more.length, names: people.more.map(describe).join(', ') });
    return (
        <div role="group" aria-label={t('label')} className="inline-flex items-center" data-testid="here-now">
            <ul className="flex items-center -space-x-1">
                {people.shown.map((p) => {
                    const label = describe(p);
                    return (
                        <li key={p.userId} data-testid="here-now-person" data-user-id={p.userId} data-idle={p.idle ? 'true' : 'false'}>
                            <Tooltip content={label}>
                                <span
                                    tabIndex={0}
                                    role="img"
                                    aria-label={label}
                                    className={cn(
                                        'inline-flex rounded-full ring-2 ring-bg-default focus-visible:outline-none focus-visible:ring-ring',
                                        p.idle && 'opacity-50',
                                    )}
                                >
                                    <InitialsAvatar value={p.name} size="md" />
                                </span>
                            </Tooltip>
                        </li>
                    );
                })}
                {people.more.length > 0 && (
                    <li data-testid="here-now-more">
                        <Tooltip content={moreLabel}>
                            <span
                                tabIndex={0}
                                role="img"
                                aria-label={moreLabel}
                                className="inline-flex h-8 min-w-8 items-center justify-center rounded-full bg-bg-subtle px-1 text-[11px] font-semibold text-content-emphasis ring-2 ring-bg-default focus-visible:outline-none focus-visible:ring-ring"
                            >
                                {t('more', { count: people.more.length })}
                            </span>
                        </Tooltip>
                    </li>
                )}
            </ul>
        </div>
    );
}
