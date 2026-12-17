/**
 * Every notification type a person can see in the Inbox has its own label.
 *
 * The Inbox's type filter, each row and the notification preferences page
 * label a type with `inbox.types.<TYPE>` (`InboxView.tsx`,
 * `NotificationPreferencesView.tsx`). Those keys are built from a template, so
 * `i18n-keys-resolve` cannot see them: a type added without its label showed
 * the raw key, and the server logged `MISSING_MESSAGE` for it (5.1a's
 * automation types, 5.2a's API key types and 5.2c's `WEBHOOK_HELD`).
 */
import { NotificationType } from '@prisma/client';
import messages from '../../../messages/en.json';
import { PREFERENCE_DEFAULTS, PREFERENCE_TYPES } from '@/lib/notifications/preferences';

const labels = (messages as { inbox: { types: Record<string, string> } }).inbox.types;

describe('inbox type labels', () => {
    it('labels every type the preferences page lists', () => {
        const missing = PREFERENCE_TYPES.filter((type) => typeof labels[type] !== 'string' || labels[type].trim() === '');
        expect(missing).toEqual([]);
    });

    it('labels every notification type a row can carry, retired ones excepted', () => {
        const retired = new Set<string>(['DUE_DIGEST']);
        const missing = Object.values(NotificationType).filter((type) => !retired.has(type) && typeof labels[type] !== 'string');
        expect(missing).toEqual([]);
    });

    it('names no type that does not exist', () => {
        const known = new Set<string>(Object.keys(PREFERENCE_DEFAULTS));
        expect(Object.keys(labels).filter((key) => !known.has(key))).toEqual([]);
    });
});
