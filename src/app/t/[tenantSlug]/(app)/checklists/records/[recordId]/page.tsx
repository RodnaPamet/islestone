import { ChecklistRecordView } from '@/components/checklists/record/ChecklistRecordView';
import { WorkConfigProvider } from '@/components/work-items/data/use-work-config';
import { recordPageContext } from '@/lib/server/checklist-pages.server';

/**
 * One record (sub-phase 4.5b; decisions 469 to 478), built for a phone
 * first: its checks by section, each result saved as it is given, evidence,
 * sign-offs and completion. Every button follows the read's `viewer`, decided
 * on the server. An unknown or invisible record is a 404.
 */
export default async function ChecklistRecordPage({ params }: { params: Promise<{ tenantSlug: string; recordId: string }> }) {
    const { tenantSlug, recordId } = await params;
    const { record, config } = await recordPageContext(tenantSlug, recordId);
    const view = <ChecklistRecordView initial={record} hasWorkConfig={config !== null} />;
    return config ? <WorkConfigProvider config={config}>{view}</WorkConfigProvider> : view;
}
