'use client';

/**
 * "Updates paused" (sub-phase 4.3a; owner decision 432): a quiet chip beside
 * the bell while the tab's change-notice stream has been down for more than
 * 30 seconds, with the tooltip "Changes from others appear when the
 * connection returns". Nothing while connected, and nothing for a hidden
 * tab whose stream was closed on purpose. "Live updates" stays a description
 * in prose, never a status value (ADR 0006).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';

import { Tooltip } from '@inflect/ui/components/ui/tooltip';

import { useLiveUpdatesStatus } from './live-updates';

export function UpdatesPausedChip() {
    const { paused } = useLiveUpdatesStatus();
    const t = useTranslations('panels.liveUpdates');
    if (!paused) return null;
    return (
        <Tooltip content={t('pausedTooltip')}>
            <span
                role="status"
                tabIndex={0}
                aria-label={`${t('paused')}. ${t('pausedTooltip')}`}
                className="inline-flex items-center rounded-full border border-border-subtle px-2 py-0.5 text-xs text-content-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
            >
                {t('paused')}
            </span>
        </Tooltip>
    );
}
