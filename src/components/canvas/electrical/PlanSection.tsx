'use client';

/**
 * The plan of an electrical design canvas (sub-phase 4.6e; owner decision
 * 414; `docs/electrical.md`, "The array layout and the underlay"), in the
 * side panel's Symbols view:
 *
 *   - "Array layout": a new layout at the middle of the view.
 *   - "Add underlay": a roof or site photo or plan, uploaded as one of the
 *     canvas page's embedded images through 4.4c's path, placed under
 *     everything and locked; "Unlock underlay" / "Lock underlay" for moving
 *     or resizing it.
 *   - The scale: "Set scale" turns on the measuring tool; the person draws
 *     one line across something whose length they know, types that length
 *     in metres and sets it. The scale itself (canvas units per metre) can
 *     also be typed or taken off. Every array layout is drawn again at it.
 *
 * No tldraw: the panel's callbacks reach the editor. Written fresh for
 * Islestone.
 */
import { useTranslations } from 'next-intl';
import { useId, useRef, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import {
    SCALE_FIELDS,
} from '@/lib/electrical/spec';
import { MEASURED_LENGTH_FIELD } from '@/lib/electrical/array-layout-spec';

import { NumberValue } from './ElectricalFields';

export interface PlanSectionProps {
    editable: boolean;
    /** The drawing's scale: canvas units per metre, or none. */
    scale: number | undefined;
    onScaleChange: (unitsPerMetre: number | undefined) => void;
    measureToolActive: boolean;
    onMeasureTool: () => void;
    /** The measured line's length in canvas units once it is drawn, else `null`. */
    measuredUnits: number | null;
    /** Set the scale from the measured line's length in metres; `false` when it gives no scale within bounds. */
    onSetScaleFromLine: (metres: number) => boolean;
    onCancelMeasure: () => void;
    /** How many underlays the drawing has, and whether every one is locked. */
    underlays: number;
    underlaysLocked: boolean;
    onLockUnderlays: (locked: boolean) => void;
    /** Upload images as underlays; `null` when the canvas takes no images. */
    onAddUnderlay: ((files: File[]) => void) | null;
    onPlaceArrayLayout: () => void;
}

const UNDERLAY_TYPES = 'image/png,image/jpeg,image/gif,image/webp';

export function PlanSection(props: PlanSectionProps) {
    const t = useTranslations('electrical.plan');
    const headingId = useId();
    const fileRef = useRef<HTMLInputElement>(null);
    const [metres, setMetres] = useState<number | undefined>(undefined);
    const [refused, setRefused] = useState(false);
    return (
        <section aria-labelledby={headingId} className="space-y-tight border-b border-border-subtle p-3" data-testid="electrical-plan">
            <h3 id={headingId} className="text-sm font-semibold text-content-emphasis">
                {t('heading')}
            </h3>
            {props.editable && (
                <>
                    <Button variant="secondary" size="sm" text={t('arrayLayout')} onClick={props.onPlaceArrayLayout} data-testid="electrical-place-array-layout" />
                    {props.onAddUnderlay && (
                        <>
                            <Button variant="secondary" size="sm" text={t('addUnderlay')} onClick={() => fileRef.current?.click()} data-testid="electrical-add-underlay" />
                            <input
                                ref={fileRef}
                                type="file"
                                accept={UNDERLAY_TYPES}
                                className="sr-only"
                                tabIndex={-1}
                                aria-hidden
                                data-testid="electrical-underlay-input"
                                onChange={(e) => {
                                    const files = Array.from(e.target.files ?? []);
                                    e.target.value = '';
                                    if (files.length > 0) props.onAddUnderlay?.(files);
                                }}
                            />
                        </>
                    )}
                    {props.underlays > 0 && (
                        <Button
                            variant="secondary"
                            size="sm"
                            text={props.underlaysLocked ? t('unlockUnderlay', { count: props.underlays }) : t('lockUnderlay', { count: props.underlays })}
                            onClick={() => props.onLockUnderlays(!props.underlaysLocked)}
                            data-testid="electrical-underlay-lock"
                        />
                    )}
                </>
            )}
            <p className="text-xs text-content-muted" data-testid="electrical-scale-status">
                {props.scale === undefined ? t('noScale') : t('scaleIs', { value: props.scale })}
            </p>
            {props.editable && (
                <>
                    <Button
                        variant={props.measureToolActive ? 'primary' : 'secondary'}
                        size="sm"
                        text={t('setScale')}
                        aria-pressed={props.measureToolActive}
                        onClick={props.onMeasureTool}
                        data-testid="electrical-measure-tool"
                    />
                    <p className="text-xs text-content-muted">{t('setScaleHint')}</p>
                    {props.measuredUnits !== null && (
                        <div className="space-y-tight" data-testid="electrical-measured">
                            <p role="status" className="text-xs text-content-default">
                                {t('measured', { units: Math.round(props.measuredUnits * 10) / 10 })}
                            </p>
                            <NumberValue
                                id="electrical-measured-length"
                                label={t('length')}
                                spec={MEASURED_LENGTH_FIELD}
                                value={metres}
                                editable
                                onCommit={(value) => {
                                    setMetres(value);
                                    setRefused(false);
                                }}
                            />
                            {refused && (
                                <p role="alert" className="text-xs text-content-error">
                                    {t('lengthRefused')}
                                </p>
                            )}
                            <div className="flex gap-1">
                                <Button
                                    variant="primary"
                                    size="sm"
                                    text={t('applyScale')}
                                    disabled={metres === undefined}
                                    onClick={() => {
                                        if (metres === undefined) return;
                                        if (props.onSetScaleFromLine(metres)) {
                                            setMetres(undefined);
                                            setRefused(false);
                                        } else {
                                            setRefused(true);
                                        }
                                    }}
                                    data-testid="electrical-apply-scale"
                                />
                                <Button variant="secondary" size="sm" text={t('cancelMeasure')} onClick={props.onCancelMeasure} />
                            </div>
                        </div>
                    )}
                </>
            )}
            <NumberValue
                id="electrical-scale"
                label={t('scale')}
                description={t('scaleHint')}
                spec={SCALE_FIELDS.unitsPerMetre}
                value={props.scale}
                editable={props.editable}
                onCommit={props.onScaleChange}
            />
        </section>
    );
}
