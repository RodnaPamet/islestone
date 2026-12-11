/**
 * Settings → Electrical design (sub-phase 4.6a; owner decision 411;
 * `docs/electrical.md`, "The setting"). The only module that writes
 * `TenantElectricalDesignSettings`.
 *
 *   - **Read** (`admin.view`): whether the setting is on, and its version.
 *   - **Change** (`admin.manage`): on or off; `If-Match` the version read
 *     (409 `VERSION_CONFLICT`; `0` while no row is saved); audited
 *     `ELECTRICAL_DESIGN_SETTINGS_CHANGED` with the value before and after.
 *     Nothing stored changes: on, "New canvas" offers the Electrical design
 *     kind and the "Solar single-line diagram" starter and an electrical
 *     design canvas offers its tools; off, neither, and every electrical
 *     design canvas still renders, and its store path still keeps its
 *     symbols (decision 411: the shapes are registered everywhere).
 *   - `electricalDesignOn`: the setting as the page reads and the create
 *     checks it, for any member who reads pages.
 *
 * Written fresh for Islestone.
 */
import { logEvent } from '../events/audit';
import { assertCanManageElectricalDesignSettings, assertCanReadElectricalDesignSettings } from '../policies/electrical.policies';
import { ElectricalDesignSettingsRepository, type ElectricalDesignSettingsRow } from '../repositories/ElectricalDesignSettingsRepository';
import type { RequestContext } from '../types';
import { runInTenantContext, runInTenantReadContext } from '@/lib/db-context';
import type { ElectricalDesignSettingsData } from '@/lib/electrical/types';
import { ConflictError } from '@/lib/errors/types';
import type { ElectricalDesignSettingsInput } from '@/lib/schemas/electrical';

function toData(row: ElectricalDesignSettingsRow | null): ElectricalDesignSettingsData {
    return { enabled: row?.enabled === true, version: row?.version ?? 0 };
}

export async function getElectricalDesignSettings(ctx: RequestContext): Promise<ElectricalDesignSettingsData> {
    assertCanReadElectricalDesignSettings(ctx);
    return toData(await runInTenantReadContext(ctx, (db) => ElectricalDesignSettingsRepository.get(db, ctx)));
}

/** Whether the workspace offers electrical design now (the page tree's "New canvas", a canvas's tools). */
export async function electricalDesignOn(ctx: RequestContext): Promise<boolean> {
    return runInTenantReadContext(ctx, (db) => ElectricalDesignSettingsRepository.enabled(db, ctx));
}

export async function setElectricalDesignSettings(
    ctx: RequestContext,
    input: ElectricalDesignSettingsInput,
    expectedVersion?: number,
): Promise<ElectricalDesignSettingsData> {
    assertCanManageElectricalDesignSettings(ctx);
    return runInTenantContext(ctx, async (db) => {
        await ElectricalDesignSettingsRepository.lock(db, ctx);
        const before = await ElectricalDesignSettingsRepository.get(db, ctx);
        const beforeVersion = before?.version ?? 0;
        if (expectedVersion !== undefined && expectedVersion !== beforeVersion) {
            throw new ConflictError('This changed since you read it.', { reason: 'VERSION_CONFLICT', current: toData(before) });
        }
        let after: ElectricalDesignSettingsRow;
        if (!before) {
            after = await ElectricalDesignSettingsRepository.create(db, ctx, input.enabled);
        } else {
            const count = await ElectricalDesignSettingsRepository.updateVersioned(db, ctx, before.version, input.enabled);
            if (count !== 1) throw new ConflictError('This changed since you read it.', { reason: 'VERSION_CONFLICT', current: toData(before) });
            after = { enabled: input.enabled, version: before.version + 1 };
        }
        const wasOn = before?.enabled === true;
        await logEvent(db, ctx, {
            action: 'ELECTRICAL_DESIGN_SETTINGS_CHANGED',
            entityType: 'TenantElectricalDesignSettings',
            entityId: ctx.tenantId,
            details: input.enabled ? 'Electrical design turned on' : 'Electrical design turned off',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'TenantElectricalDesignSettings',
                operation: before ? 'updated' : 'created',
                changedFields: wasOn !== input.enabled ? ['enabled'] : [],
                before: { enabled: wasOn },
                after: { enabled: input.enabled },
            },
        });
        return toData(after);
    });
}
