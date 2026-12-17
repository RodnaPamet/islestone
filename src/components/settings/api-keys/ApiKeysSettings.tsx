'use client';

/**
 * Settings → API keys (sub-phase 5.2a; owner decisions 645 to 651; ADR 0020).
 *
 * A holder of `api_keys.create` sees and manages their own keys; a holder of
 * `api_keys.manage` may switch to every key of the workspace, each with its
 * person. Each row: name, prefix, scopes, projects, expiry ("No expiry" when
 * it has none), created and last used. "API key" makes one (name, scopes the
 * person holds, every project or named ones, no expiry or a date at most 365
 * days ahead); the secret is shown once with a copy button and the sentence
 * that it will not be shown again. "Replace key" on one's own live key; revoke
 * through the undo toast, another person's only for `api_keys.manage`. What
 * the page offers comes from the server (`apiKeyAffordances` and each row's
 * `viewer`); nothing here asks a role or a key.
 *
 * Rewritten from inflect-compliance's
 * `src/app/t/[tenantSlug]/(app)/admin/api-keys/page.tsx` (PROVENANCE.md): one
 * page for one's own keys and everyone's, no agent binding, MCP or autonomy
 * sections, "No expiry" offered and shown.
 */
import { useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Plus } from '@inflect/ui/components/ui/icons/nucleo';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { SettingsFormModal } from '@/components/settings/SettingsFormModal';
import { Checkbox } from '@/components/ui/checkbox';
import { CopyButton } from '@/components/ui/copy-button';
import { DatePicker } from '@/components/ui/date-picker/date-picker';
import { parseYMD, toYMD } from '@/components/ui/date-picker/date-utils';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { API_KEY_LIMITS, type ApiKeyAffordances, type ApiKeyData, type CreatedApiKey } from '@/lib/api-keys/types';
import type { ApiKeyScope } from '@/lib/api-keys/scopes';

import { useApiKeyWrites, useApiKeys, useKeyProjects } from './data/use-api-keys';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Today and the last day a key may expire on, as the picker's local-midnight bounds. */
function expiryBounds(): { from: Date; to: Date } {
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return { from, to: new Date(from.getTime() + API_KEY_LIMITS.expiryMaxDays * DAY_MS) };
}

/** The expiry choice both forms share: "No expiry" or a date (decision 649; no default date). */
function ExpiryField({ idPrefix, value, onChange }: { idPrefix: string; value: string | null | 'pick'; onChange: (v: string | null | 'pick') => void }) {
    const tExpiry = useTranslations('settings.apiKeys');
    const bounds = expiryBounds();
    return (
        <fieldset className="space-y-tight">
            <legend className="text-sm font-medium">{tExpiry('expiry')}</legend>
            <ToggleGroup
                ariaLabel={tExpiry('expiry')}
                options={[
                    { value: 'none', label: tExpiry('noExpiry'), id: `${idPrefix}-no-expiry` },
                    { value: 'date', label: tExpiry('expiresOnChoice'), id: `${idPrefix}-expires-on` },
                ]}
                selected={value === null ? 'none' : 'date'}
                selectAction={(v) => onChange(v === 'none' ? null : 'pick')}
            />
            {value !== null && (
                <DatePicker
                    id={`${idPrefix}-expiry-date`}
                    aria-label={tExpiry('expiryDate')}
                    value={value === 'pick' ? null : parseYMD(value)}
                    onChange={(d) => onChange(d ? toYMD(d) : 'pick')}
                    disabledDays={[{ before: bounds.from }, { after: bounds.to }]}
                />
            )}
            <p className="text-xs text-content-muted">{value === null ? tExpiry('noExpiryHint') : tExpiry('expiryHint', { days: API_KEY_LIMITS.expiryMaxDays })}</p>
        </fieldset>
    );
}

function KeyRow({
    apiKey,
    showPerson,
    onReplace,
    onRevoke,
}: {
    apiKey: ApiKeyData;
    showPerson: boolean;
    onReplace: () => void;
    onRevoke: () => void;
}) {
    const tRow = useTranslations('settings.apiKeys');
    const headingId = `api-key-${apiKey.id}`;
    const state = apiKey.revokedAt ? tRow('stateRevoked') : apiKey.expired ? tRow('stateExpired') : null;
    return (
        <section aria-labelledby={headingId} className="space-y-tight rounded-md border border-border-subtle p-default" data-testid="api-key-row">
            <div className="flex flex-wrap items-center justify-between gap-tight">
                <h2 id={headingId} className="text-base font-semibold text-content-emphasis">
                    {apiKey.name}
                    {state && <span className="ml-tight text-sm font-normal text-content-muted">({state})</span>}
                </h2>
                <span className="flex flex-wrap items-center gap-tight">
                    {apiKey.viewer.replace && (
                        <Button variant="secondary" size="sm" text={tRow('replace')} aria-label={tRow('replaceNamed', { name: apiKey.name })} onClick={onReplace} />
                    )}
                    {apiKey.viewer.revoke && (
                        <Button variant="destructive" size="sm" text={tRow('revoke')} aria-label={tRow('revokeNamed', { name: apiKey.name })} onClick={onRevoke} />
                    )}
                </span>
            </div>
            <dl className="grid grid-cols-1 gap-x-default gap-y-tight text-sm md:grid-cols-2">
                {showPerson && (
                    <div>
                        <dt className="text-content-muted">{tRow('person')}</dt>
                        <dd>{apiKey.person.name ?? tRow('formerMember')}</dd>
                    </div>
                )}
                <div>
                    <dt className="text-content-muted">{tRow('prefix')}</dt>
                    <dd className="font-mono">{apiKey.keyPrefix}…</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{tRow('scopes')}</dt>
                    <dd className="font-mono">{apiKey.scopes.join(', ')}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{tRow('projects')}</dt>
                    <dd>
                        {apiKey.projects === null
                            ? tRow('everyProject')
                            : apiKey.projects.length === 0 && apiKey.hiddenProjectCount === 0
                              ? tRow('noProjectsLeft')
                              : [
                                    ...apiKey.projects.map((p) => p.name),
                                    ...(apiKey.hiddenProjectCount > 0 ? [tRow('hiddenProjects', { count: apiKey.hiddenProjectCount })] : []),
                                ].join(', ')}
                    </dd>
                </div>
                <div>
                    <dt className="text-content-muted">{tRow('expires')}</dt>
                    <dd>{apiKey.expiresAt ? formatDateTime(apiKey.expiresAt) : tRow('noExpiry')}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{tRow('created')}</dt>
                    <dd>{formatDateTime(apiKey.createdAt)}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{tRow('lastUsed')}</dt>
                    <dd>{apiKey.lastUsedAt ? formatDateTime(apiKey.lastUsedAt) : tRow('neverUsed')}</dd>
                </div>
            </dl>
        </section>
    );
}

/** The secret, shown once (decision 645's "shown once"; the map's rule 1). */
function SecretDialog({ created, onClose }: { created: CreatedApiKey | null; onClose: () => void }) {
    const tSecret = useTranslations('settings.apiKeys');
    return (
        <Modal
            showModal={created !== null}
            setShowModal={(v) => {
                if (!(typeof v === 'function' ? v(true) : v)) onClose();
            }}
            title={created ? tSecret('secretTitle', { name: created.key.name }) : undefined}
            onClose={onClose}
        >
            {created && <Modal.Header title={tSecret('secretTitle', { name: created.key.name })} description={tSecret('secretOnce')} />}
            {created && (
                <div className="space-y-default p-default" data-testid="api-key-secret">
                    <div className="flex items-center gap-tight">
                        <code id="api-key-secret-value" className="min-w-0 flex-1 break-all rounded-md border border-border-subtle bg-bg-subtle p-tight font-mono text-sm">
                            {created.secret}
                        </code>
                        <CopyButton value={created.secret} label={tSecret('copySecret')} />
                    </div>
                    <div className="flex justify-end">
                        <Button variant="primary" text={tSecret('secretDone')} onClick={onClose} />
                    </div>
                </div>
            )}
        </Modal>
    );
}

export function ApiKeysSettings({ affordances, settingsOpen }: { affordances: ApiKeyAffordances; settingsOpen: boolean }) {
    const t = useTranslations('settings.apiKeys');
    const [all, setAll] = useState(false);
    const showAll = all && affordances.manageAll;
    const { data, error, isLoading } = useApiKeys(showAll);
    const writes = useApiKeyWrites(showAll);
    const [creating, setCreating] = useState(false);
    const [replacing, setReplacing] = useState<ApiKeyData | null>(null);
    const [created, setCreated] = useState<CreatedApiKey | null>(null);

    // The create form's fields.
    const [name, setName] = useState('');
    const [scopes, setScopes] = useState<ApiKeyScope[]>([]);
    const [limit, setLimit] = useState(false);
    const [projectIds, setProjectIds] = useState<string[]>([]);
    const [expiresOn, setExpiresOn] = useState<string | null | 'pick'>(null);
    const projects = useKeyProjects(creating && limit);
    const liveProjects = useMemo(() => (projects.data ?? []).filter((p) => p.archivedAt === null), [projects.data]);

    const openCreate = () => {
        setName('');
        setScopes([]);
        setLimit(false);
        setProjectIds([]);
        setExpiresOn(null);
        setCreating(true);
    };
    const openReplace = (key: ApiKeyData) => {
        setExpiresOn(null);
        setReplacing(key);
    };

    const submitCreate = async (): Promise<string | null> => {
        if (!name.trim()) return t('nameRequired');
        if (scopes.length === 0) return t('scopeRequired');
        if (limit && projectIds.length === 0) return t('projectRequired');
        if (expiresOn === 'pick') return t('expiryRequired');
        const result = await writes.create({ name: name.trim(), scopes, projectIds: limit ? projectIds : null, expiresOn });
        if ('refusal' in result) return result.refusal;
        setCreated(result.created);
        return null;
    };
    const submitReplace = async (): Promise<string | null> => {
        if (!replacing) return null;
        if (expiresOn === 'pick') return t('expiryRequired');
        const result = await writes.replace(replacing, expiresOn);
        if ('refusal' in result) return result.refusal;
        setCreated(result.created);
        return null;
    };

    // Each scope's sentence, by a literal key (`i18n-keys-resolve` reads them).
    const scopeText = (scope: ApiKeyScope): string => {
        switch (scope) {
            case 'workspace:read':
                return t('scope.workspace_read');
            case 'work_items:read':
                return t('scope.work_items_read');
            case 'work_items:write':
                return t('scope.work_items_write');
            case 'comments:write':
                return t('scope.comments_write');
            case 'work_items:delete':
                return t('scope.work_items_delete');
        }
    };

    const keys = data?.keys ?? [];
    const live = keys.filter((k) => !k.revokedAt && !k.expired);
    const ended = keys.filter((k) => k.revokedAt || k.expired);

    return (
        <DashboardLayout
            header={{
                title: t('title'),
                description: t('description'),
                back: settingsOpen ? { smart: true } : undefined,
                actions: affordances.create ? <Button id="new-api-key-btn" variant="primary" icon={<Plus />} text={t('create')} onClick={openCreate} /> : undefined,
            }}
            data-testid="api-keys-settings"
        >
            <p className="text-sm text-content-muted">{t('standing')}</p>
            {affordances.manageAll && (
                <ToggleGroup
                    ariaLabel={t('whoseKeys')}
                    options={[
                        { value: 'own', label: t('yourKeys'), id: 'api-keys-own' },
                        { value: 'all', label: t('everyKey'), id: 'api-keys-all' },
                    ]}
                    selected={showAll ? 'all' : 'own'}
                    selectAction={(v) => setAll(v === 'all')}
                />
            )}
            {error && <p role="alert">{t('loadFailed')}</p>}
            {!isLoading && !error && live.length === 0 && <p className="text-sm text-content-muted">{t('empty')}</p>}
            {live.map((k) => (
                <KeyRow key={k.id} apiKey={k} showPerson={showAll} onReplace={() => openReplace(k)} onRevoke={() => writes.revoke(k)} />
            ))}
            {ended.length > 0 && (
                <details className="space-y-tight">
                    <summary className="cursor-pointer text-sm text-content-muted">{t('endedKeys', { count: ended.length })}</summary>
                    {ended.map((k) => (
                        <KeyRow key={k.id} apiKey={k} showPerson={showAll} onReplace={() => openReplace(k)} onRevoke={() => writes.revoke(k)} />
                    ))}
                </details>
            )}

            <SettingsFormModal
                open={creating}
                onOpenChange={(v) => !v && setCreating(false)}
                title={t('createTitle')}
                description={t('createHint')}
                submitLabel={t('createSubmit')}
                onSubmit={submitCreate}
            >
                <FormField label={t('name')} required>
                    <Input id="api-key-name-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={API_KEY_LIMITS.nameMax} autoFocus />
                </FormField>
                <fieldset className="space-y-tight">
                    <legend className="text-sm font-medium">{t('scopes')}</legend>
                    {affordances.scopes.map((scope) => (
                        <label key={scope} className="flex items-start gap-tight text-sm">
                            <Checkbox
                                id={`api-key-scope-${scope.replace(':', '-')}`}
                                checked={scopes.includes(scope)}
                                onCheckedChange={(c) => setScopes((s) => (c === true ? [...new Set([...s, scope])] : s.filter((x) => x !== scope)))}
                            />
                            <span>
                                <span className="font-mono">{scope}</span>
                                <span className="block text-content-muted">{scopeText(scope)}</span>
                            </span>
                        </label>
                    ))}
                </fieldset>
                <fieldset className="space-y-tight">
                    <legend className="text-sm font-medium">{t('projects')}</legend>
                    <ToggleGroup
                        ariaLabel={t('projects')}
                        options={[
                            { value: 'all', label: t('everyProject'), id: 'api-key-every-project' },
                            { value: 'some', label: t('onlyThese'), id: 'api-key-some-projects' },
                        ]}
                        selected={limit ? 'some' : 'all'}
                        selectAction={(v) => setLimit(v === 'some')}
                    />
                    {limit && (
                        <div className="max-h-48 space-y-tight overflow-y-auto">
                            {liveProjects.map((p) => (
                                <label key={p.id} className="flex items-center gap-tight text-sm">
                                    <Checkbox
                                        id={`api-key-project-${p.id}`}
                                        checked={projectIds.includes(p.id)}
                                        disabled={!projectIds.includes(p.id) && projectIds.length >= API_KEY_LIMITS.projectsMax}
                                        onCheckedChange={(c) => setProjectIds((s) => (c === true ? [...new Set([...s, p.id])] : s.filter((x) => x !== p.id)))}
                                    />
                                    {p.name} <span className="text-content-muted">({p.keyPrefix})</span>
                                </label>
                            ))}
                        </div>
                    )}
                </fieldset>
                <ExpiryField idPrefix="api-key" value={expiresOn} onChange={setExpiresOn} />
            </SettingsFormModal>

            <SettingsFormModal
                open={replacing !== null}
                onOpenChange={(v) => !v && setReplacing(null)}
                title={t('replaceTitle', { name: replacing?.name ?? '' })}
                description={t('replaceHint', { hours: API_KEY_LIMITS.replaceOverlapHours })}
                submitLabel={t('replaceSubmit')}
                onSubmit={submitReplace}
            >
                <ExpiryField idPrefix="api-key-replace" value={expiresOn} onChange={setExpiresOn} />
            </SettingsFormModal>

            <SecretDialog created={created} onClose={() => setCreated(null)} />
        </DashboardLayout>
    );
}
