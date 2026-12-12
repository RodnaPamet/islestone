/**
 * v1 writes' pure parts (sub-phase 5.2b; owner decisions 643 and 645):
 *
 *   - who writes as a person: a signed-in person and their own API key do,
 *     so a key's text mentions people as theirs would; a job, an automation
 *     carrying a key and the workspace's system user do not;
 *   - an answer's `ETag` is its top-level integer version, and nothing else;
 *   - an `Idempotency-Key` is 1 to 255 visible ASCII characters (400
 *     `IDEMPOTENCY_KEY_INVALID` otherwise), and a request's hash binds its
 *     method, its path with its query and its body's exact bytes.
 */
import { hashIdempotencyKey, hashIdempotentRequest, parseIdempotencyKey } from '@/app-layer/usecases/api-idempotency';
import { writesAsPerson } from '@/app-layer/usecases/mention';
import { etagOf } from '@/lib/api/v1/context';
import { tenantSystemUserId } from '@/lib/tenant-system-user';

import { makeRequestContext } from '../../helpers/make-context';

describe('writesAsPerson', () => {
    const person = makeRequestContext('MEMBER', { tenantId: 't1', userId: 'u1' });

    it('a signed-in person and their own key write as the person', () => {
        expect(writesAsPerson(person)).toBe(true);
        expect(writesAsPerson({ ...person, actorType: 'API_KEY', apiKeyId: 'k1' })).toBe(true);
    });

    it('a job, an automation with a key, a key without its stamp and the system user do not', () => {
        expect(writesAsPerson({ ...person, actorType: 'JOB' })).toBe(false);
        expect(writesAsPerson({ ...person, actorType: 'API_KEY' })).toBe(false);
        expect(writesAsPerson({ ...person, actorType: 'JOB', apiKeyId: 'k1' })).toBe(false);
        expect(writesAsPerson({ ...person, actorType: 'API_KEY', apiKeyId: 'k1', userId: tenantSystemUserId('t1') })).toBe(false);
        expect(
            writesAsPerson({ ...person, actorType: 'API_KEY', apiKeyId: 'k1', automation: { ruleId: 'r', executionId: 'e', depth: 1 } as never }),
        ).toBe(false);
    });
});

describe('etagOf', () => {
    it('is the quoted top-level integer version', () => {
        expect(etagOf({ id: 'x', version: 7 })).toBe('"7"');
        expect(etagOf({ id: 'x', version: 0 })).toBe('"0"');
    });

    it('is nothing for a list, a missing, fractional or textual version, or a nested one', () => {
        expect(etagOf([{ version: 1 }])).toBeNull();
        expect(etagOf({ id: 'x' })).toBeNull();
        expect(etagOf({ version: 1.5 })).toBeNull();
        expect(etagOf({ version: '3' })).toBeNull();
        expect(etagOf({ item: { version: 3 } })).toBeNull();
        expect(etagOf(null)).toBeNull();
    });
});

describe('Idempotency-Key', () => {
    it('takes 1 to 255 visible ASCII characters', () => {
        expect(parseIdempotencyKey('a')).toBe('a');
        expect(parseIdempotencyKey('8a3f0c2e-1b7d-4e9a-a1f3-2c6b9d0e7f41')).toBe('8a3f0c2e-1b7d-4e9a-a1f3-2c6b9d0e7f41');
        expect(parseIdempotencyKey('x'.repeat(255))).toHaveLength(255);
    });

    it.each([[''], ['x'.repeat(256)], ['has space'], ['tab\there'], ['ünïcode'], ['line\nbreak']])('refuses %j with a 400', (raw) => {
        try {
            parseIdempotencyKey(raw);
            throw new Error('expected a refusal');
        } catch (err) {
            expect(err).toMatchObject({ status: 400, details: { reason: 'IDEMPOTENCY_KEY_INVALID' } });
        }
    });

    it('hashes the value, never keeping it', () => {
        expect(hashIdempotencyKey('k')).toMatch(/^[0-9a-f]{64}$/);
        expect(hashIdempotencyKey('k')).not.toBe(hashIdempotencyKey('K'));
    });

    it('a request\'s hash changes with its method, path, query and every byte of its body', () => {
        const base = hashIdempotentRequest('POST', '/api/v1/work-items', '{"a":1}');
        expect(hashIdempotentRequest('post', '/api/v1/work-items', '{"a":1}')).toBe(base);
        expect(hashIdempotentRequest('PUT', '/api/v1/work-items', '{"a":1}')).not.toBe(base);
        expect(hashIdempotentRequest('POST', '/api/v1/work-items?x=1', '{"a":1}')).not.toBe(base);
        expect(hashIdempotentRequest('POST', '/api/v1/work-items', '{"a": 1}')).not.toBe(base);
        expect(hashIdempotentRequest('POST', '/api/v1/work-items', '')).not.toBe(base);
    });
});
