'use client';

/**
 * The builder's "If" (sub-phase 5.1b; decision 619): conditions on the
 * item's current fields, in the work-item list's own filter toolbar and
 * grammar (a saved view's filter state), over the builder's own state, never
 * the address. Offered only for a trigger that names an item; custom-field
 * conditions are not offered (the workspace's view configuration carries
 * none), and "me" is never kept, since an automation is nobody's "me".
 *
 * Written fresh for Islestone, on the dashboard widget picker's pattern
 * (3.6d).
 */
import { useTranslations } from 'next-intl';
import { useEffect, useMemo } from 'react';

import { FilterToolbar } from '@/components/filters/FilterToolbar';
import { FilterProvider, useFilterContext, useFilters } from '@/components/ui/filter';
import { useMembers, useWorkConfig } from '@/components/work-items/data/use-work-config';
import { buildWorkItemFilterDefs } from '@/components/work-items/filter-defs';

const NO_SCOPE = {};

/** The conditions the toolbar's state makes: keys with values, no custom field, never "me". */
export function conditionsOfState(state: Readonly<Record<string, readonly string[]>>): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [key, values] of Object.entries(state)) {
        if (key.startsWith('cf.')) continue;
        const kept = values.filter((v) => v !== 'me');
        if (kept.length > 0) out[key] = [...kept];
    }
    return out;
}

export function ConditionsFields({ initial, onChange }: { initial: Record<string, string[]>; onChange: (conditions: Record<string, string[]>) => void }) {
    const tCond = useTranslations('automations.builder');
    const tDefs = useTranslations('workItems');
    const config = useWorkConfig();
    const { members } = useMembers();
    const defs = useMemo(() => buildWorkItemFilterDefs(config, members, NO_SCOPE, (k, v) => tDefs(k, v)), [config, members, tDefs]);
    const ctx = useFilterContext(defs.filters, defs.filterKeys, { syncUrl: false, initialState: initial });
    return (
        <section aria-labelledby="builder-if" className="space-y-default">
            <h2 id="builder-if" className="text-base font-semibold text-content-emphasis">
                {tCond('if')}
            </h2>
            <p className="text-xs text-content-muted">{tCond('conditionsHint')}</p>
            <FilterProvider value={ctx}>
                <ConditionsReporter onChange={onChange} />
                <FilterToolbar filters={defs.filters} />
            </FilterProvider>
        </section>
    );
}

function ConditionsReporter({ onChange }: { onChange: (conditions: Record<string, string[]>) => void }) {
    const { state } = useFilters();
    useEffect(() => {
        onChange(conditionsOfState(state));
    }, [state, onChange]);
    return null;
}
