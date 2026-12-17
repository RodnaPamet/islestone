import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { ChatSettings } from '@/components/chat/ChatSettings';
import { isSlackOpen } from '@/lib/chat/switch';
import { settingsPageAccess } from '@/lib/server/settings-pages.server';

/**
 * Settings → Chat (sub-phase 5.4a; ADR 0022; docs/chat.md). Behind the
 * Settings gate; reading it takes `integrations.manage` (a 404 otherwise),
 * and closed by `CHAT_SLACK` (a 404). What the page offers is asked on the
 * server (`chatAffordances`). `?slack=` is the install callback's outcome.
 */
export default async function ChatSettingsPage({
    params,
    searchParams,
}: {
    params: Promise<{ tenantSlug: string }>;
    searchParams: Promise<{ slack?: string | string[] }>;
}) {
    const { tenantSlug } = await params;
    const { slack } = await searchParams;
    if (!isSlackOpen()) notFound();
    const { chat } = await settingsPageAccess(tenantSlug);
    if (!chat.read) notFound();
    const t = await getTranslations('settings.chat');
    return <ChatSettings title={t('title')} affordances={chat} outcome={typeof slack === 'string' ? slack : null} />;
}
