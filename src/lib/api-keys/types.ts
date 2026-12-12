/**
 * Client-safe shapes of Settings → API keys (sub-phase 5.2a; owner decisions
 * 645 to 651; ADR 0020). The secret travels only in `CreatedApiKey`, the
 * answer to a create or a "Replace key", once.
 */
import type { ApiKeyScope } from './scopes';

/** Limits the form and the usecase share (decisions 648 and 649, the map's caps). */
export const API_KEY_LIMITS = {
    nameMax: 100,
    projectsMax: 50,
    expiryMaxDays: 365,
    livePerPerson: 25,
    livePerWorkspace: 500,
    /** "Replace key": the replaced key keeps working this long (decision 649). */
    replaceOverlapHours: 24,
} as const;

export const API_KEY_LIMIT = 'API_KEY_LIMIT' as const;

export type ApiKeyRevokedReasonName = 'BY_PERSON' | 'BY_ADMIN' | 'MEMBER_REMOVED' | 'REPLACED';

/** What a row shows; never the key or its hash. */
export interface ApiKeyData {
    id: string;
    name: string;
    /** The first 12 characters (`islk_` and seven), for recognising a key. */
    keyPrefix: string;
    scopes: ApiKeyScope[];
    /** The person the key acts for. */
    person: { id: string; name: string | null };
    /** `null`: every project the person sees; else the named ones the viewer sees. */
    projects: Array<{ id: string; name: string; keyPrefix: string }> | null;
    /** Named projects the viewer does not see, or that are gone. */
    hiddenProjectCount: number;
    /** `null`: no expiry (decision 649). ISO-8601. */
    expiresAt: string | null;
    expired: boolean;
    revokedAt: string | null;
    revokedReason: ApiKeyRevokedReasonName | null;
    lastUsedAt: string | null;
    createdAt: string;
    /** Made by "Replace key" from this key. */
    replacesKeyId: string | null;
    /** What the viewer may do to this row, asked on the server. */
    viewer: { revoke: boolean; replace: boolean };
}

export interface ApiKeyListResponse {
    keys: ApiKeyData[];
    /** `true` when the list is every key of the workspace (`api_keys.manage`). */
    all: boolean;
}

/** The answer to a create or a replace: the row, and the secret shown once. */
export interface CreatedApiKey {
    key: ApiKeyData;
    secret: string;
}

/** What Settings → API keys offers, asked on the server (`apiKeyAffordances`). */
export interface ApiKeyAffordances {
    /** Make, replace and revoke one's own keys (`api_keys.create`, a person). */
    create: boolean;
    /** See and revoke every key of the workspace (`api_keys.manage`). */
    manageAll: boolean;
    /** The scopes the person holds every key of; the form offers only these. */
    scopes: ApiKeyScope[];
}
