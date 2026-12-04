'use client';

/**
 * Settings → Files (sub-phase 4.4a; docs/porting/maps/4.4.md, "UI rules" 13;
 * owner decision 453): "Storage used" against the workspace's total, the
 * two File limits (each empty for the deployment's ceiling, never above it),
 * the workspace's switch (off stops new uploads; everything stored stays
 * readable) and whether intake email keeps its attachments (decision 455,
 * read by 4.4d).
 *
 * The page reads `GET /file-settings` and `GET /file-usage` (`admin.view`)
 * and writes `PUT /file-settings` (`admin.manage`) on the version it read
 * (`If-Match`; no header while nothing is saved, version 0). The write is offered only
 * when `manage` is true, asked on the server (`fileSettingsAffordances`).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useSWRConfig } from 'swr';

import { Button } from '@inflect/ui/components/ui/button';
import { Card } from '@inflect/ui/components/ui/card';
import { Heading } from '@inflect/ui/components/ui/typography';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { FormField } from '@/components/ui/form-field';
import { useToast } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { ApiClientError, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { formatBytes } from '@/lib/format-bytes';
import type { FileSettingsData, FileUsageData } from '@/lib/files/types';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

export const FILE_SETTINGS_PATHS = {
    settings: '/file-settings',
    usage: '/file-usage',
} as const;

const MB = 1_048_576;

/** A limit typed in megabytes: empty is `null` (the deployment's ceiling); anything else a whole number of at least one. */
export function parseMegabytes(raw: string): number | null | 'invalid' {
    const text = raw.trim();
    if (text === '') return null;
    if (!/^\d{1,9}$/.test(text)) return 'invalid';
    const n = Number(text);
    return n >= 1 ? n * MB : 'invalid';
}

function megabytesOf(bytes: number | null): string {
    return bytes === null ? '' : String(Math.floor(bytes / MB));
}

function refusal(err: unknown, fallback: string): string {
    return err instanceof ApiClientError && err.reason ? err.reason : fallback;
}

export function FileSettings({ title, manage }: { title: string; manage: boolean }) {
    const t = useTranslations('settings.files');
    const toast = useToast();
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const settings = useTenantSWR<FileSettingsData>(FILE_SETTINGS_PATHS.settings);
    const usage = useTenantSWR<FileUsageData>(FILE_SETTINGS_PATHS.usage);
    const [draft, setDraft] = useState<{ file?: string; workspace?: string }>({});
    const [busy, setBusy] = useState(false);
    const data = settings.data;

    const fileText = draft.file ?? megabytesOf(data?.maxFileBytes ?? null);
    const workspaceText = draft.workspace ?? megabytesOf(data?.maxWorkspaceBytes ?? null);

    const put = async (patch: Partial<Pick<FileSettingsData, 'maxFileBytes' | 'maxWorkspaceBytes' | 'attachmentsOn' | 'intakeEmailAttachments'>>) => {
        if (!data) return;
        setBusy(true);
        try {
            const body = {
                maxFileBytes: data.maxFileBytes,
                maxWorkspaceBytes: data.maxWorkspaceBytes,
                attachmentsOn: data.attachmentsOn,
                intakeEmailAttachments: data.intakeEmailAttachments,
                ...patch,
            };
            await apiSend('PUT', apiUrl(FILE_SETTINGS_PATHS.settings), body, data.version > 0 ? { ifMatch: data.version } : undefined);
            setDraft({});
            toast.success(t('saved'));
        } catch (err) {
            toast.error(refusal(err, t('failed')));
        } finally {
            setBusy(false);
            await Promise.all([mutate(apiUrl(FILE_SETTINGS_PATHS.settings)), mutate(apiUrl(FILE_SETTINGS_PATHS.usage))]);
        }
    };

    const saveLimits = () => {
        const maxFileBytes = parseMegabytes(fileText);
        const maxWorkspaceBytes = parseMegabytes(workspaceText);
        if (maxFileBytes === 'invalid' || maxWorkspaceBytes === 'invalid') {
            toast.error(t('limitInvalid'));
            return;
        }
        void put({ maxFileBytes, maxWorkspaceBytes });
    };

    const used = usage.data ? usage.data.byteCount : null;
    const total = usage.data ? usage.data.maxWorkspaceBytes : null;

    return (
        <DashboardLayout header={{ title, description: t('description'), back: { smart: true } }} data-testid="file-settings-page">
            {!manage && <p className="text-sm text-content-muted">{t('readOnly')}</p>}
            {(settings.error || usage.error) && <p role="alert">{refusal(settings.error ?? usage.error, t('loadFailed'))}</p>}
            {usage.data && (
                <Card as="section" aria-labelledby="files-usage-heading" className="space-y-default">
                    <Heading level={2} id="files-usage-heading">
                        {t('usageHeading')}
                    </Heading>
                    <p className="text-sm" data-testid="files-usage">
                        {t('usageLine', { used: formatBytes(used), total: formatBytes(total) })}
                    </p>
                    {usage.data.reservedByteCount > 0 && <p className="text-xs text-content-muted">{t('reservedLine', { reserved: formatBytes(usage.data.reservedByteCount) })}</p>}
                    {!usage.data.storageConfigured && <p className="text-sm text-content-muted">{t('noStorage')}</p>}
                    {usage.data.storageConfigured && !usage.data.scannerConfigured && <p className="text-sm text-content-muted">{t('noScanner')}</p>}
                </Card>
            )}
            {data && (
                <>
                    <Card as="section" aria-labelledby="files-limits-heading" className="space-y-default">
                        <Heading level={2} id="files-limits-heading">
                            {t('limitsHeading')}
                        </Heading>
                        <p className="text-sm text-content-muted">{t('limitsHelp')}</p>
                        <form
                            className="space-y-default"
                            onSubmit={(e) => {
                                e.preventDefault();
                                saveLimits();
                            }}
                        >
                            <FormField label={t('maxFile')} description={t('ceilingHint', { ceiling: formatBytes(data.ceilings.maxFileBytes), inForce: formatBytes(data.effective.maxFileBytes) })}>
                                <Input id="files-max-file" inputMode="numeric" value={fileText} disabled={!manage || busy} placeholder={t('useCeiling')} onChange={(e) => setDraft((d) => ({ ...d, file: e.target.value }))} />
                            </FormField>
                            <FormField label={t('maxWorkspace')} description={t('ceilingHint', { ceiling: formatBytes(data.ceilings.maxWorkspaceBytes), inForce: formatBytes(data.effective.maxWorkspaceBytes) })}>
                                <Input id="files-max-workspace" inputMode="numeric" value={workspaceText} disabled={!manage || busy} placeholder={t('useCeiling')} onChange={(e) => setDraft((d) => ({ ...d, workspace: e.target.value }))} />
                            </FormField>
                            {manage && <Button type="submit" variant="primary" text={t('saveLimits')} disabled={busy} />}
                        </form>
                    </Card>
                    <Card as="section" aria-labelledby="files-switch-heading" className="space-y-default">
                        <Heading level={2} id="files-switch-heading">
                            {t('switchHeading')}
                        </Heading>
                        <div className="flex items-start gap-default">
                            <Switch id="files-attachments-on" checked={data.attachmentsOn} disabled={!manage || busy} onCheckedChange={(v) => void put({ attachmentsOn: v })} aria-label={t('attachmentsOn')} />
                            <div>
                                <p className="text-sm font-medium">{t('attachmentsOn')}</p>
                                <p className="text-xs text-content-muted">{t('attachmentsOnHelp')}</p>
                            </div>
                        </div>
                        <div className="flex items-start gap-default">
                            <Switch
                                id="files-intake-email"
                                checked={data.intakeEmailAttachments}
                                disabled={!manage || busy}
                                onCheckedChange={(v) => void put({ intakeEmailAttachments: v })}
                                aria-label={t('intakeEmailAttachments')}
                            />
                            <div>
                                <p className="text-sm font-medium">{t('intakeEmailAttachments')}</p>
                                <p className="text-xs text-content-muted">{t('intakeEmailAttachmentsHelp')}</p>
                            </div>
                        </div>
                    </Card>
                </>
            )}
        </DashboardLayout>
    );
}
