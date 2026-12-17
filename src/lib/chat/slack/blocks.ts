/**
 * The Block Kit Islestone sends to Slack (sub-phase 5.4a; decisions 706,
 * 707 and 709; the map's rules 17 and 24), built by pure functions.
 *
 * Every value from Islestone or from a person (a title, a project's name, a
 * person's name, a status) goes into a `plain_text` object, which Slack
 * renders literally, after `plainValue` drops control characters and cuts it
 * to Slack's limit; a value never reaches `mrkdwn`. The few `mrkdwn` strings
 * (an ephemeral answer with a link) escape `&`, `<` and `>` (`escapeMrkdwn`)
 * and build their one link from an Islestone URL. A preview carries C12's
 * fields and nothing else: the key, the title, the status's name, the
 * assignee's name, the due date and the project's key, and a link; never a
 * description, a comment, a field value or a label.
 *
 * The words come from `chat.*` (`chatWords`). Pure but for the words.
 * Written fresh for Islestone.
 */
import type { CatalogueTranslator } from '@/lib/i18n/catalogue-format';

/** The modal's callback id (`view_submission` names it back). */
export const CREATE_MODAL_CALLBACK_ID = 'islestone_create_work_item';
/** The message shortcut's callback id (deploy/slack/app-manifest.yml). */
export const CREATE_SHORTCUT_CALLBACK_ID = 'create_work_item';
export const BLOCK = { project: 'project', type: 'type', title: 'title', description: 'description' } as const;
export const ACTION = { project: 'project_value', type: 'type_value', title: 'title_value', description: 'description_value' } as const;

/** Slack's limits on the objects used here. */
export const SLACK_LIMITS = { optionText: 75, optionValue: 150, staticOptions: 100, plainInput: 3000, sectionText: 3000, modalTitle: 24, header: 150, contextText: 2000 } as const;

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** A value as `plain_text`'s text: no control characters, at most `max` characters, never empty. */
export function plainValue(value: string, max: number): string {
    const chars = Array.from(value.replace(CONTROL, '').trim());
    const cut = chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
    return cut || '—';
}

/** Slack's three escapes, for the few `mrkdwn` strings. */
export function escapeMrkdwn(value: string): string {
    return value.replace(CONTROL, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A link in `mrkdwn`: an https Islestone URL and an escaped label (a `|` in the label would end it). */
export function mrkdwnLink(url: string, label: string): string {
    const safeUrl = /^https?:\/\/[^\s<>|]+$/.test(url) ? url : '';
    const text = escapeMrkdwn(label).replace(/\|/g, '¦');
    return safeUrl ? `<${safeUrl}|${text}>` : text;
}

const plain = (text: string, max: number) => ({ type: 'plain_text' as const, text: plainValue(text, max), emoji: false });

export interface ModalChoice {
    id: string;
    label: string;
}

export interface CreateModalInput {
    projects: ModalChoice[];
    /** More projects than a static select holds: the select loads them from `/api/chat/slack/options`. */
    projectsBeyondStatic: boolean;
    types: ModalChoice[];
    title: string;
    description: string;
    /** Whether the item will link back to a message (a shortcut) or not (`/islestone new`). */
    linksBack: boolean;
    /** Carried back unchanged by Slack in the submission (at most 3,000 characters). */
    privateMetadata: string;
}

function option(choice: ModalChoice) {
    return { text: plain(choice.label, SLACK_LIMITS.optionText), value: choice.id.slice(0, SLACK_LIMITS.optionValue) };
}

/** "Create work item": project, type, title and description (decisions 706 and 707). */
export function createWorkItemModal(t: CatalogueTranslator, input: CreateModalInput) {
    const projectSelect = input.projectsBeyondStatic
        ? { type: 'external_select', action_id: ACTION.project, placeholder: plain(t('modal.projectPlaceholder'), 150), min_query_length: 0 }
        : {
              type: 'static_select',
              action_id: ACTION.project,
              placeholder: plain(t('modal.projectPlaceholder'), 150),
              options: input.projects.slice(0, SLACK_LIMITS.staticOptions).map(option),
              ...(input.projects.length === 1 ? { initial_option: option(input.projects[0]!) } : {}),
          };
    return {
        type: 'modal',
        callback_id: CREATE_MODAL_CALLBACK_ID,
        private_metadata: input.privateMetadata.slice(0, 3000),
        title: plain(t('modal.title'), SLACK_LIMITS.modalTitle),
        submit: plain(t('modal.submit'), SLACK_LIMITS.modalTitle),
        close: plain(t('modal.close'), SLACK_LIMITS.modalTitle),
        blocks: [
            { type: 'input', block_id: BLOCK.project, label: plain(t('modal.project'), 2000), element: projectSelect },
            {
                type: 'input',
                block_id: BLOCK.type,
                label: plain(t('modal.type'), 2000),
                element: {
                    type: 'static_select',
                    action_id: ACTION.type,
                    placeholder: plain(t('modal.typePlaceholder'), 150),
                    options: input.types.slice(0, SLACK_LIMITS.staticOptions).map(option),
                    ...(input.types.length > 0 ? { initial_option: option(input.types[0]!) } : {}),
                },
            },
            {
                type: 'input',
                block_id: BLOCK.title,
                label: plain(t('modal.titleField'), 2000),
                element: {
                    type: 'plain_text_input',
                    action_id: ACTION.title,
                    max_length: 200,
                    ...(input.title ? { initial_value: Array.from(input.title.replace(CONTROL, '')).slice(0, 200).join('') } : {}),
                },
            },
            {
                type: 'input',
                block_id: BLOCK.description,
                optional: true,
                label: plain(t('modal.description'), 2000),
                element: {
                    type: 'plain_text_input',
                    action_id: ACTION.description,
                    multiline: true,
                    max_length: SLACK_LIMITS.plainInput,
                    ...(input.description ? { initial_value: Array.from(input.description.replace(CONTROL, '')).slice(0, SLACK_LIMITS.plainInput).join('') } : {}),
                },
            },
            { type: 'context', elements: [plain(t(input.linksBack ? 'modal.linksBack' : 'modal.noLinkBack'), SLACK_LIMITS.contextText)] },
        ],
    };
}

/** What the modal shows once the item exists (`response_action: update`). */
export function createdModal(t: CatalogueTranslator, item: { key: string; title: string; url: string }) {
    return {
        type: 'modal',
        callback_id: `${CREATE_MODAL_CALLBACK_ID}_done`,
        title: plain(t('modal.createdTitle'), SLACK_LIMITS.modalTitle),
        close: plain(t('modal.done'), SLACK_LIMITS.modalTitle),
        blocks: [
            {
                type: 'section',
                text: plain(t('answers.created', { key: item.key, title: item.title }), SLACK_LIMITS.sectionText),
                accessory: { type: 'button', action_id: 'open_in_islestone', text: plain(t('preview.open'), 75), url: item.url },
            },
        ],
    };
}

/** A project option for the external select (`block_suggestion`). */
export function projectOptions(choices: ModalChoice[]) {
    return { options: choices.slice(0, SLACK_LIMITS.staticOptions).map(option) };
}

export interface PreviewFields {
    key: string;
    title: string;
    statusName: string;
    assigneeName: string | null;
    /** `YYYY-MM-DD`, or null. */
    dueDate: string | null;
    projectKey: string;
    url: string;
}

/** One item's preview (decision 709): C12's fields as `plain_text`, and a button to the item. */
export function itemPreviewBlocks(t: CatalogueTranslator, item: PreviewFields) {
    return {
        blocks: [
            {
                type: 'section',
                text: plain(`${item.key} ${item.title}`, SLACK_LIMITS.sectionText),
                accessory: { type: 'button', action_id: 'open_in_islestone', text: plain(t('preview.open'), 75), url: item.url },
            },
            {
                type: 'context',
                elements: [
                    plain(t('preview.status', { status: item.statusName }), 200),
                    plain(item.assigneeName ? t('preview.assignee', { name: item.assigneeName }) : t('preview.unassigned'), 200),
                    plain(item.dueDate ? t('preview.due', { date: item.dueDate }) : t('preview.noDue'), 200),
                    plain(t('preview.project', { key: item.projectKey }), 200),
                ],
            },
        ],
    };
}

/**
 * A rule's post to a chat channel (5.4b; C13 and decision 709): the rule's
 * words as `plain_text`, then, for an event about a work item, the item's
 * preview (C12's fields and a button); for another event with a page of its
 * own, a button to it. `text` is Slack's notification fallback, escaped.
 */
export function channelPostBlocks(t: CatalogueTranslator, post: { words: string; item: PreviewFields | null; link: string | null }) {
    const words = { type: 'section', text: plain(post.words, SLACK_LIMITS.sectionText) };
    const rest = post.item
        ? itemPreviewBlocks(t, post.item).blocks
        : post.link
          ? [{ type: 'actions', elements: [{ type: 'button', action_id: 'open_in_islestone', text: plain(t('preview.open'), 75), url: post.link }] }]
          : [];
    return { text: escapeMrkdwn(plainValue(post.words, SLACK_LIMITS.contextText)), blocks: [words, ...rest] };
}

/** A command's answer the whole channel sees (`/islestone channel add`, C14): escaped `mrkdwn`. */
export function inChannelText(text: string) {
    return { response_type: 'in_channel' as const, text: escapeMrkdwn(text) };
}

/** An ephemeral answer (a command's inline answer, or a `response_url` post): escaped `mrkdwn`. */
export function ephemeralText(text: string) {
    return { response_type: 'ephemeral' as const, text: escapeMrkdwn(text) };
}

/** An ephemeral answer ending in one link to Islestone. */
export function ephemeralWithLink(text: string, url: string, label: string) {
    return { response_type: 'ephemeral' as const, text: `${escapeMrkdwn(text)} ${mrkdwnLink(url, label)}` };
}
