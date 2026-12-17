/**
 * What every Settings page reads on the server (decision 55): the page's
 * own gate, `mayOpenSettings` (the sidebar gear's rule: `admin.view` on a
 * membership whose built-in role opens the admin console), asked through
 * `getTenantServerContext` (membership and the workspace MFA gate), and the
 * writes the page offers, `workConfigAffordances` (the predicates the work
 * configuration usecases assert), whether the notification settings are
 * the caller's to see (2.7c), and who manages recipient lists (2.7e).
 * Anybody the gate refuses gets a 404, as for a workspace they are not in.
 *
 * Written fresh for Islestone.
 */
import {
    electricalDesignSettingsAffordances,
    equipmentLibraryAffordances,
    type ElectricalDesignSettingsAffordances,
    type EquipmentLibraryAffordances,
} from '@/app-layer/policies/electrical.policies';
import { fileSettingsAffordances, type FileSettingsAffordances } from '@/app-layer/policies/file.policies';
import { mayImport } from '@/app-layer/policies/import.policies';
import { isImportOpen, isJiraImportOpen } from '@/lib/import/switch';
import { goalAffordances } from '@/app-layer/policies/goal.policies';
import { webhookAffordances } from '@/app-layer/policies/webhook.policies';
import { chatAffordances } from '@/app-layer/policies/chat.policies';
import { workloadAffordances } from '@/app-layer/policies/workload.policies';
import type { WebhookAffordances } from '@/lib/webhooks/types';
import type { ChatAffordances } from '@/lib/chat/types';
import type { WorkloadAffordances } from '@/lib/workload/types';
import type { GoalAffordances } from '@/lib/goals/types';
import { notFound } from 'next/navigation';

import { mayManageCalendarSync } from '@/app-layer/policies/calendar-sync.policies';
import { mayManageNotificationSettings } from '@/app-layer/policies/notification-settings.policies';
import { isCalendarSyncOpen } from '@/lib/calendar-sync/switch';
import { recipientListAffordances } from '@/app-layer/policies/recipient-list.policies';
import { templateAffordances } from '@/app-layer/policies/template.policies';
import { mayManageRates } from '@/app-layer/policies/time.policies';
import { workConfigAffordances } from '@/app-layer/policies/work-config.policies';
import { mayOpenSettings } from '@/components/layout/nav-config';
import { getSessionOrThrow } from '@/lib/auth/session';
import { isAppError } from '@/lib/errors/types';
import { getTenantServerContext } from '@/lib/server/tenant-context.server';
import type { RecipientListAffordances } from '@/lib/recipient-lists/types';
import type { TemplateAffordances, WorkConfigAffordances } from '@/lib/work-items/types';

export async function settingsPageAccess(
    tenantSlug: string,
): Promise<{
    affordances: WorkConfigAffordances;
    templates: TemplateAffordances;
    manageNotificationSettings: boolean;
    recipientLists: RecipientListAffordances;
    goals: GoalAffordances;
    calendarSync: { manage: boolean; open: boolean };
    workload: WorkloadAffordances;
    /** Rates and a project's billable default (3.4d, `time.rates`, decision 274). */
    manageRates: boolean;
    /** Settings → Files' limits and switch (4.4a, `admin.manage`, decision 453). */
    files: FileSettingsAffordances;
    /** Settings → Electrical design's switch (4.6a, `admin.manage`, decision 411). */
    electricalDesign: ElectricalDesignSettingsAffordances;
    /** Settings → Equipment library's writes (4.6b, `admin.manage`, decision 413). */
    electricalEquipment: EquipmentLibraryAffordances;
    /** Settings → Webhooks (5.2c, `integrations.manage`; every write a signed-in person's). */
    webhooks: WebhookAffordances;
    /** Settings → Import (5.5a): whether imports are open here, whether the caller may run one (`admin.manage`, a person), and whether Jira's own switch opens Jira imports (5.5b). */
    imports: { open: boolean; start: boolean; jira: boolean };
    /** Settings → Chat (5.4a, `integrations.manage`; connect and disconnect a signed-in person's). */
    chat: ChatAffordances;
}> {
    const session = await getSessionOrThrow();
    let ctx;
    try {
        ctx = await getTenantServerContext({
            tenantSlug,
            userId: session.userId,
            session: {
                membershipTenantIds: session.membershipTenantIds,
                mfaPendingTenantIds: session.mfaPendingTenantIds,
            },
        });
    } catch (err) {
        if (isAppError(err) && (err.status === 404 || err.status === 403)) notFound();
        throw err;
    }
    if (!mayOpenSettings(ctx.appPermissions, ctx.membershipRole)) notFound();
    return {
        affordances: workConfigAffordances(ctx),
        templates: templateAffordances(ctx),
        // Settings → Notifications (2.7c): the 1.6 API's own gate.
        manageNotificationSettings: mayManageNotificationSettings(ctx),
        // Settings → Recipient lists (2.7e): the usecases' own predicates.
        recipientLists: recipientListAffordances(ctx),
        // A project's initiative (3.2a): the usecases' own predicates.
        goals: goalAffordances(ctx),
        // Settings → Calendar sync (3.3b): the routes' key and the operator's switch.
        calendarSync: { manage: mayManageCalendarSync(ctx), open: isCalendarSyncOpen() },
        // Settings → Workload (3.5a): the usecases' own predicates.
        workload: workloadAffordances(ctx),
        // Settings → Time tracking's rates and a project's (3.4d): the usecases' own predicate.
        manageRates: mayManageRates(ctx),
        // Settings → Files (4.4a): the usecase's own predicate.
        files: fileSettingsAffordances(ctx),
        // Settings → Electrical design (4.6a): the usecase's own predicate.
        electricalDesign: electricalDesignSettingsAffordances(ctx),
        // Settings → Equipment library (4.6b): the usecase's own predicate.
        electricalEquipment: equipmentLibraryAffordances(ctx),
        // Settings → Webhooks (5.2c): the usecases' own predicates.
        webhooks: webhookAffordances(ctx),
        // Settings → Import (5.5a): the operator's switch and the usecases' own predicate.
        imports: { open: isImportOpen(), start: mayImport(ctx), jira: isJiraImportOpen() },
        // Settings → Chat (5.4a): the usecases' own predicates.
        chat: chatAffordances(ctx),
    };
}
