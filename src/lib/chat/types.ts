/**
 * Slack's client-safe shapes (sub-phase 5.4a; docs/chat.md): what Settings →
 * Chat and a member's chat accounts page read, and the affordances the server
 * hands them. Written fresh for Islestone.
 */
export type ChatProviderValue = 'SLACK';
export type ChatConnectionStateValue = 'CONNECTED' | 'REMOVED_AT_PROVIDER' | 'DISCONNECTING';
export type ChatConnectionStopReasonValue = 'UNINSTALLED_AT_PROVIDER' | 'TOKEN_REFUSED';

/** What a page offers (asked on the server, `chatAffordances`). */
export interface ChatAffordances {
    /** Settings → Chat opens: `integrations.manage`. */
    read: boolean;
    /** Connect, disconnect, remove another member's link: the key and a signed-in person. */
    manage: boolean;
}

export interface ChatConnectionData {
    id: string;
    provider: ChatProviderValue;
    /** The Slack workspace's name (decrypted for the reader). */
    name: string;
    state: ChatConnectionStateValue;
    stopReason: ChatConnectionStopReasonValue | null;
    connectedAt: string;
    lastReceivedAt: string | null;
    linkedAccounts: number;
    version: number;
}

export interface ChatSettingsView {
    /** Whether the deployment opens Slack and has its app configured. */
    slackAvailable: boolean;
    connections: ChatConnectionData[];
    /** At most this many connections of one provider. */
    connectionLimit: number;
}

export interface ChatIdentityData {
    id: string;
    userId: string;
    /** The member's name in Islestone, never the provider's profile. */
    name: string | null;
    linkedAt: string;
    lastActedAt: string | null;
}

export interface ChatIdentityPage {
    identities: ChatIdentityData[];
    nextCursor: string | null;
}

export interface MyChatAccount {
    connectionId: string;
    provider: ChatProviderValue;
    /** The Slack workspace's name. */
    name: string;
    state: ChatConnectionStateValue;
    /** The member's link to it, or null. */
    identity: { id: string; linkedAt: string; lastActedAt: string | null } | null;
}

export interface MyChatAccountsView {
    slackAvailable: boolean;
    /** Whether the caller may link (a person who reads work items, not a Guest). */
    mayLink: boolean;
    accounts: MyChatAccount[];
}

// ─── Chat channels (5.4b) ────────────────────────────────────────────

export type ChatChannelStatusValue = 'ENABLED' | 'REMOVED';
export type ChatChannelRemovalReasonValue = 'NOT_IN_CHANNEL' | 'CHANNEL_NOT_FOUND' | 'ARCHIVED';

/** One chat channel, as Settings → Chat and the rule builder read it. */
export interface ChatChannelData {
    id: string;
    provider: ChatProviderValue;
    connectionId: string;
    /** The channel's name as Slack gave it when it was added (decrypted for the reader). */
    name: string;
    status: ChatChannelStatusValue;
    removalReason: ChatChannelRemovalReasonValue | null;
    /** Slack said it is shared with another organisation: nothing is posted until it is added again. */
    sharedOutside: boolean;
    /** Whether a rule's post reaches it now: enabled, not shared, its connection connected. */
    postable: boolean;
    addedBy: { userId: string; name: string | null };
    addedAt: string;
    /** The live rules that post to it: how many, and the projects of the project rules among them. */
    rules: { count: number; workspaceRules: number; projects: Array<{ id: string; name: string }> };
    version: number;
}

export interface ChatChannelsView {
    slackAvailable: boolean;
    channels: ChatChannelData[];
    /** At most this many channels a workspace. */
    channelLimit: number;
}

/** What a chat channel post did, as the execution log names it (per channel id). */
export type ChatChannelPostQueueResult = 'queued' | 'removed' | 'shared' | 'gone' | 'disconnected' | 'unavailable' | 'not_queued';
