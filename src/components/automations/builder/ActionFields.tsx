'use client';

/**
 * The builder's "Then" (sub-phase 5.1b; the map's "Actions"): one of the
 * actions and its form; since 5.1d "Add review step" (decision 627: a step's
 * name, reviewers, all or any, due days) and "Call webhook" (decision 659: a
 * webhook configured in Settings → Webhooks, listed for a viewer who holds
 * `integrations.manage`); since 5.4b Notify's "Channels" (C13: the chat
 * channels it is also posted to, listed for the same viewer). An action that needs a key the saver lacks is still shown
 * (the person sees what it would need) but the save names the missing key
 * (decision 617); the server refuses it again.
 *
 * Written fresh for Islestone; the source's action forms are its pattern
 * (PROVENANCE.md).
 */
import { useTranslations } from 'next-intl';
import { useMemo } from 'react';

import { Checkbox } from '@/components/ui/checkbox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import { useAllUsableRecipientLists } from '@/components/recipient-lists/use-recipient-lists';
import { useProjectCustomFields } from '@/components/work-items/data/use-custom-fields';
import { useItemTemplates } from '@/components/work-items/data/use-item-templates';
import {
    AUTOMATION_ACTION_TYPES,
    COMMENT_BODY_MAX,
    CREATED_TITLE_MAX,
    NOTICE_WORDS_MAX,
    NOTIFY_CHAT_CHANNELS_MAX,
    NOTIFY_ROLES,
    REVIEW_STEP_MODES,
    type AutomationActionTypeName,
} from '@/lib/automation/action-config';
import { useChatChannels } from '@/components/chat/data/use-chat';
import { REVIEW_LIMITS } from '@/app-layer/domain/review-limits';

import { useWebhookChoices } from '../data/use-automations';
import type { DateDraft, NotifyRole, Priority, RuleDraft, SetFieldName } from '@/lib/automation/rule-draft';

import { Choose, ChooseMany, type BuilderOptions, type Option } from './pickers';

const SET_FIELDS: readonly SetFieldName[] = ['state', 'priority', 'startDate', 'dueDate', 'labels', 'cycle', 'milestone', 'goal', 'waitingOn', 'customField'];

type Props = { draft: RuleDraft; setDraft: (next: RuleDraft) => void; opts: BuilderOptions };

export function ActionFields({ draft, setDraft, opts, itemTrigger, webhooks }: Props & { itemTrigger: boolean; webhooks: boolean }) {
    // `webhooks` is the viewer's `integrations.manage` (the page's held keys): it also reads the chat channels (5.4b).
    const tAction = useTranslations('automations');
    const actions = useMemo<Option[]>(() => AUTOMATION_ACTION_TYPES.map((a) => ({ value: a, label: tAction(`actions.${a}`) })), [tAction]);
    return (
        <section aria-labelledby="builder-then" className="space-y-default">
            <h2 id="builder-then" className="text-base font-semibold text-content-emphasis">
                {tAction('builder.then')}
            </h2>
            <FormField label={tAction('builder.action')} required description={itemTrigger ? undefined : tAction('builder.actionNoItemHint')}>
                <Choose id="builder-action" value={draft.actionType} options={actions} placeholder={tAction('builder.pickAction')} onChange={(v) => v && setDraft({ ...draft, actionType: v as AutomationActionTypeName })} />
            </FormField>
            {draft.actionType === 'NOTIFY' && <NotifyForm draft={draft} setDraft={setDraft} opts={opts} chatChannels={webhooks} />}
            {draft.actionType === 'CREATE_WORK_ITEM' && <CreateItemForm draft={draft} setDraft={setDraft} opts={opts} />}
            {draft.actionType === 'SET_FIELD' && <SetFieldForm draft={draft} setDraft={setDraft} opts={opts} />}
            {draft.actionType === 'ASSIGN' && <AssignForm draft={draft} setDraft={setDraft} opts={opts} />}
            {draft.actionType === 'ADD_COMMENT' && <CommentForm draft={draft} setDraft={setDraft} />}
            {draft.actionType === 'ADD_REVIEW_STEP' && <ReviewStepForm draft={draft} setDraft={setDraft} opts={opts} />}
            {draft.actionType === 'WEBHOOK' && <WebhookForm draft={draft} setDraft={setDraft} webhooks={webhooks} />}
        </section>
    );
}

function NotifyForm({ draft, setDraft, opts, chatChannels }: Props & { chatChannels: boolean }) {
    const tNotify = useTranslations('automations');
    const { data: lists } = useAllUsableRecipientLists();
    const listOptions = useMemo<Option[]>(() => (lists ?? []).map((l) => ({ value: l.id, label: l.name })), [lists]);
    const roleOptions = useMemo<Option[]>(() => NOTIFY_ROLES.map((r) => ({ value: r, label: tNotify(`roles.${r}`) })), [tNotify]);
    const n = draft.notify;
    const set = (next: Partial<RuleDraft['notify']>) => setDraft({ ...draft, notify: { ...n, ...next } });
    return (
        <div className="space-y-default">
            <FormField label={tNotify('builder.words')} required description={tNotify('builder.placeholdersHint')}>
                <Textarea id="builder-notify-words" value={n.words} maxLength={NOTICE_WORDS_MAX} rows={3} onChange={(e) => set({ words: e.target.value })} />
            </FormField>
            <FormField label={tNotify('builder.roles')}>
                <ChooseMany id="builder-notify-roles" values={n.roles} options={roleOptions} placeholder={tNotify('builder.pickRoles')} onChange={(v) => set({ roles: v as NotifyRole[] })} />
            </FormField>
            <FormField label={tNotify('builder.people')}>
                <ChooseMany id="builder-notify-people" values={n.userIds} options={opts.members} placeholder={tNotify('builder.pickPeople')} onChange={(v) => set({ userIds: v })} />
            </FormField>
            <FormField label={tNotify('builder.lists')}>
                <ChooseMany id="builder-notify-lists" values={n.recipientListIds} options={listOptions} placeholder={tNotify('builder.pickLists')} onChange={(v) => set({ recipientListIds: v })} />
            </FormField>
            <ChannelsField chatChannelIds={n.chatChannelIds} enabled={chatChannels} onChange={(v) => set({ chatChannelIds: v })} />
        </div>
    );
}

/**
 * 5.4b (C13): "Channels", the chat channels the notice is also posted to, at
 * most five. Offered to a viewer who manages integrations (the save asks it);
 * a channel that no longer takes posts stays listed while the rule names it,
 * marked, so it can be taken off.
 */
function ChannelsField({ chatChannelIds, enabled, onChange }: { chatChannelIds: string[]; enabled: boolean; onChange: (v: string[]) => void }) {
    const tChannels = useTranslations('automations.notify');
    const { data } = useChatChannels(enabled);
    const options = useMemo<Option[]>(
        () =>
            (data?.channels ?? [])
                .filter((c) => c.postable || chatChannelIds.includes(c.id))
                .map((c) => ({ value: c.id, label: c.postable ? tChannels('channelOption', { name: c.name }) : tChannels('channelOptionStopped', { name: c.name }) })),
        [data, chatChannelIds, tChannels],
    );
    if (!enabled) return chatChannelIds.length > 0 ? <p className="text-sm text-content-muted">{tChannels('channelsNeedKey')}</p> : null;
    if (!data?.slackAvailable && chatChannelIds.length === 0) return null;
    return (
        <FormField label={tChannels('channels')} description={tChannels('channelsHint', { max: NOTIFY_CHAT_CHANNELS_MAX })}>
            <ChooseMany
                id="builder-notify-channels"
                values={chatChannelIds}
                options={options}
                placeholder={options.length === 0 ? tChannels('channelsNone') : tChannels('pickChannels')}
                onChange={(v) => onChange(v.slice(0, NOTIFY_CHAT_CHANNELS_MAX))}
            />
        </FormField>
    );
}

function CreateItemForm({ draft, setDraft, opts }: Props) {
    const tCreate = useTranslations('automations');
    const c = draft.createItem;
    const set = (next: Partial<RuleDraft['createItem']>) => setDraft({ ...draft, createItem: { ...c, ...next } });
    const { data: templates } = useItemTemplates(c.projectId || null);
    const templateOptions = useMemo<Option[]>(() => (templates ?? []).filter((t) => !t.archived).map((t) => ({ value: t.id, label: t.name })), [templates]);
    return (
        <div className="space-y-default">
            <FormField label={tCreate('builder.createProject')} required>
                <Choose id="builder-create-project" value={c.projectId} options={opts.projects} placeholder={tCreate('builder.pickProject')} onChange={(v) => set({ projectId: v, templateId: '', stateId: '' })} />
            </FormField>
            {c.projectId && (
                <FormField label={tCreate('builder.template')} description={tCreate('builder.templateHint')}>
                    <Choose id="builder-create-template" value={c.templateId} options={templateOptions} placeholder={tCreate('builder.noTemplate')} onChange={(v) => set({ templateId: v })} />
                </FormField>
            )}
            <FormField label={tCreate('builder.type')} required={!c.templateId}>
                <Choose id="builder-create-type" value={c.typeId} options={opts.types} placeholder={tCreate('builder.pickType')} onChange={(v) => set({ typeId: v })} />
            </FormField>
            <FormField label={tCreate('builder.title')} required={!c.templateId} description={tCreate('builder.placeholdersHint')}>
                <Input id="builder-create-title" value={c.title} maxLength={CREATED_TITLE_MAX} onChange={(e) => set({ title: e.target.value })} />
            </FormField>
            {c.projectId && (
                <FormField label={tCreate('builder.state')}>
                    <Choose id="builder-create-state" value={c.stateId} options={opts.statesOfProject(c.projectId)} placeholder={tCreate('builder.defaultState')} onChange={(v) => set({ stateId: v })} />
                </FormField>
            )}
            <FormField label={tCreate('builder.priority')}>
                <Choose id="builder-create-priority" value={c.priority} options={opts.priorities} placeholder={tCreate('builder.defaultPriority')} onChange={(v) => set({ priority: v as Priority | '' })} />
            </FormField>
            <FormField label={tCreate('builder.assignee')}>
                <Choose id="builder-create-assignee" value={c.assigneeId} options={opts.members} placeholder={tCreate('builder.nobody')} onChange={(v) => set({ assigneeId: v })} />
            </FormField>
            <FormField label={tCreate('builder.labels')}>
                <ChooseMany id="builder-create-labels" values={c.labelIds} options={opts.labels} placeholder={tCreate('builder.pickLabels')} onChange={(v) => set({ labelIds: v })} />
            </FormField>
            <FormField label={tCreate('builder.dueInDays')} description={tCreate('builder.dueInDaysHint')}>
                <Input id="builder-create-due" type="number" min={0} max={3650} value={c.dueInDays} onChange={(e) => set({ dueInDays: e.target.value })} />
            </FormField>
            <label className="flex items-center gap-tight text-sm" htmlFor="builder-create-subitem">
                <Checkbox id="builder-create-subitem" checked={c.asSubItem} onCheckedChange={(v) => set({ asSubItem: v === true })} />
                {tCreate('builder.asSubItem')}
            </label>
        </div>
    );
}

function DateFields({ idPrefix, value, onChange }: { idPrefix: string; value: DateDraft; onChange: (d: DateDraft) => void }) {
    const tDate = useTranslations('automations.builder');
    return (
        <div className="space-y-tight">
            <RadioGroup value={value.mode} onValueChange={(v) => onChange({ ...value, mode: v as DateDraft['mode'] })} aria-label={tDate('dateHow')}>
                {(['offset', 'date', 'clear'] as const).map((mode) => (
                    <label key={mode} className="flex items-center gap-tight text-sm" htmlFor={`${idPrefix}-${mode}`}>
                        <RadioGroupItem id={`${idPrefix}-${mode}`} value={mode} />
                        {tDate(`dateMode.${mode}`)}
                    </label>
                ))}
            </RadioGroup>
            {value.mode === 'offset' && (
                <FormField label={tDate('offsetDays')} description={tDate('offsetDaysHint')}>
                    <Input id={`${idPrefix}-days`} type="number" min={-3650} max={3650} value={value.offsetDays} onChange={(e) => onChange({ ...value, offsetDays: e.target.value })} />
                </FormField>
            )}
            {value.mode === 'date' && (
                <FormField label={tDate('date')}>
                    <Input id={`${idPrefix}-date`} type="date" value={value.date} onChange={(e) => onChange({ ...value, date: e.target.value })} />
                </FormField>
            )}
        </div>
    );
}

function SetFieldForm({ draft, setDraft, opts }: Props) {
    const tSet = useTranslations('automations');
    const s = draft.setField;
    const set = (next: Partial<RuleDraft['setField']>) => setDraft({ ...draft, setField: { ...s, ...next } });
    const offered = SET_FIELDS.filter((f) => f !== 'customField' || draft.projectId !== null || s.field === 'customField');
    const fieldOptions = useMemo<Option[]>(() => offered.map((f) => ({ value: f, label: tSet(`setFields.${f}`) })), [offered, tSet]);
    return (
        <div className="space-y-default">
            <FormField label={tSet('builder.setWhich')} required>
                <Choose id="builder-set-field" value={s.field} options={fieldOptions} placeholder={tSet('builder.pickField')} onChange={(v) => v && set({ field: v as SetFieldName, targetId: '', fieldId: '', fieldValue: null })} />
            </FormField>
            {s.field === 'state' && (
                <FormField label={tSet('setFields.state')} required>
                    <Choose id="builder-set-state" value={s.stateId} options={opts.states} placeholder={tSet('builder.pickState')} onChange={(v) => set({ stateId: v })} />
                </FormField>
            )}
            {s.field === 'priority' && (
                <FormField label={tSet('setFields.priority')} required>
                    <Choose id="builder-set-priority" value={s.priority} options={opts.priorities} placeholder={tSet('builder.defaultPriority')} onChange={(v) => v && set({ priority: v as Priority })} />
                </FormField>
            )}
            {(s.field === 'startDate' || s.field === 'dueDate') && <DateFields idPrefix="builder-set-date" value={s.date} onChange={(date) => set({ date })} />}
            {s.field === 'labels' && (
                <>
                    <FormField label={tSet('builder.addLabels')}>
                        <ChooseMany id="builder-set-add" values={s.add} options={opts.labels} placeholder={tSet('builder.pickLabels')} onChange={(v) => set({ add: v })} />
                    </FormField>
                    <FormField label={tSet('builder.removeLabels')}>
                        <ChooseMany id="builder-set-remove" values={s.remove} options={opts.labels} placeholder={tSet('builder.pickLabels')} onChange={(v) => set({ remove: v })} />
                    </FormField>
                </>
            )}
            {s.field === 'cycle' && (
                <FormField label={tSet('setFields.cycle')} description={tSet('builder.emptyClears')}>
                    <Choose id="builder-set-cycle" value={s.targetId} options={opts.cycles} placeholder={tSet('builder.none')} onChange={(v) => set({ targetId: v })} />
                </FormField>
            )}
            {s.field === 'milestone' && (
                <FormField label={tSet('setFields.milestone')} description={tSet('builder.emptyClears')}>
                    <Choose id="builder-set-milestone" value={s.targetId} options={opts.milestones(draft.projectId)} placeholder={tSet('builder.none')} onChange={(v) => set({ targetId: v })} />
                </FormField>
            )}
            {s.field === 'goal' && (
                <FormField label={tSet('setFields.goal')} description={tSet('builder.emptyClears')}>
                    <Choose id="builder-set-goal" value={s.targetId} options={opts.goals} placeholder={tSet('builder.none')} onChange={(v) => set({ targetId: v })} />
                </FormField>
            )}
            {s.field === 'waitingOn' && (
                <FormField label={tSet('setFields.waitingOn')} description={tSet('builder.emptyClears')}>
                    <Choose id="builder-set-waiting" value={s.targetId} options={opts.members} placeholder={tSet('builder.nobody')} onChange={(v) => set({ targetId: v })} />
                </FormField>
            )}
            {s.field === 'customField' && <CustomFieldValue projectId={draft.projectId} draft={draft} setDraft={setDraft} opts={opts} />}
        </div>
    );
}

/** A project rule's custom field and the value it sets, in the field's own control. */
function CustomFieldValue({ projectId, draft, setDraft, opts }: Props & { projectId: string | null }) {
    const tField = useTranslations('automations.builder');
    const fields = useProjectCustomFields(projectId ?? undefined).filter((f) => !f.archived);
    const s = draft.setField;
    const set = (next: Partial<RuleDraft['setField']>) => setDraft({ ...draft, setField: { ...s, ...next } });
    const field = fields.find((f) => f.id === s.fieldId);
    if (!projectId) return <p className="text-sm text-content-muted">{tField('customFieldNeedsProject')}</p>;
    const options = (field?.options ?? []).filter((o) => !o.archived).map((o) => ({ value: o.id, label: o.name }));
    return (
        <>
            <FormField label={tField('customField')} required>
                <Choose id="builder-set-cf" value={s.fieldId} options={fields.map((f) => ({ value: f.id, label: f.name }))} placeholder={tField('pickField')} onChange={(v) => set({ fieldId: v, fieldValue: null })} />
            </FormField>
            {field && (
                <FormField label={tField('customFieldValue')} description={tField('emptyClears')}>
                    {field.type === 'CHECKBOX' ? (
                        <Checkbox id="builder-set-cf-value" checked={s.fieldValue === true} onCheckedChange={(v) => set({ fieldValue: v === true ? true : null })} />
                    ) : field.type === 'SELECT' ? (
                        <Choose id="builder-set-cf-value" value={typeof s.fieldValue === 'string' ? s.fieldValue : ''} options={options} placeholder={tField('none')} onChange={(v) => set({ fieldValue: v || null })} />
                    ) : field.type === 'MULTI_SELECT' ? (
                        <ChooseMany id="builder-set-cf-value" values={Array.isArray(s.fieldValue) ? (s.fieldValue as string[]) : []} options={options} placeholder={tField('none')} onChange={(v) => set({ fieldValue: v.length > 0 ? v : null })} />
                    ) : field.type === 'PERSON' ? (
                        <Choose id="builder-set-cf-value" value={typeof s.fieldValue === 'string' ? s.fieldValue : ''} options={opts.members} placeholder={tField('nobody')} onChange={(v) => set({ fieldValue: v || null })} />
                    ) : (
                        <Input
                            id="builder-set-cf-value"
                            type={field.type === 'NUMBER' ? 'number' : field.type === 'DATE' ? 'date' : 'text'}
                            value={s.fieldValue === null || s.fieldValue === undefined ? '' : String(s.fieldValue)}
                            onChange={(e) => {
                                const raw = e.target.value;
                                set({ fieldValue: raw === '' ? null : field.type === 'NUMBER' ? Number(raw) : raw });
                            }}
                        />
                    )}
                </FormField>
            )}
        </>
    );
}

function AssignForm({ draft, setDraft, opts }: Props) {
    const tAssign = useTranslations('automations.builder');
    const a = draft.assign;
    return (
        <div className="space-y-default">
            <RadioGroup value={a.kind} onValueChange={(v) => setDraft({ ...draft, assign: { ...a, kind: v as RuleDraft['assign']['kind'] } })} aria-label={tAssign('assignHow')}>
                {(['member', 'creator', 'nobody'] as const).map((kind) => (
                    <label key={kind} className="flex items-center gap-tight text-sm" htmlFor={`builder-assign-${kind}`}>
                        <RadioGroupItem id={`builder-assign-${kind}`} value={kind} />
                        {tAssign(`assignKind.${kind}`)}
                    </label>
                ))}
            </RadioGroup>
            {a.kind === 'member' && (
                <FormField label={tAssign('assignee')} required>
                    <Choose id="builder-assign-member" value={a.userId} options={opts.members} placeholder={tAssign('pickPerson')} onChange={(v) => setDraft({ ...draft, assign: { ...a, userId: v } })} />
                </FormField>
            )}
        </div>
    );
}

function CommentForm({ draft, setDraft }: Omit<Props, 'opts'>) {
    const tComment = useTranslations('automations.builder');
    return (
        <FormField label={tComment('commentBody')} required description={tComment('commentHint')}>
            <Textarea id="builder-comment-body" value={draft.comment.body} maxLength={COMMENT_BODY_MAX} rows={4} onChange={(e) => setDraft({ ...draft, comment: { body: e.target.value } })} />
        </FormField>
    );
}

/** Decision 627: one step appended to the item's steps not yet opened; nobody responds for the automation. */
function ReviewStepForm({ draft, setDraft, opts }: Props) {
    const tStep = useTranslations('automations.builder');
    const { data: lists } = useAllUsableRecipientLists();
    const listOptions = useMemo<Option[]>(() => (lists ?? []).map((l) => ({ value: l.id, label: l.name })), [lists]);
    const r = draft.reviewStep;
    const set = (next: Partial<RuleDraft['reviewStep']>) => setDraft({ ...draft, reviewStep: { ...r, ...next } });
    return (
        <div className="space-y-default">
            <p className="text-xs text-content-muted">{tStep('reviewStepHint')}</p>
            <FormField label={tStep('reviewStepName')} required>
                <Input id="builder-review-name" value={r.name} maxLength={REVIEW_LIMITS.stepNameMax} onChange={(e) => set({ name: e.target.value })} />
            </FormField>
            <RadioGroup value={r.mode} onValueChange={(v) => set({ mode: v as RuleDraft['reviewStep']['mode'] })} aria-label={tStep('reviewStepMode')}>
                {REVIEW_STEP_MODES.map((mode) => (
                    <label key={mode} className="flex items-center gap-tight text-sm" htmlFor={`builder-review-mode-${mode}`}>
                        <RadioGroupItem id={`builder-review-mode-${mode}`} value={mode} />
                        {tStep(`reviewStepModes.${mode}`)}
                    </label>
                ))}
            </RadioGroup>
            <FormField label={tStep('reviewStepDue')} description={tStep('reviewStepDueHint', { min: REVIEW_LIMITS.minDueInWorkingDays, max: REVIEW_LIMITS.maxDueInWorkingDays })}>
                <Input id="builder-review-due" inputMode="numeric" value={r.dueInWorkingDays} maxLength={2} onChange={(e) => set({ dueInWorkingDays: e.target.value.replace(/\D/g, '') })} />
            </FormField>
            <FormField label={tStep('reviewStepPeople')}>
                <ChooseMany id="builder-review-people" values={r.memberIds} options={opts.members} placeholder={tStep('pickPeople')} onChange={(v) => set({ memberIds: v })} />
            </FormField>
            <FormField label={tStep('reviewStepLists')}>
                <ChooseMany id="builder-review-lists" values={r.recipientListIds} options={listOptions} placeholder={tStep('pickLists')} onChange={(v) => set({ recipientListIds: v })} />
            </FormField>
        </div>
    );
}

/** Decision 659: a webhook configured in Settings → Webhooks; its retries, log and signing are the webhook's. */
function WebhookForm({ draft, setDraft, webhooks }: Omit<Props, 'opts'> & { webhooks: boolean }) {
    const tHook = useTranslations('automations.builder');
    const { data } = useWebhookChoices(webhooks);
    const options = useMemo<Option[]>(
        () => (data?.webhooks ?? []).filter((w) => !draft.projectId ? w.project === null : w.project === null || w.project.id === draft.projectId).map((w) => ({ value: w.id, label: w.project ? `${w.name} (${w.project.name})` : w.name })),
        [data, draft.projectId],
    );
    if (!webhooks) return <p className="text-sm text-content-muted">{tHook('webhookNeedsKey')}</p>;
    return (
        <FormField label={tHook('webhook')} required description={tHook('webhookHint')}>
            <Choose id="builder-webhook" value={draft.webhook.webhookId} options={options} placeholder={tHook('pickWebhook')} onChange={(v) => setDraft({ ...draft, webhook: { webhookId: v } })} />
        </FormField>
    );
}
