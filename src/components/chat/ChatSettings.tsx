'use client';

/**
 * Settings → Chat (sub-phase 5.4a; ADR 0022; owner decisions 700, 701, 703
 * and 705): "Connect Slack", the connected Slack workspaces with their state,
 * last activity and linked accounts, "Remove" on a member's link and
 * "Disconnect" (each through the undo toast); and (5.4b, decision 711) the
 * chat channels automation rules post to, each with who added it, whether a
 * post reaches it and the projects of the rules naming it, and "Remove"
 * (through the undo toast). A channel is added from Slack, never here. What the caller may do is asked
 * on the server (`chatAffordances`); without it the page offers no write.
 * `?slack=` is the install callback's outcome.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { Card } from '@inflect/ui/components/ui/card';
import { Plus } from '@inflect/ui/components/ui/icons/nucleo';
import { Heading } from '@inflect/ui/components/ui/typography';
import { formatDateTime } from '@inflect/ui/lib/format-date';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import type { ChatAffordances, ChatChannelData, ChatConnectionData } from '@/lib/chat/types';

import { useChatChannels, useChatIdentities, useChatSettings, useChatWrites } from './data/use-chat';

const OUTCOMES = ['connected', 'declined', 'failed', 'refused', 'in_use', 'org_install', 'limit', 'disconnecting', 'wrong_app'] as const;

function LinkedAccounts({ connection, canManage }: { connection: ChatConnectionData; canManage: boolean }) {
    const tLinked = useTranslations('settings.chat');
    const [open, setOpen] = useState(false);
    const { identities, hasMore, loadMore, isLoading, error, setPages } = useChatIdentities(open ? connection.id : null);
    const writes = useChatWrites();
    const listId = `chat-identities-${connection.id}`;
    return (
        <div className="space-y-tight">
            <Button variant="secondary" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((v) => !v)}>
                {open ? tLinked('hideLinked') : tLinked('showLinked', { count: connection.linkedAccounts })}
            </Button>
            {open && (
                <div id={listId} className="space-y-tight">
                    {error && <p role="alert">{tLinked('loadFailed')}</p>}
                    {isLoading && <p className="text-sm text-content-muted">{tLinked('loading')}</p>}
                    {!isLoading && identities.length === 0 && <p className="text-sm text-content-muted">{tLinked('noLinked')}</p>}
                    <ul className="space-y-tight">
                        {identities.map((identity) => (
                            <li key={identity.id} className="flex items-center justify-between gap-default text-sm">
                                <span>
                                    {identity.name ?? tLinked('formerMember')}{' '}
                                    <span className="text-content-muted">
                                        {identity.lastActedAt ? tLinked('lastActed', { when: formatDateTime(identity.lastActedAt) }) : tLinked('neverActed')}
                                    </span>
                                </span>
                                {canManage && (
                                    <Button
                                        variant="secondary"
                                        aria-label={tLinked('removeLinkOf', { name: identity.name ?? tLinked('formerMember') })}
                                        onClick={() => {
                                            void setPages((pages) => pages?.map((p) => ({ ...p, identities: p.identities.filter((i) => i.id !== identity.id) })), { revalidate: false });
                                            writes.removeIdentity(identity, () => void setPages());
                                        }}
                                    >
                                        {tLinked('removeLink')}
                                    </Button>
                                )}
                            </li>
                        ))}
                    </ul>
                    {hasMore && (
                        <Button variant="secondary" onClick={loadMore}>
                            {tLinked('loadMore')}
                        </Button>
                    )}
                </div>
            )}
        </div>
    );
}

/** A channel's state in one phrase: posting, or why not. */
function channelStateKey(channel: ChatChannelData): string {
    if (channel.status === 'REMOVED') return `channelState.${channel.removalReason ?? 'REMOVED'}`;
    if (channel.sharedOutside) return 'channelState.SHARED_OUTSIDE';
    if (!channel.postable) return 'channelState.CONNECTION_STOPPED';
    return 'channelState.POSTING';
}

function ChatChannels({ canManage }: { canManage: boolean }) {
    const tChannels = useTranslations('settings.chat');
    const { data, error } = useChatChannels(true);
    const writes = useChatWrites();
    return (
        <Card as="section" aria-labelledby="chat-channels-heading" className="space-y-default">
            <Heading level={2} id="chat-channels-heading">
                {tChannels('channelsHeading')}
            </Heading>
            <p className="text-sm text-content-muted">{tChannels('channelsBody')}</p>
            {error && <p role="alert">{tChannels('channelsLoadFailed')}</p>}
            {data && data.channels.length === 0 && <p className="text-sm">{tChannels('noChannels')}</p>}
            {data && data.channels.length > 0 && (
                <ul className="space-y-tight" aria-label={tChannels('channelsHeading')}>
                    {data.channels.map((channel) => (
                        <li key={channel.id} className="flex flex-wrap items-start justify-between gap-default text-sm">
                            <div className="space-y-tight">
                                <p className="font-medium text-content-emphasis">{tChannels('channelName', { name: channel.name })}</p>
                                <p className="text-content-muted">
                                    {tChannels(channelStateKey(channel))} · {tChannels('channelAddedBy', { name: channel.addedBy.name ?? tChannels('formerMember'), when: formatDateTime(channel.addedAt) })}
                                </p>
                                <p className="text-content-muted">
                                    {channel.rules.count === 0
                                        ? tChannels('channelNoRules')
                                        : tChannels('channelRules', {
                                              count: channel.rules.count,
                                              projects: [...(channel.rules.workspaceRules > 0 ? [tChannels('channelWorkspaceRules')] : []), ...channel.rules.projects.map((p) => p.name)].join(', ') || tChannels('channelProjectsHidden'),
                                          })}
                                </p>
                            </div>
                            {canManage && (
                                <Button variant="secondary" aria-label={tChannels('removeChannelOf', { name: channel.name })} onClick={() => writes.removeChannel(channel)}>
                                    {tChannels('removeChannel')}
                                </Button>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </Card>
    );
}

export function ChatSettings({ title, affordances, outcome }: { title: string; affordances: ChatAffordances; outcome?: string | null }) {
    const t = useTranslations('settings.chat');
    const { data, error } = useChatSettings(affordances.read);
    const writes = useChatWrites();
    const [busy, setBusy] = useState(false);
    const [refusal, setRefusal] = useState<string | null>(null);
    const shown = OUTCOMES.find((o) => o === outcome);
    const slack = data?.connections.filter((c) => c.provider === 'SLACK') ?? [];
    const mayConnect = affordances.manage && data?.slackAvailable && slack.length < (data?.connectionLimit ?? 0);

    return (
        <DashboardLayout header={{ title, description: t('description'), back: { smart: true } }} data-testid="chat-settings-page">
            {!affordances.read && <p className="text-sm text-content-muted">{t('noAccess')}</p>}
            {shown && (
                <p role="status" className="text-sm">
                    {t(`outcome.${shown}`)}
                </p>
            )}
            {error && <p role="alert">{t('loadFailed')}</p>}
            {refusal && <p role="alert">{refusal}</p>}
            {data && !data.slackAvailable && <p className="text-sm text-content-muted">{t('unavailable')}</p>}
            {data && (
                <Card as="section" aria-labelledby="chat-slack-heading" className="space-y-default">
                    <div className="flex items-center justify-between gap-default">
                        <Heading level={2} id="chat-slack-heading">
                            {t('slackHeading')}
                        </Heading>
                        {mayConnect && (
                            <Button
                                variant="primary"
                                icon={<Plus />}
                                disabled={busy}
                                onClick={() => {
                                    setBusy(true);
                                    setRefusal(null);
                                    void writes.connectSlack().then((r) => {
                                        setRefusal(r);
                                        setBusy(false);
                                    });
                                }}
                            >
                                {t('connect')}
                            </Button>
                        )}
                    </div>
                    <p className="text-sm text-content-muted">{t('slackBody')}</p>
                    {slack.length === 0 && <p className="text-sm">{t('none')}</p>}
                    <ul className="space-y-default">
                        {slack.map((connection) => (
                            <li key={connection.id}>
                                <Card as="article" aria-labelledby={`chat-connection-${connection.id}`} className="space-y-tight">
                                    <Heading level={3} id={`chat-connection-${connection.id}`}>
                                        {connection.name}
                                    </Heading>
                                    <dl className="grid grid-cols-[auto_1fr] gap-x-default gap-y-tight text-sm">
                                        <dt className="text-content-muted">{t('stateLabel')}</dt>
                                        <dd>{t(`state.${connection.stopReason ?? connection.state}`)}</dd>
                                        <dt className="text-content-muted">{t('connectedLabel')}</dt>
                                        <dd>{formatDateTime(connection.connectedAt)}</dd>
                                        <dt className="text-content-muted">{t('lastActivityLabel')}</dt>
                                        <dd>{connection.lastReceivedAt ? formatDateTime(connection.lastReceivedAt) : t('noActivity')}</dd>
                                    </dl>
                                    <LinkedAccounts connection={connection} canManage={affordances.manage} />
                                    {affordances.manage && connection.state !== 'DISCONNECTING' && (
                                        <div className="space-y-tight">
                                            <p className="text-sm text-content-muted">{t('disconnectBody')}</p>
                                            <Button variant="destructive" onClick={() => writes.disconnect(connection)} aria-label={t('disconnectOf', { name: connection.name })}>
                                                {t('disconnect')}
                                            </Button>
                                        </div>
                                    )}
                                </Card>
                            </li>
                        ))}
                    </ul>
                </Card>
            )}
            {data && data.slackAvailable && affordances.read && <ChatChannels canManage={affordances.manage} />}
        </DashboardLayout>
    );
}
