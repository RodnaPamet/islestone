/**
 * Gates for the workspace's file settings (sub-phase 4.4a; docs/porting/maps/4.4.md,
 * "Keys and who sees what"; owner decisions 453 and 456).
 *
 *   - Settings → Files' limits and switch are changed under `admin.manage`;
 *   - the usage and the settings are read under `admin.view`.
 *
 * The coarse tier always applies, and a present granular layer must also
 * grant the key (the semantics of `work-config.policies.ts`). Pages offer
 * `fileSettingsAffordances`, asked on the server; a component never restates
 * the rule. Attachments' keys (decision 456) are 4.4b's.
 *
 * Written fresh for Islestone.
 */
import type { RequestContext } from '../types';
import { forbidden } from '@/lib/errors/types';

export type FileSettingsViewer = Pick<RequestContext, 'permissions' | 'appPermissions'>;

export function mayReadFileSettings(ctx: FileSettingsViewer): boolean {
    return ctx.permissions.canAdmin && (!ctx.appPermissions || ctx.appPermissions.admin?.view === true);
}

export function mayManageFileSettings(ctx: FileSettingsViewer): boolean {
    return ctx.permissions.canAdmin && (!ctx.appPermissions || ctx.appPermissions.admin?.manage === true);
}

export function assertCanReadFileSettings(ctx: FileSettingsViewer): void {
    if (!mayReadFileSettings(ctx)) throw forbidden('You do not have permission to read file settings.');
}

export function assertCanManageFileSettings(ctx: FileSettingsViewer): void {
    if (!mayManageFileSettings(ctx)) throw forbidden('You do not have permission to change file settings.');
}

export interface FileSettingsAffordances {
    manage: boolean;
}

export function fileSettingsAffordances(ctx: FileSettingsViewer): FileSettingsAffordances {
    return { manage: mayManageFileSettings(ctx) };
}
