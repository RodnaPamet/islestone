'use client';

/**
 * The builder's choosers (sub-phase 5.1b): one and many on the shared
 * `Combobox`, each labelled through `FormField`, and the option lists the
 * builder reads from the page's view configuration and the roster. Options
 * come from the server's configuration, never from loaded rows.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useMemo } from 'react';

import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { memberLabel, useMembers, useWorkConfig } from '@/components/work-items/data/use-work-config';
import { WORKFLOW_STATE_CATEGORIES } from '@/app-layer/domain/workflow-state';
import { WORK_ITEM_PRIORITIES } from '@/lib/automation/action-config';

export interface Option {
    value: string;
    label: string;
}

export function Choose({ id, value, options, onChange, placeholder, disabled }: { id: string; value: string; options: readonly Option[]; onChange: (v: string) => void; placeholder: string; disabled?: boolean }) {
    const opts = useMemo<ComboboxOption[]>(() => options.map((o) => ({ value: o.value, label: o.label })), [options]);
    return (
        <Combobox
            id={id}
            selected={opts.find((o) => o.value === value) ?? null}
            setSelected={(o) => onChange(o?.value ?? '')}
            options={opts}
            placeholder={placeholder}
            disabled={disabled}
        />
    );
}

export function ChooseMany({ id, values, options, onChange, placeholder }: { id: string; values: readonly string[]; options: readonly Option[]; onChange: (v: string[]) => void; placeholder: string }) {
    const opts = useMemo<ComboboxOption[]>(() => options.map((o) => ({ value: o.value, label: o.label })), [options]);
    return (
        <Combobox
            id={id}
            multiple
            selected={opts.filter((o) => values.includes(o.value))}
            setSelected={(chosen) => onChange(chosen.map((o) => o.value))}
            options={opts}
            placeholder={placeholder}
        />
    );
}

/** Every option list the builder offers, from the page's view configuration and the roster. */
export function useBuilderOptions() {
    const tOpts = useTranslations('automations');
    const config = useWorkConfig();
    const { members } = useMembers();
    return useMemo(() => {
        const teamName = new Map(config.teams.map((t) => [t.id, t.name]));
        const stateLabel = (s: { name: string; teamId: string }) => (teamName.has(s.teamId) ? `${s.name} (${teamName.get(s.teamId)})` : s.name);
        const projects = config.projects.filter((p) => !p.archived).map((p) => ({ value: p.id, label: `${p.name} (${p.keyPrefix})` }));
        return {
            projects,
            teams: config.teams.map((t) => ({ value: t.id, label: t.name })),
            types: config.types.map((t) => ({ value: t.id, label: t.name })),
            states: config.states.map((s) => ({ value: s.id, label: stateLabel(s) })),
            statesOfProject: (projectId: string) => {
                const teamId = config.projectById.get(projectId)?.teamId;
                return teamId ? config.statesOfTeam(teamId).map((s) => ({ value: s.id, label: s.name })) : [];
            },
            labels: config.labels.map((l) => ({ value: l.id, label: l.name })),
            cycles: (config.cycles ?? []).filter((c) => c.status !== 'completed').map((c) => ({ value: c.id, label: c.name?.trim() || `#${c.number} (${teamName.get(c.teamId) ?? ''})` })),
            milestones: (projectId: string | null) =>
                (config.milestones ?? []).filter((m) => !projectId || m.projectId === projectId).map((m) => ({ value: m.id, label: m.name })),
            goals: (config.goals ?? []).map((g) => ({ value: g.id, label: g.title })),
            members: members.map((m) => ({ value: m.id, label: memberLabel(m) ?? m.id })),
            categories: WORKFLOW_STATE_CATEGORIES.map((c) => ({ value: c, label: tOpts(`categories.${c}`) })),
            priorities: WORK_ITEM_PRIORITIES.map((p) => ({ value: p, label: tOpts(`priorities.${p}`) })),
            hasConfig: config.projects.length > 0 || config.teams.length > 0,
        };
    }, [config, members, tOpts]);
}

export type BuilderOptions = ReturnType<typeof useBuilderOptions>;
