import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { ChatAccounts } from '@/components/chat/ChatAccounts';
import { isSlackOpen } from '@/lib/chat/switch';
import { chatAccountsPageOffered } from '@/lib/server/chat-pages.server';

/**
 * Your chat accounts (sub-phase 5.4a; ADR 0022; decisions 704 and 705): a
 * member's own linked Slack accounts. Under the workspace layout (past its MFA
 * gate); offered to a person who reads work items (a guest gets a 404, decision
 * 204), and closed by `CHAT_SLACK` (a 404). `?slack=` is the identity
 * callback's outcome.
 */
export default async function ChatAccountsPage({
    params,
    searchParams,
}: {
    params: Promise<{ tenantSlug: string }>;
    searchParams: Promise<{ slack?: string | string[] }>;
}) {
    const { tenantSlug } = await params;
    const { slack } = await searchParams;
    if (!isSlackOpen() || !(await chatAccountsPageOffered(tenantSlug))) notFound();
    const t = await getTranslations('account.chat');
    return <ChatAccounts title={t('title')} outcome={typeof slack === 'string' ? slack : null} />;
}
