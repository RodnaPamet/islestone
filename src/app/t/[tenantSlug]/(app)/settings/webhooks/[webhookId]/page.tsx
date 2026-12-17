import { notFound } from 'next/navigation';

import { WebhookDeliveryLog } from '@/components/webhooks/WebhookDeliveryLog';
import { settingsPageAccess } from '@/lib/server/settings-pages.server';

/**
 * A webhook's delivery log (sub-phase 5.2c; docs/webhooks.md): its
 * deliveries of the last 30 days, each with its attempts and payload, and
 * "Send again". Behind the Settings gate and `integrations.manage`; what the
 * page offers is asked on the server.
 */
export default async function WebhookDeliveryLogPage({ params }: { params: Promise<{ tenantSlug: string; webhookId: string }> }) {
    const { tenantSlug, webhookId } = await params;
    const { webhooks } = await settingsPageAccess(tenantSlug);
    if (!webhooks.read) notFound();
    return <WebhookDeliveryLog webhookId={webhookId} affordances={webhooks} />;
}
