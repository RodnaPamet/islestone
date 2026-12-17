'use client';

/**
 * Your chat accounts (sub-phase 5.4a; ADR 0022; owner decisions 704 and 705):
 * for each Slack workspace this workspace connected, "Link" (signing in with
 * Slack) or "Unlink" (through the undo toast), and what a link lets Slack do
 * as you. `?slack=` is the identity callback's outcome. Nothing here decides
 * who may link: the read says it (`mayLink`, asked on the server).
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Card } from '@inflect/ui/components/ui/card';
import { Heading } from '@inflect/ui/components/ui/typography';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { DashboardLayout } from '@/components/layout/DashboardLayout';

import { useChatWrites, useMyChatAccounts } from './data/use-chat';

const OUTCOMES = ['linked', 'declined', 'failed', 'refused', 'in_use', 'already_linked', 'not_connected'] as const;

export function ChatAccounts({ title, outcome }: { title: string; outcome?: string | null }) {
    const t = useTranslations('account.chat');
    const { data, error } = useMyChatAccounts();
    const writes = useChatWrites();
    const [busy, setBusy] = useState<string | null>(null);
    const [refusal, setRefusal] = useState<string | null>(null);
    const shown = OUTCOMES.find((o) => o === outcome);

    return (
        <DashboardLayout header={{ title, description: t('description'), back: { smart: true } }} data-testid="chat-accounts-page">
            {shown && (
                <p role="status" className="text-sm">
                    {t(`outcome.${shown}`)}
                </p>
            )}
            {error && <p role="alert">{t('loadFailed')}</p>}
            {refusal && <p role="alert">{refusal}</p>}
            <Card as="section" aria-labelledby="chat-accounts-what" className="space-y-tight">
                <Heading level={2} id="chat-accounts-what">
                    {t('whatHeading')}
                </Heading>
                <ul className="list-disc space-y-tight pl-5 text-sm">
                    <li>{t('whatCreate')}</li>
                    <li>{t('whatPreview')}</li>
                    <li>{t('whatNot')}</li>
                </ul>
            </Card>
            {data && !data.slackAvailable && <p className="text-sm text-content-muted">{t('unavailable')}</p>}
            {data && data.slackAvailable && data.accounts.length === 0 && <p className="text-sm">{t('none')}</p>}
            {data && data.accounts.length > 0 && (
                <ul className="space-y-default">
                    {data.accounts.map((account) => (
                        <li key={account.connectionId}>
                            <Card as="section" aria-labelledby={`chat-account-${account.connectionId}`} className="space-y-tight">
                                <Heading level={2} id={`chat-account-${account.connectionId}`}>
                                    {t('slackWorkspace', { name: account.name })}
                                </Heading>
                                {account.identity ? (
                                    <>
                                        <p className="text-sm">{t('linkedSince', { when: formatDateTime(account.identity.linkedAt) })}</p>
                                        <Button
                                            variant="secondary"
                                            aria-label={t('unlinkOf', { name: account.name })}
                                            onClick={() => writes.unlink(account.connectionId, account.identity!.id, account.name)}
                                        >
                                            {t('unlink')}
                                        </Button>
                                    </>
                                ) : account.state !== 'CONNECTED' ? (
                                    <p className="text-sm text-content-muted">{t('notConnected')}</p>
                                ) : data.mayLink ? (
                                    <>
                                        <p className="text-sm text-content-muted">{t('notLinked')}</p>
                                        <Button
                                            variant="primary"
                                            disabled={busy !== null}
                                            aria-label={t('linkOf', { name: account.name })}
                                            onClick={() => {
                                                setBusy(account.connectionId);
                                                setRefusal(null);
                                                void writes.link(account.connectionId).then((r) => {
                                                    setRefusal(r);
                                                    setBusy(null);
                                                });
                                            }}
                                        >
                                            {t('link')}
                                        </Button>
                                    </>
                                ) : (
                                    <p className="text-sm text-content-muted">{t('mayNotLink')}</p>
                                )}
                            </Card>
                        </li>
                    ))}
                </ul>
            )}
        </DashboardLayout>
    );
}
