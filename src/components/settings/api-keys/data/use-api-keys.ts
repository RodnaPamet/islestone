'use client';

/**
 * Settings → API keys' reads and writes (sub-phase 5.2a; owner decisions 645
 * to 651). Reads go through the tenant SWR cache at the route's own path (one's
 * own keys, or every key with `?all=true` for a holder of `api_keys.manage`);
 * writes through `apiSend`. Revoking goes through the undo toast
 * (`tests/guards/undo-toast-coverage.test.ts` lists this file): the row shows
 * as revoked at once and the DELETE is sent when the window closes. A create
 * or a "Replace key" answers the secret, which the page shows once and keeps
 * nowhere else.
 *
 * Nothing here decides who may write: the page receives the affordances,
 * asked on the server, and each row its `viewer`.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useCallback, useMemo } from 'react';
import { useSWRConfig } from 'swr';

import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import type { ApiKeyData, ApiKeyListResponse, CreatedApiKey } from '@/lib/api-keys/types';
import { ApiClientError, apiSend } from '@/lib/data/api-client';
import { useTenantSWR } from '@/lib/data/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

export const API_KEYS_PATH = '/api-keys';

export function apiKeysPath(all: boolean): string {
    return all ? `${API_KEYS_PATH}?all=true` : API_KEYS_PATH;
}

export function useApiKeys(all: boolean) {
    return useTenantSWR<ApiKeyListResponse>(apiKeysPath(all));
}

/** The projects a key may be limited to: those the person sees. */
export function useKeyProjects(enabled: boolean) {
    return useTenantSWR<Array<{ id: string; name: string; keyPrefix: string; archivedAt: string | null }>>(enabled ? '/projects' : null);
}

/** The refusal a person reads: the server's sentence, or `fallback`. */
export function apiKeyRefusal(err: unknown, fallback: string): string {
    return err instanceof ApiClientError && err.reason ? err.reason : fallback;
}

export interface ApiKeyCreateBody {
    name: string;
    scopes: string[];
    projectIds: string[] | null;
    expiresOn: string | null;
}

export function useApiKeyWrites(all: boolean) {
    const apiUrl = useTenantApiUrl();
    const { mutate } = useSWRConfig();
    const toast = useToast();
    const triggerUndo = useToastWithUndo();
    const t = useTranslations('settings.apiKeys');
    const path = apiKeysPath(all);

    const revalidate = useCallback(
        () => Promise.all([mutate(apiUrl(apiKeysPath(false))), mutate(apiUrl(apiKeysPath(true)))]),
        [mutate, apiUrl],
    );
    const setRows = useCallback(
        (update: (data: ApiKeyListResponse | undefined) => ApiKeyListResponse | undefined) =>
            mutate<ApiKeyListResponse>(apiUrl(path), (current) => update(current), { revalidate: false }),
        [mutate, apiUrl, path],
    );

    const revoke = useCallback(
        (key: ApiKeyData) => {
            let before: ApiKeyListResponse | undefined;
            void setRows((data) => {
                before = data;
                return data && { ...data, keys: data.keys.map((k) => (k.id === key.id ? { ...k, revokedAt: new Date().toISOString(), viewer: { revoke: false, replace: false } } : k)) };
            });
            triggerUndo({
                message: t('revoked', { name: key.name }),
                undoMessage: t('undo'),
                action: () => apiSend('DELETE', apiUrl(`${API_KEYS_PATH}/${encodeURIComponent(key.id)}`)),
                undoAction: () => {
                    void setRows(() => before);
                },
                onCommit: () => {
                    void revalidate();
                },
                onError: (err) => {
                    void setRows(() => before).then(() => revalidate());
                    toast.error(apiKeyRefusal(err, t('failed')));
                },
            });
        },
        [setRows, triggerUndo, t, apiUrl, revalidate, toast],
    );

    return useMemo(
        () => ({
            /** Make a key: the secret to show once, or the refusal. */
            async create(body: ApiKeyCreateBody): Promise<{ created: CreatedApiKey } | { refusal: string }> {
                try {
                    const created = await apiSend<CreatedApiKey>('POST', apiUrl(API_KEYS_PATH), body);
                    await revalidate();
                    return { created };
                } catch (err) {
                    return { refusal: apiKeyRefusal(err, t('failed')) };
                }
            },
            /** "Replace key": the new secret to show once, or the refusal. */
            async replace(key: ApiKeyData, expiresOn: string | null): Promise<{ created: CreatedApiKey } | { refusal: string }> {
                try {
                    const created = await apiSend<CreatedApiKey>('POST', apiUrl(`${API_KEYS_PATH}/${encodeURIComponent(key.id)}/replace`), { expiresOn });
                    await revalidate();
                    return { created };
                } catch (err) {
                    return { refusal: apiKeyRefusal(err, t('failed')) };
                }
            },
            revoke,
        }),
        [apiUrl, revalidate, revoke, t],
    );
}
