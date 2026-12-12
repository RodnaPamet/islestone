'use client';

/**
 * The template library (sub-phase 5.1b): rules to start from, by category.
 * Choosing one opens the builder filled with it; nothing is saved until the
 * person saves the rule. Loaded on demand from the Rules tab.
 *
 * Adapted from inflect-compliance's `src/components/processes/TemplateLibraryModal.tsx`
 * (BUSL-1.1, PROVENANCE.md): templates by category, each filling the
 * builder; no templates route (the library is in code).
 */
import { useTranslations } from 'next-intl';

import { Button } from '@inflect/ui/components/ui/button';
import { Modal } from '@/components/ui/modal';
import type { RuleDraft } from '@/lib/automation/rule-draft';
import { AUTOMATION_TEMPLATE_CATEGORIES, AUTOMATION_TEMPLATES, draftFromTemplate } from '@/lib/automation/templates';

export function TemplateLibrary({ onClose, onChoose }: { onClose: () => void; onChoose: (draft: RuleDraft) => void }) {
    const t = useTranslations('automations.templates');
    return (
        <Modal showModal setShowModal={(v) => {
                const next = typeof v === 'function' ? v(true) : v;
                if (!next) onClose();
            }} title={t('title')} onClose={onClose} size="lg">
            <Modal.Header title={t('title')} description={t('description')} />
            <Modal.Body>
                <div className="space-y-section" data-testid="automation-templates">
                    {AUTOMATION_TEMPLATE_CATEGORIES.map((category) => (
                        <section key={category} aria-labelledby={`automation-templates-${category}`} className="space-y-default">
                            <h2 id={`automation-templates-${category}`} className="text-base font-semibold text-content-emphasis">
                                {t(`categories.${category}`)}
                            </h2>
                            <ul className="space-y-default">
                                {AUTOMATION_TEMPLATES.filter((tpl) => tpl.category === category).map((tpl) => (
                                    <li key={tpl.id} className="flex items-start justify-between gap-default rounded-md border border-border-subtle p-3">
                                        <div className="space-y-tight">
                                            <p className="text-sm font-medium text-content-emphasis">{t(`items.${tpl.id}.name`)}</p>
                                            <p className="text-sm text-content-muted">{t(`items.${tpl.id}.description`)}</p>
                                        </div>
                                        <Button
                                            variant="secondary"
                                            text={t('use')}
                                            aria-label={t('useNamed', { name: t(`items.${tpl.id}.name`) })}
                                            onClick={() =>
                                                onChoose(
                                                    draftFromTemplate(tpl, {
                                                        name: t(`items.${tpl.id}.name`),
                                                        description: t(`items.${tpl.id}.description`),
                                                        text: t(`items.${tpl.id}.text`),
                                                    }),
                                                )
                                            }
                                        />
                                    </li>
                                ))}
                            </ul>
                        </section>
                    ))}
                </div>
            </Modal.Body>
        </Modal>
    );
}
