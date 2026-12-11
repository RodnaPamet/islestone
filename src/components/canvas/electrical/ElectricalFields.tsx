'use client';

/**
 * A typed number field of the electrical side panel (sub-phase 4.6a; moved
 * here in 4.6c so the inspector and the checks' design basis share it): the
 * value with its unit and bounds, parsed with a decimal point or comma,
 * nothing committed until it parses within its bounds. No tldraw here.
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useState, type KeyboardEvent } from 'react';

import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { parseFieldNumber } from '@/lib/electrical/equipment';
import type { ElectricalFieldSpec } from '@/lib/electrical/spec';

const commitOnEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') e.currentTarget.blur();
};

export function NumberValue({
    id,
    label,
    description,
    spec,
    value,
    editable,
    onCommit,
}: {
    id: string;
    label: string;
    description?: string;
    spec: Extract<ElectricalFieldSpec, { kind: 'number' }>;
    value: number | undefined;
    editable: boolean;
    onCommit: (value: number | undefined) => void;
}) {
    const tNumber = useTranslations('electrical.inspector');
    const tUnits = useTranslations('electrical.units');
    const [draft, setDraft] = useState<string | null>(null);
    const [problem, setProblem] = useState<'number' | 'whole' | 'range' | null>(null);
    // A count or a ratio has no unit to show.
    const unit = spec.unit === 'count' || spec.unit === 'ratio' ? '' : tUnits(spec.unit);
    const shown = draft ?? (value === undefined ? '' : String(value));
    const error =
        problem === 'range'
            ? tNumber('outOfRange', { min: spec.min, max: spec.max, unit })
            : problem === 'whole'
              ? tNumber('wholeNumber')
              : problem === 'number'
                ? tNumber('notANumber')
                : undefined;
    return (
        <FormField label={unit ? `${label} (${unit})` : label} description={description} error={error}>
            <Input
                id={id}
                inputMode="decimal"
                value={shown}
                disabled={!editable}
                onChange={(e) => {
                    setDraft(e.target.value);
                    setProblem(null);
                }}
                onKeyDown={commitOnEnter}
                onBlur={() => {
                    if (draft === null) return;
                    const parsed = parseFieldNumber(draft, spec);
                    if (!parsed.ok) {
                        setProblem(parsed.problem);
                        return;
                    }
                    setDraft(null);
                    if (parsed.value !== value) onCommit(parsed.value);
                }}
            />
        </FormField>
    );
}
