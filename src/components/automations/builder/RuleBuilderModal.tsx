'use client';

/**
 * The rule builder (sub-phase 5.1b; the map's "The builder"): name,
 * workspace or project, the trigger and its filter, the conditions in the
 * list's filter toolbar, the action and its form, Next and Otherwise rules,
 * "Runs as Automation" with the keys it will hold, and Draft, On or Off. A
 * save by a person who lacks a key the action needs is stopped here naming
 * the key, and refused again by the server (decision 617). The server's
 * refusal is shown in the dialog. Loaded on demand from the Rules tab.
 *
 * Adapted from inflect-compliance's `src/components/processes/RuleBuilderModal.tsx`
 * (BUSL-1.1, PROVENANCE.md): its sections and save flow; the draft is the
 * pure `rule-draft.ts`, and the triggers, actions and words are Islestone's.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useMemo, useState, type FormEvent } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { useToast } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import type { AutomationRuleData } from '@/lib/automation/types';
import { draftFromRule, draftKeys, draftProblems, draftToBody, emptyDraft, triggerHasItem, type RuleDraft } from '@/lib/automation/rule-draft';
import type { PermissionKey } from '@/lib/security/permission-key';

import { automationRefusal, useAutomationWrites, type RuleSaveBody } from '../data/use-automations';
import type { BuilderTarget } from '../RulesView';
import { ActionFields } from './ActionFields';
import { ConditionsFields } from './ConditionsFields';
import { Choose, useBuilderOptions, type Option } from './pickers';
import { TriggerFields } from './TriggerFields';

export interface RuleBuilderModalProps {
    target: BuilderTarget;
    rules: readonly AutomationRuleData[];
    heldKeys: readonly PermissionKey[];
    onClose: () => void;
    onSaved: (rule: AutomationRuleData) => void;
}

/** The rules a rule may name as Next or Otherwise: live, not itself, and in scope (a workspace rule names only workspace rules). */
export function chainOptions(rules: readonly AutomationRuleData[], self: string | null, projectId: string | null): Option[] {
    return rules.filter((r) => r.id !== self && (r.projectId === null || (projectId !== null && r.projectId === projectId))).map((r) => ({ value: r.id, label: r.name }));
}

export function RuleBuilderModal({ target, rules, heldKeys, onClose, onSaved }: RuleBuilderModalProps) {
    const t = useTranslations('automations.builder');
    const tTop = useTranslations('automations');
    const toast = useToast();
    const writes = useAutomationWrites();
    const opts = useBuilderOptions();
    const editing = target.mode === 'edit' ? target.rule : null;
    const [draft, setDraft] = useState<RuleDraft>(() => (target.mode === 'edit' ? draftFromRule(target.rule) : (target.draft ?? emptyDraft())));
    const [refusal, setRefusal] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const itemTrigger = triggerHasItem(draft.triggerEvent);
    const problems = draftProblems(draft);
    const keys = draftKeys(draft, heldKeys);
    const scopeOptions = useMemo<Option[]>(() => [{ value: '', label: tTop('scopeWorkspace') }, ...opts.projects], [opts.projects, tTop]);
    const chain = useMemo(() => chainOptions(rules, editing?.id ?? null, draft.projectId), [rules, editing, draft.projectId]);
    const setConditions = useCallback((conditions: Record<string, string[]>) => setDraft((d) => ({ ...d, conditions })), []);
    const blocked = problems.length > 0 || keys.missing.length > 0;

    const save = async (e: FormEvent) => {
        e.preventDefault();
        if (blocked) return;
        setSaving(true);
        setRefusal(null);
        try {
            const body = draftToBody(draft, { includeProject: !editing }) as RuleSaveBody;
            const saved = editing ? await writes.update(editing, body) : await writes.create(body);
            toast.success(editing ? t('saved') : t('created'));
            onSaved(saved);
        } catch (err) {
            setRefusal(automationRefusal(err, t('failed')));
        } finally {
            setSaving(false);
        }
    };

    const close = () => onClose();
    const title = editing ? t('editTitle') : t('createTitle');

    return (
        <Modal
            showModal
            setShowModal={(v) => {
                const next = typeof v === 'function' ? v(true) : v;
                if (!next) close();
            }}
            title={title}
            onClose={close}
            size="xl"
        >
            <Modal.Header title={title} description={t('description')} />
            <Modal.Form onSubmit={(e) => void save(e)}>
                <Modal.Body>
                    <div className="space-y-section" data-testid="automation-rule-builder">
                        <section aria-labelledby="builder-about" className="space-y-default">
                            <h2 id="builder-about" className="text-base font-semibold text-content-emphasis">
                                {t('about')}
                            </h2>
                            <FormField label={t('name')} required>
                                <Input id="builder-name" value={draft.name} maxLength={120} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
                            </FormField>
                            <FormField label={t('ruleDescription')}>
                                <Textarea id="builder-description" value={draft.description} maxLength={1000} rows={2} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
                            </FormField>
                            <FormField label={t('scope')} description={editing ? t('scopeFixed') : t('scopeHint')}>
                                <Choose
                                    id="builder-scope"
                                    value={draft.projectId ?? ''}
                                    options={scopeOptions}
                                    placeholder={tTop('scopeWorkspace')}
                                    disabled={!!editing}
                                    onChange={(v) => setDraft({ ...draft, projectId: v || null, nextRuleId: '', elseRuleId: '' })}
                                />
                            </FormField>
                        </section>
                        <TriggerFields draft={draft} setDraft={setDraft} opts={opts} />
                        {itemTrigger && <ConditionsFields key={draft.triggerEvent} initial={draft.conditions} onChange={setConditions} />}
                        <ActionFields draft={draft} setDraft={setDraft} opts={opts} itemTrigger={itemTrigger} webhooks={heldKeys.includes('integrations.manage')} />
                        <section aria-labelledby="builder-after" className="space-y-default">
                            <h2 id="builder-after" className="text-base font-semibold text-content-emphasis">
                                {t('after')}
                            </h2>
                            <p className="text-xs text-content-muted">{t('afterHint')}</p>
                            <div className="grid gap-default sm:grid-cols-2">
                                <FormField label={t('nextRule')}>
                                    <Choose id="builder-next" value={draft.nextRuleId} options={chain} placeholder={t('noRule')} onChange={(v) => setDraft({ ...draft, nextRuleId: v })} />
                                </FormField>
                                <FormField label={t('elseRule')}>
                                    <Choose id="builder-else" value={draft.elseRuleId} options={chain} placeholder={t('noRule')} onChange={(v) => setDraft({ ...draft, elseRuleId: v })} />
                                </FormField>
                                <FormField label={t('delay')} description={t('delayHint')}>
                                    <Input id="builder-delay" type="number" min={0} max={10080} value={draft.nextRuleDelayMinutes} onChange={(e) => setDraft({ ...draft, nextRuleDelayMinutes: e.target.value })} />
                                </FormField>
                                <FormField label={t('timeout')} description={t('timeoutHint')}>
                                    <Input id="builder-timeout" type="number" min={1} max={1440} value={draft.timeoutMinutes} onChange={(e) => setDraft({ ...draft, timeoutMinutes: e.target.value })} />
                                </FormField>
                                <FormField label={t('rulePriority')} description={t('rulePriorityHint')}>
                                    <Input id="builder-priority" type="number" min={-1000} max={1000} value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: e.target.value })} />
                                </FormField>
                            </div>
                        </section>
                        <section aria-labelledby="builder-runs-as" className="space-y-tight" data-testid="builder-runs-as">
                            <h2 id="builder-runs-as" className="text-base font-semibold text-content-emphasis">
                                {t('runsAs')}
                            </h2>
                            <p className="text-sm">{t('runsAsAutomation')}</p>
                            <p className="text-sm text-content-muted">{keys.needs.length > 0 ? t('keys', { keys: keys.needs.join(', ') }) : t('noKeys')}</p>
                            {keys.missing.length > 0 && (
                                <p role="alert" className="text-sm text-content-error">
                                    {t('missingKeys', { keys: keys.missing.join(', ') })}
                                </p>
                            )}
                        </section>
                        <fieldset className="space-y-tight">
                            <legend className="text-base font-semibold text-content-emphasis">{t('status')}</legend>
                            <RadioGroup value={draft.status} onValueChange={(v) => setDraft({ ...draft, status: v as RuleDraft['status'] })}>
                                {(editing ? (['DRAFT', 'ENABLED', 'DISABLED'] as const) : (['DRAFT', 'ENABLED'] as const)).map((s) => (
                                    <label key={s} className="flex items-center gap-tight text-sm" htmlFor={`builder-status-${s}`}>
                                        <RadioGroupItem id={`builder-status-${s}`} value={s} />
                                        {tTop(`status.${s}`)}
                                    </label>
                                ))}
                            </RadioGroup>
                        </fieldset>
                        {problems.length > 0 && (
                            <ul className="list-disc pl-5 text-sm text-content-muted" aria-label={t('stillNeeded')}>
                                {problems.map((p) => (
                                    <li key={p}>{t(`problems.${p}`)}</li>
                                ))}
                            </ul>
                        )}
                        {refusal && (
                            <p role="alert" className="text-sm text-content-error">
                                {refusal}
                            </p>
                        )}
                    </div>
                </Modal.Body>
                <Modal.Footer>
                    <Modal.Actions>
                        <Button type="button" variant="secondary" onClick={close} text={t('cancel')} />
                        <Button type="submit" variant="primary" loading={saving} disabled={blocked} text={editing ? t('save') : t('create')} />
                    </Modal.Actions>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}
