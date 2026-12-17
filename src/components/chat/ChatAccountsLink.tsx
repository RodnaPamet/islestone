'use client';

/**
 * The way from Inbox → Notification preferences to "Your chat accounts"
 * (sub-phase 5.4a): offered by the server when Slack is open and the member
 * may link an account. Written fresh for Islestone.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Card } from '@inflect/ui/components/ui/card';
import { Heading } from '@inflect/ui/components/ui/typography';
import { useTenantHref } from '@/lib/tenant-context-provider';

export function ChatAccountsLink() {
    const t = useTranslations('account.chat');
    const tenantHref = useTenantHref();
    return (
        <Card as="section" aria-labelledby="chat-accounts-link-heading" className="space-y-tight">
            <Heading level={2} id="chat-accounts-link-heading">
                {t('linkHeading')}
            </Heading>
            <p className="text-sm text-content-muted">{t('linkBody')}</p>
            <Link href={tenantHref('/account/chat')} className="text-sm text-content-emphasis underline">
                {t('open')}
            </Link>
        </Card>
    );
}
