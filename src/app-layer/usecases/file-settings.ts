/**
 * Settings → Files (sub-phase 4.4a; docs/porting/maps/4.4.md, "TenantFileSettings"
 * and "Keys and who sees what"; owner decision 453). The only module that
 * writes `TenantFileSettings`.
 *
 *   - **Read** (`admin.view`): the workspace's limits (NULL: the deployment's
 *     ceiling), its switch, intake email's attachments (decision 455, used
 *     by 4.4d), the ceilings and the limits in force.
 *   - **Change** (`admin.manage`): each limit at or below the ceiling read
 *     now (400 `FILE_LIMIT_ABOVE_CEILING`, `WORKSPACE_LIMIT_ABOVE_CEILING`),
 *     the per-file limit within the total (400 `FILE_LIMIT_ABOVE_WORKSPACE_LIMIT`);
 *     `If-Match` the version read (409 `VERSION_CONFLICT`; none while no row is saved);
 *     audited `FILE_SETTINGS_CHANGED` with the fields before and after.
 *     Nothing stored changes: a lower limit refuses new uploads only.
 *   - **Usage** (`admin.view`): stored and reserved bytes, and whether this
 *     deployment has a store and a scanner.
 *
 * Written fresh for Islestone.
 */
import { logEvent } from '../events/audit';
import { assertCanManageFileSettings, assertCanReadFileSettings } from '../policies/file.policies';
import { FileRepository, type FileSettingsRow } from '../repositories/FileRepository';
import type { RequestContext } from '../types';
import { env } from '@/env';
import { runInTenantContext, runInTenantReadContext } from '@/lib/db-context';
import { ConflictError, badRequest } from '@/lib/errors/types';
import { fileCeilings } from '@/lib/files/config';
import { effectiveLimits, limitsRefusal } from '@/lib/files/limits';
import type { FileSettingsData, FileUsageData } from '@/lib/files/types';
import type { FileSettingsInput } from '@/lib/schemas/files';
import { configuredStorageName } from '@/lib/storage';

const DEFAULTS: Omit<FileSettingsRow, 'version'> = {
    maxFileBytes: null,
    maxWorkspaceBytes: null,
    attachmentsOn: true,
    intakeEmailAttachments: true,
};

const REFUSAL_MESSAGES = {
    LIMIT_NOT_POSITIVE: 'A limit is at least one byte.',
    FILE_LIMIT_ABOVE_CEILING: 'The per-file limit is above what this deployment allows.',
    WORKSPACE_LIMIT_ABOVE_CEILING: 'The workspace total is above what this deployment allows.',
    FILE_LIMIT_ABOVE_WORKSPACE_LIMIT: 'The per-file limit is above the workspace total.',
} as const;

function toData(row: FileSettingsRow | null): FileSettingsData {
    const ceilings = fileCeilings();
    const settings = row ?? { ...DEFAULTS, version: 0 };
    const effective = effectiveLimits(ceilings, settings);
    return {
        maxFileBytes: settings.maxFileBytes === null ? null : Number(settings.maxFileBytes),
        maxWorkspaceBytes: settings.maxWorkspaceBytes === null ? null : Number(settings.maxWorkspaceBytes),
        attachmentsOn: settings.attachmentsOn,
        intakeEmailAttachments: settings.intakeEmailAttachments,
        version: settings.version,
        ceilings: { maxFileBytes: Number(ceilings.maxFileBytes), maxWorkspaceBytes: Number(ceilings.maxWorkspaceBytes) },
        effective: { maxFileBytes: Number(effective.maxFileBytes), maxWorkspaceBytes: Number(effective.maxWorkspaceBytes) },
    };
}

function plain(row: Omit<FileSettingsRow, 'version'>): Record<string, unknown> {
    return {
        maxFileBytes: row.maxFileBytes === null ? null : Number(row.maxFileBytes),
        maxWorkspaceBytes: row.maxWorkspaceBytes === null ? null : Number(row.maxWorkspaceBytes),
        attachmentsOn: row.attachmentsOn,
        intakeEmailAttachments: row.intakeEmailAttachments,
    };
}

export async function getFileSettings(ctx: RequestContext): Promise<FileSettingsData> {
    assertCanReadFileSettings(ctx);
    return toData(await runInTenantReadContext(ctx, (db) => FileRepository.getSettings(db, ctx)));
}

export async function setFileSettings(ctx: RequestContext, input: FileSettingsInput, expectedVersion?: number): Promise<FileSettingsData> {
    assertCanManageFileSettings(ctx);
    const next: Omit<FileSettingsRow, 'version'> = {
        maxFileBytes: input.maxFileBytes === null ? null : BigInt(input.maxFileBytes),
        maxWorkspaceBytes: input.maxWorkspaceBytes === null ? null : BigInt(input.maxWorkspaceBytes),
        attachmentsOn: input.attachmentsOn,
        intakeEmailAttachments: input.intakeEmailAttachments,
    };
    const refusal = limitsRefusal(fileCeilings(), next);
    if (refusal) throw badRequest(REFUSAL_MESSAGES[refusal], { reason: refusal });
    return runInTenantContext(ctx, async (db) => {
        await FileRepository.lockSettings(db, ctx);
        const before = await FileRepository.getSettings(db, ctx);
        const beforeVersion = before?.version ?? 0;
        if (expectedVersion !== undefined && expectedVersion !== beforeVersion) {
            throw new ConflictError('This changed since you read it.', { reason: 'VERSION_CONFLICT', current: toData(before) });
        }
        let after: FileSettingsRow;
        if (!before) {
            after = await FileRepository.createSettings(db, ctx, next);
        } else {
            const count = await FileRepository.updateSettingsVersioned(db, ctx, before.version, next);
            if (count !== 1) throw new ConflictError('This changed since you read it.', { reason: 'VERSION_CONFLICT', current: toData(before) });
            after = { ...next, version: before.version + 1 };
        }
        const beforePlain = plain(before ?? DEFAULTS);
        const afterPlain = plain(next);
        const changedFields = Object.keys(afterPlain).filter((k) => beforePlain[k] !== afterPlain[k]);
        await logEvent(db, ctx, {
            action: 'FILE_SETTINGS_CHANGED',
            entityType: 'TenantFileSettings',
            entityId: ctx.tenantId,
            details: 'File settings changed',
            detailsJson: { category: 'entity_lifecycle', entityName: 'TenantFileSettings', operation: before ? 'updated' : 'created', changedFields, before: beforePlain, after: afterPlain },
        });
        return toData(after);
    });
}

export async function getFileUsage(ctx: RequestContext): Promise<FileUsageData> {
    assertCanReadFileSettings(ctx);
    return runInTenantReadContext(ctx, async (db) => {
        const [usage, settings] = await Promise.all([FileRepository.getUsage(db, ctx), FileRepository.getSettings(db, ctx)]);
        const effective = effectiveLimits(fileCeilings(), settings);
        return {
            byteCount: Number(usage.byteCount),
            reservedByteCount: Number(usage.reservedByteCount),
            maxWorkspaceBytes: Number(effective.maxWorkspaceBytes),
            storageConfigured: configuredStorageName() !== null,
            scannerConfigured: Boolean(env.CLAMAV_HOST) || (env.NEXT_TEST_MODE === '1' && env.FILE_CHECK_FAKE_SCANNER === '1'),
        };
    });
}
