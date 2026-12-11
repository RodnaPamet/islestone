'use client';

/**
 * Settings → Electrical design (sub-phase 4.6a; owner decision 411;
 * `docs/electrical.md`, "The setting"): the workspace's one switch. On,
 * "New canvas" offers the Electrical design kind and the "Solar single-line
 * diagram" starter, and an electrical design canvas shows its palette and
 * inspector; off, neither, and every canvas made before still renders and
 * keeps its symbols. Off by default.
 *
 * The page reads `GET /electrical-design-settings` (`admin.view`) and writes
 * `PUT` (`admin.manage`) on the version it read (`If-Match`; no header while
 * nothing is saved, version 0). The write is offered only when `manage` is
 * true, asked on the server (`electricalDesignSettingsAffordances`).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useSWRConfig } from 'swr';

import { Card } from '@inflect/ui/components/ui/card';
import { Heading } from '@inflect/ui/components/ui/typography';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { useToast } from '@/components/ui/hooks';
import { Switch } from '@/components/ui/switch';
import { ApiClientError, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import type { ElectricalDesignSettingsData } from '@/lib/electrical/types';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

export const ELECTRICAL_DESIGN_SETTINGS_PATH = '/electrical-design-settings';

function refusal(err: unknown, fallback: string): string {
    return err instanceof ApiClientError && err.reason ? err.reason : fallback;
}

export function ElectricalDesignSettings({ title, manage }: { title: string; manage: boolean }) {
    const t = useTranslations('settings.electricalDesign');
    const toast = useToast();
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const settings = useTenantSWR<ElectricalDesignSettingsData>(ELECTRICAL_DESIGN_SETTINGS_PATH);
    const [busy, setBusy] = useState(false);
    const data = settings.data;

    const put = async (enabled: boolean) => {
        if (!data) return;
        setBusy(true);
        try {
            await apiSend('PUT', apiUrl(ELECTRICAL_DESIGN_SETTINGS_PATH), { enabled }, data.version > 0 ? { ifMatch: data.version } : undefined);
            toast.success(enabled ? t('turnedOn') : t('turnedOff'));
        } catch (err) {
            toast.error(refusal(err, t('failed')));
        } finally {
            setBusy(false);
            await mutate(apiUrl(ELECTRICAL_DESIGN_SETTINGS_PATH));
        }
    };

    return (
        <DashboardLayout header={{ title, description: t('description'), back: { smart: true } }} data-testid="electrical-design-settings-page">
            {!manage && <p className="text-sm text-content-muted">{t('readOnly')}</p>}
            {settings.error && <p role="alert">{refusal(settings.error, t('loadFailed'))}</p>}
            {data && (
                <Card as="section" aria-labelledby="electrical-design-heading" className="space-y-default">
                    <Heading level={2} id="electrical-design-heading">
                        {t('switchHeading')}
                    </Heading>
                    <div className="flex items-start gap-default">
                        <Switch
                            id="electrical-design-enabled"
                            checked={data.enabled}
                            disabled={!manage || busy}
                            onCheckedChange={(v) => void put(v)}
                            aria-label={t('enabled')}
                        />
                        <div>
                            <p className="text-sm font-medium">{t('enabled')}</p>
                            <p className="text-xs text-content-muted">{t('enabledHelp')}</p>
                        </div>
                    </div>
                    <p className="text-xs text-content-muted">{t('offKeeps')}</p>
                </Card>
            )}
        </DashboardLayout>
    );
}
