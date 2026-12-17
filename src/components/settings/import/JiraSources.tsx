'use client';

/**
 * Settings → Import's connected Jira sites (sub-phase 5.5b; docs/imports.md,
 * "Connected sources"; owner decisions 720 to 723). Each site with its name,
 * the token's last four characters, who connected it and when it was last
 * used, "Connect again" when Jira refused its token, "Remove" through the
 * undo toast, and "Import from Jira": one of the site's projects and an
 * optional JQL filter, then the import's own page.
 *
 * "Connect Jira" asks for the site, the account's email and an API token;
 * the server checks them with Jira before anything is stored, and its
 * refusal is shown in the dialog. Nothing here asks a role or a key: the
 * section is shown only to a caller the server lets import (`mayStart`).
 *
 * Written fresh for Islestone.
 */
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Card } from '@inflect/ui/components/ui/card';
import { Heading } from '@inflect/ui/components/ui/typography';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { SettingsFormModal } from '@/components/settings/SettingsFormModal';
import { useUndoDelete } from '@/components/settings/use-undo-delete';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { useToast } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import type { ImportSourceDto } from '@/lib/import/types';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { IMPORT_SOURCES_PATH, importRefusal, useImportSources, useJiraWrites, useSourceProjects } from './use-imports';

function ConnectDialog({ open, onOpenChange, again }: { open: boolean; onOpenChange: (v: boolean) => void; again: ImportSourceDto | null }) {
    const tConnect = useTranslations('settings.import.sources');
    const toast = useToast();
    const { connect } = useJiraWrites();
    const [site, setSite] = useState(again?.site ?? '');
    const [email, setEmail] = useState('');
    const [token, setToken] = useState('');
    const [label, setLabel] = useState(again?.label ?? '');
    return (
        <SettingsFormModal
            open={open}
            onOpenChange={(v) => {
                if (!v) setToken('');
                onOpenChange(v);
            }}
            title={again ? tConnect('connectAgainTitle', { site: again.site }) : tConnect('connectTitle')}
            description={tConnect('connectHint')}
            submitLabel={tConnect('connect')}
            submitDisabled={!site.trim() || !email.trim() || token.trim().length < 8}
            onSubmit={async () => {
                try {
                    const made = await connect({ site, email, token, ...(label.trim() ? { label } : {}) });
                    setToken('');
                    toast.success(tConnect('connected', { site: made.site }));
                    return null;
                } catch (err) {
                    return importRefusal(err, tConnect('connectFailed'));
                }
            }}
        >
            <FormField label={tConnect('site')} description={tConnect('siteHint')} required>
                <Input id="jira-site" value={site} maxLength={300} autoComplete="off" onChange={(e) => setSite(e.target.value)} placeholder={tConnect('sitePlaceholder')} />
            </FormField>
            <FormField label={tConnect('email')} required>
                <Input id="jira-email" type="email" value={email} maxLength={320} autoComplete="off" onChange={(e) => setEmail(e.target.value)} />
            </FormField>
            <FormField label={tConnect('token')} description={tConnect('tokenHint')} required>
                <Input id="jira-token" type="password" value={token} maxLength={2_000} autoComplete="off" onChange={(e) => setToken(e.target.value)} />
            </FormField>
            <FormField label={tConnect('label')}>
                <Input id="jira-label" value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} />
            </FormField>
        </SettingsFormModal>
    );
}

function ImportFromDialog({ source, onOpenChange }: { source: ImportSourceDto; onOpenChange: (v: boolean) => void }) {
    const tFrom = useTranslations('settings.import.sources');
    const router = useRouter();
    const tenantHref = useTenantHref();
    const { createImport } = useJiraWrites();
    const projects = useSourceProjects(source.id);
    const [projectKey, setProjectKey] = useState<string | null>(null);
    const [jql, setJql] = useState('');
    const options: ComboboxOption[] = (projects.data?.projects ?? []).map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }));
    return (
        <SettingsFormModal
            open
            onOpenChange={onOpenChange}
            title={tFrom('importFromTitle', { site: source.label })}
            description={tFrom('importFromHint')}
            submitLabel={tFrom('continue')}
            submitDisabled={!projectKey}
            onSubmit={async () => {
                try {
                    const created = await createImport({ sourceId: source.id, projectKey: projectKey!, jql: jql.trim() || null });
                    router.push(tenantHref(`/settings/import/${created.id}`));
                    return null;
                } catch (err) {
                    return importRefusal(err, tFrom('importFromFailed'));
                }
            }}
        >
            {projects.error && <p role="alert">{importRefusal(projects.error, tFrom('projectsFailed'))}</p>}
            <FormField label={tFrom('project')} required>
                <Combobox id="jira-project" selected={options.find((o) => o.value === projectKey) ?? null} setSelected={(o) => setProjectKey(o?.value ?? null)} options={options} caret placeholder={projects.isLoading ? tFrom('projectsLoading') : undefined} />
            </FormField>
            <FormField label={tFrom('jql')} description={tFrom('jqlHint')}>
                <Input id="jira-jql" value={jql} maxLength={2_000} onChange={(e) => setJql(e.target.value)} />
            </FormField>
        </SettingsFormModal>
    );
}

function SourceRow({ source, onConnectAgain, onImport }: { source: ImportSourceDto; onConnectAgain: () => void; onImport: () => void }) {
    const tRow = useTranslations('settings.import.sources');
    const undoDelete = useUndoDelete();
    const headingId = `source-${source.id}`;
    return (
        <section aria-labelledby={headingId} className="space-y-tight rounded-md border border-border-subtle p-default" data-testid="import-source">
            <div className="flex flex-wrap items-center justify-between gap-tight">
                <h3 id={headingId} className="text-sm font-semibold text-content-emphasis">
                    {source.label}
                </h3>
                <div className="flex flex-wrap gap-tight">
                    {source.refused ? <Button variant="primary" text={tRow('connectAgain')} onClick={onConnectAgain} /> : <Button variant="primary" text={tRow('importFrom')} onClick={onImport} />}
                    <Button
                        variant="secondary"
                        text={tRow('remove')}
                        aria-label={tRow('removeSite', { site: source.label })}
                        onClick={() =>
                            undoDelete<{ sources: ImportSourceDto[] }>({
                                path: IMPORT_SOURCES_PATH,
                                without: (current) => (current ? { sources: current.sources.filter((s) => s.id !== source.id) } : current),
                                deletePath: `${IMPORT_SOURCES_PATH}/${encodeURIComponent(source.id)}`,
                                message: tRow('removed', { site: source.label }),
                            })
                        }
                    />
                </div>
            </div>
            {source.refused && (
                <p role="alert" className="text-sm">
                    {tRow('refused')}
                </p>
            )}
            <p className="text-sm text-content-muted">
                {tRow('line', {
                    site: source.site,
                    hint: source.credentialHint ?? '····',
                    by: source.connectedBy?.name ?? tRow('formerMember'),
                    used: source.lastUsedAt ? formatDateTime(source.lastUsedAt) : tRow('neverUsed'),
                })}
            </p>
        </section>
    );
}

export function JiraSources() {
    const t = useTranslations('settings.import.sources');
    const sources = useImportSources(true);
    const [connectOpen, setConnectOpen] = useState(false);
    const [again, setAgain] = useState<ImportSourceDto | null>(null);
    const [importing, setImporting] = useState<ImportSourceDto | null>(null);
    const list = sources.data?.sources ?? [];
    return (
        <Card as="section" aria-labelledby="import-sources-heading" className="space-y-default" data-testid="import-sources">
            <div className="flex flex-wrap items-center justify-between gap-tight">
                <Heading level={2} id="import-sources-heading">
                    {t('heading')}
                </Heading>
                <Button
                    variant="secondary"
                    text={t('connectJira')}
                    onClick={() => {
                        setAgain(null);
                        setConnectOpen(true);
                    }}
                />
            </div>
            <p className="text-sm text-content-muted">{t('hint')}</p>
            {sources.error && <p role="alert">{importRefusal(sources.error, t('loadFailed'))}</p>}
            {sources.data && list.length === 0 && <p className="text-sm text-content-muted">{t('empty')}</p>}
            <div className="space-y-tight">
                {list.map((s) => (
                    <SourceRow
                        key={s.id}
                        source={s}
                        onImport={() => setImporting(s)}
                        onConnectAgain={() => {
                            setAgain(s);
                            setConnectOpen(true);
                        }}
                    />
                ))}
            </div>
            {connectOpen && <ConnectDialog key={again?.id ?? 'new'} open={connectOpen} onOpenChange={setConnectOpen} again={again} />}
            {importing && <ImportFromDialog source={importing} onOpenChange={(v) => !v && setImporting(null)} />}
        </Card>
    );
}
