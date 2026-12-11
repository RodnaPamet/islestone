'use client';

/**
 * "New canvas"'s kind choice (sub-phase 4.6a; owner decisions 401 and 412;
 * `docs/electrical.md`, "The canvas kind"): Whiteboard, Electrical design,
 * or the Solar single-line diagram starter. Shown only where the server
 * offers electrical design (`canvasKindOffer`), and loaded on demand by
 * `PageTitleDialog` (`React.lazy`), so the page tree's first load carries
 * neither it nor the radio group's code (`scripts/first-load-js.mjs`).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';

import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';

export const CANVAS_CHOICES = ['whiteboard', 'electricalDesign', 'solar-sld'] as const;
export type CanvasChoice = (typeof CANVAS_CHOICES)[number];

export default function CanvasKindChoice({ value, onChange }: { value: CanvasChoice; onChange: (choice: CanvasChoice) => void }) {
    const tChoice = useTranslations('pages.form');
    return (
        <fieldset className="space-y-tight" data-testid="canvas-kind-choice">
            <legend className="text-sm font-medium text-content-emphasis">{tChoice('canvasKind')}</legend>
            <RadioGroup value={value} onValueChange={(v) => onChange(v as CanvasChoice)}>
                {CANVAS_CHOICES.map((c) => (
                    <label key={c} className="flex items-start gap-tight text-sm" htmlFor={`canvas-kind-${c}`}>
                        <RadioGroupItem id={`canvas-kind-${c}`} value={c} className="mt-0.5" />
                        <span>
                            <span className="block text-content-default">{tChoice(`canvasKinds.${c}.label`)}</span>
                            <span className="block text-xs text-content-muted">{tChoice(`canvasKinds.${c}.hint`)}</span>
                        </span>
                    </label>
                ))}
            </RadioGroup>
        </fieldset>
    );
}
