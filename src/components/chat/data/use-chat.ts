'use client';

/**
 * Slack's reads and writes in the browser (sub-phase 5.4a; ADR 0022): Settings
 * → Chat and a member's chat accounts, and (5.4b) the chat channels for
 * Settings → Chat and the rule builder's "Channels" picker. Reads go through
 * the tenant SWR cache at the routes' own paths; writes through `apiSend`.
 * "Disconnect", removing a member's link, "Unlink" and (5.4b) removing a
 * chat channel go through the undo toast
 * (`tests/guards/undo-toast-coverage.test.ts` lists this file): the row leaves
 * at once and the DELETE is sent when the window closes. "Connect Slack" and
 * "Link" answer Slack's URL, which the page navigates to.
 *
 * Nothing here decides who may write: the pages receive the affordances,
 * asked on the server. Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useMemo } from 'react';
import { useSWRConfig } from 'swr';
import useSWRInfinite from 'swr/infinite';

import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import type { ChatChannelData, ChatChannelsView, ChatConnectionData, ChatIdentityData, ChatIdentityPage, ChatSettingsView, MyChatAccountsView } from '@/lib/chat/types';
import { ApiClientError, apiGet, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { leaveForSlack } from '../navigate';

export const CHAT_PATHS = {
    connections: '/chat/connections',
    connectSlack: '/chat/connections/slack',
    connection: (id: string) => `/chat/connections/${encodeURIComponent(id)}`,
    identities: (id: string) => `/chat/connections/${encodeURIComponent(id)}/identities`,
    mine: '/chat/identities',
    link: '/chat/identities/link',
    identity: (id: string) => `/chat/identities/${encodeURIComponent(id)}`,
    channels: '/chat/channels',
    channel: (id: string) => `/chat/channels/${encodeURIComponent(id)}`,
} as const;

/** The refusal a person reads: the server's sentence, or `fallback`. */
export function chatRefusal(err: unknown, fallback: string): string {
    return err instanceof ApiClientError && err.reason ? err.reason : fallback;
}

export function useChatSettings(enabled: boolean) {
    return useTenantSWR<ChatSettingsView>(enabled ? CHAT_PATHS.connections : null);
}

/** The workspace's chat channels (5.4b): read only for a viewer who manages integrations (the page's affordance or held keys say so). */
export function useChatChannels(enabled: boolean) {
    return useTenantSWR<ChatChannelsView>(enabled ? CHAT_PATHS.channels : null);
}

export function useMyChatAccounts() {
    return useTenantSWR<MyChatAccountsView>(CHAT_PATHS.mine);
}

/** A connection's linked accounts, a page at a time ("Load more"). */
export function useChatIdentities(connectionId: string | null) {
    const apiUrl = useTenantApiUrl();
    const getKey = useCallback(
        (index: number, previous: ChatIdentityPage | null) => {
            if (!connectionId) return null;
            if (index > 0 && (!previous || !previous.nextCursor)) return null;
            const cursor = index === 0 ? '' : `?cursor=${encodeURIComponent(previous!.nextCursor!)}`;
            return apiUrl(`${CHAT_PATHS.identities(connectionId)}${cursor}`);
        },
        [apiUrl, connectionId],
    );
    const swr = useSWRInfinite<ChatIdentityPage, ApiClientError | Error>(getKey, (url: string) => apiGet<ChatIdentityPage>(url), { revalidateFirstPage: true });
    const identities = useMemo(() => (swr.data ?? []).flatMap((p) => p.identities), [swr.data]);
    const hasMore = Boolean(swr.data?.[swr.data.length - 1]?.nextCursor);
    return {
        identities,
        hasMore,
        loadMore: () => void swr.setSize(swr.size + 1),
        isLoading: swr.isLoading,
        error: swr.error,
        setPages: swr.mutate,
    };
}

export function useChatWrites() {
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const toast = useToast();
    const triggerUndo = useToastWithUndo();
    const t = useTranslations('chat.web');

    const revalidateSettings = useCallback(() => mutate(apiUrl(CHAT_PATHS.connections)), [mutate, apiUrl]);
    const revalidateMine = useCallback(() => mutate(apiUrl(CHAT_PATHS.mine)), [mutate, apiUrl]);
    const setSettings = useCallback(
        (update: (data: ChatSettingsView | undefined) => ChatSettingsView | undefined) =>
            mutate<ChatSettingsView>(apiUrl(CHAT_PATHS.connections), (current) => update(current), { revalidate: false }),
        [mutate, apiUrl],
    );
    const setMine = useCallback(
        (update: (data: MyChatAccountsView | undefined) => MyChatAccountsView | undefined) =>
            mutate<MyChatAccountsView>(apiUrl(CHAT_PATHS.mine), (current) => update(current), { revalidate: false }),
        [mutate, apiUrl],
    );

    /** "Disconnect" (through the undo toast): the connection shown as disconnecting, the DELETE sent when the window closes. */
    const disconnect = useCallback(
        (connection: ChatConnectionData) => {
            let before: ChatSettingsView | undefined;
            void setSettings((data) => {
                before = data;
                return data && { ...data, connections: data.connections.map((c) => (c.id === connection.id ? { ...c, state: 'DISCONNECTING' as const } : c)) };
            });
            triggerUndo({
                message: t('disconnected', { name: connection.name }),
                undoMessage: t('undo'),
                action: () => apiSend('DELETE', apiUrl(CHAT_PATHS.connection(connection.id))),
                undoAction: () => {
                    void setSettings(() => before);
                },
                onCommit: () => {
                    void revalidateSettings();
                },
                onError: (err) => {
                    void setSettings(() => before).then(() => revalidateSettings());
                    toast.error(chatRefusal(err, t('failed')));
                },
            });
        },
        [setSettings, triggerUndo, t, apiUrl, revalidateSettings, toast],
    );

    /** Removing a member's linked account from Settings → Chat (through the undo toast). */
    const removeIdentity = useCallback(
        (identity: ChatIdentityData, onChange: () => void) => {
            triggerUndo({
                message: t('removedLink', { name: identity.name ?? t('formerMember') }),
                undoMessage: t('undo'),
                action: () => apiSend('DELETE', apiUrl(CHAT_PATHS.identity(identity.id))),
                undoAction: () => undefined,
                onCommit: () => {
                    onChange();
                    void revalidateSettings();
                },
                onError: (err) => {
                    onChange();
                    toast.error(chatRefusal(err, t('failed')));
                },
            });
        },
        [triggerUndo, t, apiUrl, revalidateSettings, toast],
    );

    /** Removing a chat channel from Settings → Chat (5.4b, through the undo toast): the row leaves at once, the DELETE is sent when the window closes. */
    const setChannels = useCallback(
        (update: (data: ChatChannelsView | undefined) => ChatChannelsView | undefined) =>
            mutate<ChatChannelsView>(apiUrl(CHAT_PATHS.channels), (current) => update(current), { revalidate: false }),
        [mutate, apiUrl],
    );
    const removeChannel = useCallback(
        (channel: ChatChannelData) => {
            let before: ChatChannelsView | undefined;
            void setChannels((data) => {
                before = data;
                return data && { ...data, channels: data.channels.filter((c) => c.id !== channel.id) };
            });
            triggerUndo({
                message: t('removedChannel', { name: channel.name }),
                undoMessage: t('undo'),
                action: () => apiSend('DELETE', apiUrl(CHAT_PATHS.channel(channel.id))),
                undoAction: () => {
                    void setChannels(() => before);
                },
                onCommit: () => {
                    void mutate(apiUrl(CHAT_PATHS.channels));
                },
                onError: (err) => {
                    void setChannels(() => before).then(() => mutate(apiUrl(CHAT_PATHS.channels)));
                    toast.error(chatRefusal(err, t('failed')));
                },
            });
        },
        [setChannels, triggerUndo, t, apiUrl, mutate, toast],
    );

    /** "Unlink" one's own account (through the undo toast). */
    const unlink = useCallback(
        (connectionId: string, identityId: string, name: string) => {
            let before: MyChatAccountsView | undefined;
            void setMine((data) => {
                before = data;
                return data && { ...data, accounts: data.accounts.map((a) => (a.connectionId === connectionId ? { ...a, identity: null } : a)) };
            });
            triggerUndo({
                message: t('unlinked', { name }),
                undoMessage: t('undo'),
                action: () => apiSend('DELETE', apiUrl(CHAT_PATHS.identity(identityId))),
                undoAction: () => {
                    void setMine(() => before);
                },
                onCommit: () => {
                    void revalidateMine();
                },
                onError: (err) => {
                    void setMine(() => before).then(() => revalidateMine());
                    toast.error(chatRefusal(err, t('failed')));
                },
            });
        },
        [setMine, triggerUndo, t, apiUrl, revalidateMine, toast],
    );

    return useMemo(
        () => ({
            /** "Connect Slack": leaves for Slack's install page, or answers the refusal. */
            async connectSlack(): Promise<string | null> {
                try {
                    const { authorizeUrl } = await apiSend<{ authorizeUrl: string }>('POST', apiUrl(CHAT_PATHS.connectSlack));
                    leaveForSlack(authorizeUrl);
                    return null;
                } catch (err) {
                    return chatRefusal(err, t('failed'));
                }
            },
            /** "Link": leaves for Sign in with Slack, or answers the refusal. */
            async link(connectionId: string): Promise<string | null> {
                try {
                    const { authorizeUrl } = await apiSend<{ authorizeUrl: string }>('POST', apiUrl(CHAT_PATHS.link), { connectionId });
                    leaveForSlack(authorizeUrl);
                    return null;
                } catch (err) {
                    return chatRefusal(err, t('failed'));
                }
            },
            disconnect,
            removeIdentity,
            removeChannel,
            unlink,
        }),
        [apiUrl, t, disconnect, removeIdentity, removeChannel, unlink],
    );
}
