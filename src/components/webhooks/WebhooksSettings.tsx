'use client';

/**
 * Settings → Webhooks (sub-phase 5.2c; docs/webhooks.md; ADR 0020).
 *
 * The workspace's webhooks, each with its host, its events, the workspace or
 * the one project it serves, whether it is on, on hold (and why, with the
 * events it did not send) and when it last answered. "Webhook" adds one
 * (a name, an https URL, the events, the workspace or one project); its
 * signing secret is shown once with a copy button and the sentence that it
 * will not be shown again. Each webhook: "Delivery log", Edit, "Turn on" or
 * "Turn off", "Send test", "Replace secret" (the old secret keeps signing for
 * 24 hours) and Delete through the undo toast. What the page offers comes
 * from the server (`webhookAffordances`); nothing here asks a role or a key.
 *
 * Written fresh for Islestone, on the shape of Settings → API keys.
 */
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useMemo, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Plus } from '@inflect/ui/components/ui/icons/nucleo';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { SettingsFormModal } from '@/components/settings/SettingsFormModal';
import { Checkbox } from '@/components/ui/checkbox';
import { CopyButton } from '@/components/ui/copy-button';
import { FormField } from '@/components/ui/form-field';
import { useToast } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { StatusBadge } from '@/components/ui/status-badge';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { useTenantHref } from '@/lib/tenant-context-provider';
import { eventGroupOf, publicEventName, WEBHOOK_EVENT_NAMES } from '@/lib/webhooks/events';
import { WEBHOOK_LIMITS, type WebhookAffordances, type WebhookData, type WebhookWithSecret } from '@/lib/webhooks/types';

import { useWebhook, useWebhookProjects, useWebhooks, useWebhookWrites, type WebhookBody } from './data/use-webhooks';

/** The catalogue's events grouped by what they are about, in the catalogue's order. */
function eventGroups(): Array<{ group: string; events: string[] }> {
    const groups: Array<{ group: string; events: string[] }> = [];
    for (const name of WEBHOOK_EVENT_NAMES) {
        const group = eventGroupOf(name);
        const last = groups[groups.length - 1];
        const found = groups.find((g) => g.group === group) ?? null;
        if (found) found.events.push(name);
        else if (last && last.group === group) last.events.push(name);
        else groups.push({ group, events: [name] });
    }
    return groups;
}

export function WebhookStatus({ webhook }: { webhook: Pick<WebhookData, 'status' | 'heldAt'> }) {
    const tStatus = useTranslations('settings.webhooks');
    if (webhook.heldAt) {
        return (
            <StatusBadge variant="warning" icon={null}>
                {tStatus('stateHeld')}
            </StatusBadge>
        );
    }
    return (
        <StatusBadge variant={webhook.status === 'ENABLED' ? 'success' : 'neutral'} icon={null}>
            {webhook.status === 'ENABLED' ? tStatus('stateOn') : tStatus('stateOff')}
        </StatusBadge>
    );
}

/** Why a webhook is on hold, by a literal key (`i18n-keys-resolve` reads them). */
function useHoldText() {
    const tHold = useTranslations('settings.webhooks.hold');
    return (webhook: WebhookData): string | null => {
        switch (webhook.holdReason) {
            case 'REPEATED_FAILURES':
                return tHold('REPEATED_FAILURES', { days: WEBHOOK_LIMITS.holdAfterDays, failures: WEBHOOK_LIMITS.holdAfterFailures });
            case 'PROJECT_ARCHIVED':
                return tHold('PROJECT_ARCHIVED');
            case 'URL_REFUSED':
                return tHold('URL_REFUSED');
            default:
                return null;
        }
    };
}

function WebhookRow({
    webhook,
    affordances,
    onEdit,
    onReplace,
    onDelete,
}: {
    webhook: WebhookData;
    affordances: WebhookAffordances;
    onEdit: () => void;
    onReplace: () => void;
    onDelete: () => void;
}) {
    const tRow = useTranslations('settings.webhooks');
    const tenantHref = useTenantHref();
    const toast = useToast();
    const writes = useWebhookWrites();
    const holdText = useHoldText();
    const [busy, setBusy] = useState<'toggle' | 'test' | null>(null);
    const headingId = `webhook-${webhook.id}`;
    const on = webhook.status === 'ENABLED' && !webhook.heldAt;
    const hold = holdText(webhook);

    const toggle = async () => {
        setBusy('toggle');
        const result = await writes.update(webhook, { status: on ? 'DISABLED' : 'ENABLED' });
        setBusy(null);
        if ('refusal' in result) toast.error(result.refusal);
        else toast.success(on ? tRow('turnedOff', { name: webhook.name }) : tRow('turnedOn', { name: webhook.name }));
    };
    const test = async () => {
        setBusy('test');
        const refusal = await writes.sendTest(webhook);
        setBusy(null);
        if (refusal) toast.error(refusal);
        else toast.success(tRow('testQueued', { name: webhook.name }));
    };

    return (
        <section aria-labelledby={headingId} className="space-y-tight rounded-md border border-border-subtle p-default" data-testid="webhook-row">
            <div className="flex flex-wrap items-center justify-between gap-tight">
                <h2 id={headingId} className="flex items-center gap-tight text-base font-semibold text-content-emphasis">
                    {webhook.name}
                    <WebhookStatus webhook={webhook} />
                </h2>
                <span className="flex flex-wrap items-center gap-tight">
                    <Link className="text-sm text-content-emphasis underline" href={tenantHref(`/settings/webhooks/${webhook.id}`)} aria-label={tRow('logNamed', { name: webhook.name })}>
                        {tRow('openLog')}
                    </Link>
                    {affordances.manage && (
                        <>
                            <Button variant="secondary" size="sm" text={tRow('edit')} aria-label={tRow('editNamed', { name: webhook.name })} onClick={onEdit} />
                            <Button
                                variant="secondary"
                                size="sm"
                                loading={busy === 'toggle'}
                                text={on ? tRow('turnOff') : tRow('turnOn')}
                                aria-label={on ? tRow('turnOffNamed', { name: webhook.name }) : tRow('turnOnNamed', { name: webhook.name })}
                                onClick={() => void toggle()}
                            />
                            {on && (
                                <Button variant="secondary" size="sm" loading={busy === 'test'} text={tRow('sendTest')} aria-label={tRow('sendTestNamed', { name: webhook.name })} onClick={() => void test()} />
                            )}
                            <Button variant="secondary" size="sm" text={tRow('replaceSecret')} aria-label={tRow('replaceSecretNamed', { name: webhook.name })} onClick={onReplace} />
                            <Button variant="destructive" size="sm" text={tRow('delete')} aria-label={tRow('deleteNamed', { name: webhook.name })} onClick={onDelete} />
                        </>
                    )}
                </span>
            </div>
            {hold && (
                <p className="text-sm text-content-warning" data-testid="webhook-hold">
                    {hold} {webhook.heldEventCount > 0 && tRow('heldEvents', { count: webhook.heldEventCount })}
                </p>
            )}
            <dl className="grid grid-cols-1 gap-x-default gap-y-tight text-sm md:grid-cols-2">
                <div>
                    <dt className="text-content-muted">{tRow('url')}</dt>
                    <dd className="font-mono break-all">{webhook.urlMasked}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{tRow('scope')}</dt>
                    <dd>{webhook.project ? tRow('scopeProject', { name: webhook.project.name }) : tRow('scopeWorkspace')}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{tRow('events')}</dt>
                    <dd className="font-mono text-xs">{webhook.eventNames.map(publicEventName).join(', ')}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{tRow('lastSucceeded')}</dt>
                    <dd>{webhook.lastSucceededAt ? formatDateTime(webhook.lastSucceededAt) : tRow('neverSucceeded')}</dd>
                </div>
                {webhook.previousSecretEndsAt && (
                    <div>
                        <dt className="text-content-muted">{tRow('previousSecret')}</dt>
                        <dd>{tRow('previousSecretUntil', { when: formatDateTime(webhook.previousSecretEndsAt) })}</dd>
                    </div>
                )}
            </dl>
        </section>
    );
}

/** The signing secret, shown once. */
function SecretDialog({ created, onClose }: { created: WebhookWithSecret | null; onClose: () => void }) {
    const tSecret = useTranslations('settings.webhooks');
    return (
        <Modal
            showModal={created !== null}
            setShowModal={(v) => {
                if (!(typeof v === 'function' ? v(true) : v)) onClose();
            }}
            title={created ? tSecret('secretTitle', { name: created.webhook.name }) : undefined}
            onClose={onClose}
        >
            {created && <Modal.Header title={tSecret('secretTitle', { name: created.webhook.name })} description={tSecret('secretOnce')} />}
            {created && (
                <div className="space-y-default p-default" data-testid="webhook-secret">
                    <div className="flex items-center gap-tight">
                        <code id="webhook-secret-value" className="min-w-0 flex-1 break-all rounded-md border border-border-subtle bg-bg-subtle p-tight font-mono text-sm">
                            {created.signingSecret}
                        </code>
                        <CopyButton value={created.signingSecret} label={tSecret('copySecret')} />
                    </div>
                    <p className="text-sm text-content-muted">{tSecret('secretVerify')}</p>
                    <div className="flex justify-end">
                        <Button variant="primary" text={tSecret('secretDone')} onClick={onClose} />
                    </div>
                </div>
            )}
        </Modal>
    );
}

/** The create and edit form's fields. */
function WebhookFields({ value, onChange, projectsWanted }: { value: WebhookBody; onChange: (v: WebhookBody) => void; projectsWanted: boolean }) {
    const tForm = useTranslations('settings.webhooks');
    const tEvents = useTranslations('automations');
    const projects = useWebhookProjects(projectsWanted);
    const liveProjects = useMemo(() => (projects.data ?? []).filter((p) => p.archivedAt === null), [projects.data]);
    const groups = useMemo(() => eventGroups(), []);
    const toggleEvent = (name: string, checked: boolean) =>
        onChange({ ...value, eventNames: checked ? [...new Set([...value.eventNames, name])] : value.eventNames.filter((e) => e !== name) });
    return (
        <>
            <FormField label={tForm('name')} required>
                <Input id="webhook-name-input" value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} maxLength={WEBHOOK_LIMITS.nameMax} autoFocus />
            </FormField>
            <FormField label={tForm('url')} required description={tForm('urlHint')}>
                <Input id="webhook-url-input" type="url" value={value.url} onChange={(e) => onChange({ ...value, url: e.target.value })} maxLength={WEBHOOK_LIMITS.urlMax} placeholder={tForm('urlPlaceholder')} />
            </FormField>
            <fieldset className="space-y-tight">
                <legend className="text-sm font-medium">{tForm('scope')}</legend>
                <ToggleGroup
                    ariaLabel={tForm('scope')}
                    options={[
                        { value: 'workspace', label: tForm('scopeWorkspace'), id: 'webhook-scope-workspace' },
                        { value: 'project', label: tForm('scopeOneProject'), id: 'webhook-scope-project' },
                    ]}
                    selected={value.projectId === null ? 'workspace' : 'project'}
                    selectAction={(v) => onChange({ ...value, projectId: v === 'workspace' ? null : (value.projectId ?? liveProjects[0]?.id ?? '') })}
                />
                {value.projectId !== null && (
                    <div className="max-h-40 space-y-tight overflow-y-auto" role="radiogroup" aria-label={tForm('project')}>
                        {liveProjects.map((p) => (
                            <label key={p.id} className="flex items-center gap-tight text-sm">
                                <input type="radio" name="webhook-project" id={`webhook-project-${p.id}`} checked={value.projectId === p.id} onChange={() => onChange({ ...value, projectId: p.id })} />
                                {p.name} <span className="text-content-muted">({p.keyPrefix})</span>
                            </label>
                        ))}
                    </div>
                )}
                <p className="text-xs text-content-muted">{value.projectId === null ? tForm('scopeWorkspaceHint') : tForm('scopeProjectHint')}</p>
            </fieldset>
            <fieldset className="space-y-tight">
                <legend className="text-sm font-medium">{tForm('events')}</legend>
                <div className="max-h-72 space-y-default overflow-y-auto">
                    {groups.map((g) => (
                        <div key={g.group} className="space-y-tight">
                            <p className="font-mono text-xs text-content-muted">{g.group}</p>
                            {g.events.map((name) => (
                                <label key={name} className="flex items-start gap-tight text-sm">
                                    <Checkbox id={`webhook-event-${name}`} checked={value.eventNames.includes(name)} onCheckedChange={(c) => toggleEvent(name, c === true)} />
                                    <span>
                                        <span className="font-mono">{publicEventName(name)}</span>
                                        <span className="block text-content-muted">{tEvents(`events.${name}`)}</span>
                                    </span>
                                </label>
                            ))}
                        </div>
                    ))}
                </div>
            </fieldset>
        </>
    );
}

const EMPTY_FORM: WebhookBody = { name: '', url: '', eventNames: [], projectId: null };

function checkForm(t: ReturnType<typeof useTranslations>, form: WebhookBody): string | null {
    if (!form.name.trim()) return t('nameRequired');
    if (!form.url.trim().toLowerCase().startsWith('https://')) return t('urlHttps');
    if (form.eventNames.length === 0) return t('eventRequired');
    if (form.projectId === '') return t('projectRequired');
    return null;
}

/** The edit form, opened on the webhook's own read (its whole URL and version). */
function EditWebhook({ webhookId, onClose }: { webhookId: string | null; onClose: () => void }) {
    const tEdit = useTranslations('settings.webhooks');
    const { data: webhook } = useWebhook(webhookId);
    const writes = useWebhookWrites();
    const [form, setForm] = useState<WebhookBody | null>(null);
    const [loadedFor, setLoadedFor] = useState<string | null>(null);
    if (webhook && webhook.id === webhookId && loadedFor !== webhook.id) {
        setLoadedFor(webhook.id);
        setForm({ name: webhook.name, url: webhook.url ?? '', eventNames: webhook.eventNames, projectId: webhook.project?.id ?? null });
    }
    const submit = async (): Promise<string | null> => {
        if (!webhook || !form) return null;
        const refusal = checkForm(tEdit, form);
        if (refusal) return refusal;
        const result = await writes.update(webhook, { name: form.name.trim(), url: form.url.trim(), eventNames: form.eventNames, projectId: form.projectId });
        return 'refusal' in result ? result.refusal : null;
    };
    return (
        <SettingsFormModal
            open={webhookId !== null}
            onOpenChange={(v) => {
                if (!v) {
                    setLoadedFor(null);
                    onClose();
                }
            }}
            title={tEdit('editTitle', { name: webhook?.name ?? '' })}
            submitLabel={tEdit('editSubmit')}
            onSubmit={submit}
        >
            {form ? <WebhookFields value={form} onChange={setForm} projectsWanted={webhookId !== null} /> : <p className="text-sm text-content-muted">{tEdit('loading')}</p>}
        </SettingsFormModal>
    );
}

export function WebhooksSettings({ affordances }: { affordances: WebhookAffordances }) {
    const t = useTranslations('settings.webhooks');
    const { data, error, isLoading } = useWebhooks();
    const writes = useWebhookWrites();
    const [creating, setCreating] = useState(false);
    const [form, setForm] = useState<WebhookBody>(EMPTY_FORM);
    const [editing, setEditing] = useState<string | null>(null);
    const [replacing, setReplacing] = useState<WebhookData | null>(null);
    const [created, setCreated] = useState<WebhookWithSecret | null>(null);

    const webhooks = data?.webhooks ?? [];
    const atLimit = webhooks.length >= (data?.limit ?? WEBHOOK_LIMITS.perWorkspace);

    const submitCreate = async (): Promise<string | null> => {
        const refusal = checkForm(t, form);
        if (refusal) return refusal;
        const result = await writes.create({ ...form, name: form.name.trim(), url: form.url.trim() });
        if ('refusal' in result) return result.refusal;
        setCreated(result.created);
        return null;
    };
    const submitReplace = async (): Promise<string | null> => {
        if (!replacing) return null;
        const result = await writes.replaceSecret(replacing);
        if ('refusal' in result) return result.refusal;
        setCreated(result.created);
        return null;
    };

    return (
        <DashboardLayout
            header={{
                title: t('title'),
                description: t('description'),
                back: { smart: true },
                actions:
                    affordances.manage && !atLimit ? (
                        <Button
                            id="new-webhook-btn"
                            variant="primary"
                            icon={<Plus />}
                            text={t('create')}
                            onClick={() => {
                                setForm(EMPTY_FORM);
                                setCreating(true);
                            }}
                        />
                    ) : undefined,
            }}
            data-testid="webhooks-settings"
        >
            <p className="text-sm text-content-muted">{t('standing', { days: WEBHOOK_LIMITS.logDays })}</p>
            {affordances.manage && atLimit && <p className="text-sm text-content-muted">{t('atLimit', { limit: data?.limit ?? WEBHOOK_LIMITS.perWorkspace })}</p>}
            {error && <p role="alert">{t('loadFailed')}</p>}
            {!isLoading && !error && webhooks.length === 0 && <p className="text-sm text-content-muted">{t('empty')}</p>}
            {webhooks.map((w) => (
                <WebhookRow key={w.id} webhook={w} affordances={affordances} onEdit={() => setEditing(w.id)} onReplace={() => setReplacing(w)} onDelete={() => writes.remove(w)} />
            ))}

            <SettingsFormModal open={creating} onOpenChange={(v) => !v && setCreating(false)} title={t('createTitle')} description={t('createHint')} submitLabel={t('createSubmit')} onSubmit={submitCreate}>
                <WebhookFields value={form} onChange={setForm} projectsWanted={creating} />
            </SettingsFormModal>

            <EditWebhook webhookId={editing} onClose={() => setEditing(null)} />

            <SettingsFormModal
                open={replacing !== null}
                onOpenChange={(v) => !v && setReplacing(null)}
                title={t('replaceTitle', { name: replacing?.name ?? '' })}
                description={t('replaceHint', { hours: WEBHOOK_LIMITS.previousSecretHours })}
                submitLabel={t('replaceSubmit')}
                onSubmit={submitReplace}
            >
                <p className="text-sm text-content-muted">{t('replaceBody')}</p>
            </SettingsFormModal>

            <SecretDialog created={created} onClose={() => setCreated(null)} />
        </DashboardLayout>
    );
}
