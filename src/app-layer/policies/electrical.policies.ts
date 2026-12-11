/**
 * Who reads and changes the "Electrical design" setting (sub-phase 4.6a;
 * owner decision 411: Settings, `admin.manage`). Read under `admin.view`
 * (Settings' own read, as Settings → Files'), changed under `admin.manage`.
 * Pages read `electricalDesignSettingsAffordances`, asked on the server; a
 * component never restates the rule.
 *
 * Whether a person may make an electrical design canvas is the page's create
 * key (`pages.create`) while the setting is on: the setting is the
 * workspace's, never a person's key.
 *
 * Written fresh for Islestone.
 */
import type { RequestContext } from '../types';
import { mayCreatePages, mayReadPages } from './page.policies';
import type { CanvasKindOffer } from '@/lib/electrical/types';
import { forbidden } from '@/lib/errors/types';

export type ElectricalSettingsViewer = Pick<RequestContext, 'permissions' | 'appPermissions'>;

export function mayReadElectricalDesignSettings(ctx: ElectricalSettingsViewer): boolean {
    return ctx.permissions.canAdmin && (!ctx.appPermissions || ctx.appPermissions.admin?.view === true);
}

export function mayManageElectricalDesignSettings(ctx: ElectricalSettingsViewer): boolean {
    return ctx.permissions.canAdmin && (!ctx.appPermissions || ctx.appPermissions.admin?.manage === true);
}

export function assertCanReadElectricalDesignSettings(ctx: ElectricalSettingsViewer): void {
    if (!mayReadElectricalDesignSettings(ctx)) throw forbidden('You do not have permission to read the electrical design setting.');
}

export function assertCanManageElectricalDesignSettings(ctx: ElectricalSettingsViewer): void {
    if (!mayManageElectricalDesignSettings(ctx)) throw forbidden('You do not have permission to change the electrical design setting.');
}

export interface ElectricalDesignSettingsAffordances {
    manage: boolean;
}

export function electricalDesignSettingsAffordances(ctx: ElectricalSettingsViewer): ElectricalDesignSettingsAffordances {
    return { manage: mayManageElectricalDesignSettings(ctx) };
}

/**
 * What "New canvas" offers in a page tree (decision 401): an electrical
 * design canvas and the "Solar single-line diagram" starter (decision 412)
 * while the workspace's setting is on, to a person who creates pages.
 */
export function canvasKindOffer(ctx: RequestContext, settingOn: boolean): CanvasKindOffer {
    return { electricalDesign: settingOn && mayCreatePages(ctx) };
}

/**
 * Whether an electrical design canvas shows its tool group and inspector
 * (decision 411): the setting on and the canvas of that kind. A reader sees
 * the inspector's values; editing them is the canvas's own edit, decided by
 * the collaboration server's connection (`pages.edit` on a writable tree).
 * Off, the canvas still renders and keeps its symbols.
 */
export function electricalCanvasTools(ctx: RequestContext, opts: { canvasKind: 'WHITEBOARD' | 'ELECTRICAL_DESIGN' | null; settingOn: boolean }): boolean {
    return opts.settingOn && opts.canvasKind === 'ELECTRICAL_DESIGN' && mayReadPages(ctx);
}

// ─── The equipment library (4.6b; decision 413) ───────────────────────────

/**
 * Who reads the equipment library: whoever reads pages (the inspector's
 * picker and "Update from library" are an electrical design canvas's tools,
 * and a canvas is a page); the Settings page reads it under the same key.
 * Datasheet values name a product, never a person or a client.
 */
export function mayReadEquipmentLibrary(ctx: ElectricalSettingsViewer): boolean {
    return mayReadPages(ctx);
}

/** Who changes it: as the Electrical design setting, `admin.manage` (decision 411: Settings, `admin.manage`). */
export function mayManageEquipmentLibrary(ctx: ElectricalSettingsViewer): boolean {
    return mayManageElectricalDesignSettings(ctx);
}

export function assertCanReadEquipmentLibrary(ctx: ElectricalSettingsViewer): void {
    if (!mayReadEquipmentLibrary(ctx)) throw forbidden('You do not have permission to read the equipment library.');
}

export function assertCanManageEquipmentLibrary(ctx: ElectricalSettingsViewer): void {
    if (!mayManageEquipmentLibrary(ctx)) throw forbidden('You do not have permission to change the equipment library.');
}

export interface EquipmentLibraryAffordances {
    manage: boolean;
}

export function equipmentLibraryAffordances(ctx: ElectricalSettingsViewer): EquipmentLibraryAffordances {
    return { manage: mayManageEquipmentLibrary(ctx) };
}
