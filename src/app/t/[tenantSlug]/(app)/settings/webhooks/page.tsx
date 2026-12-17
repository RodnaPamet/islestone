import { notFound } from 'next/navigation';

import { WebhooksSettings } from '@/components/webhooks/WebhooksSettings';
import { settingsPageAccess } from '@/lib/server/settings-pages.server';

/**
 * Settings → Webhooks (sub-phase 5.2c; docs/webhooks.md). Behind the Settings
 * gate; reading webhooks takes `integrations.manage` (a 404 otherwise), and
 * what the page offers is asked on the server (`webhookAffordances`).
 */
export default async function WebhooksSettingsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const { webhooks } = await settingsPageAccess(tenantSlug);
    if (!webhooks.read) notFound();
    return <WebhooksSettings affordances={webhooks} />;
}
