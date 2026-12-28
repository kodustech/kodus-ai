import { randomBytes } from 'node:crypto';

import { openSecret, sealSecret } from './sealed-secret';
import {
    isSourceTicket,
    mintSourceTicket,
    openSourceTicket,
    SOURCE_AUTHORIZE_PATH,
    SOURCE_REDEEM_PATH,
    SOURCE_SCOPE_HEADER,
    SOURCE_TICKET_PREFIX,
    SourceTicketError,
    sourceIdentityMismatch,
    sourceScope,
    sourceTicketKey,
} from './source-ticket';

const key = randomBytes(32);
const now = new Date('2026-12-10T12:00:00Z');
const fields = {
    organizationId: 'org-1',
    teamId: 'team-1',
    repositoryId: '123456',
    repositoryName: 'acme/widgets',
    expiresAt: '2026-12-10T13:00:00.000Z',
};

function reasonOf(fn: () => unknown): string | undefined {
    try {
        fn();
    } catch (error) {
        return error instanceof SourceTicketError ? error.reason : `other: ${String(error)}`;
    }
    return undefined;
}

describe('source ticket', () => {
    it('opens with the key that minted it and gives back its fields', () => {
        const ticket = mintSourceTicket(fields, key);
        expect(ticket.startsWith(SOURCE_TICKET_PREFIX)).toBe(true);
        expect(isSourceTicket(ticket)).toBe(true);
        expect(openSourceTicket(ticket, key, now)).toEqual({ v: 1, ...fields });
    });

    it('carries none of its fields in clear', () => {
        const ticket = mintSourceTicket(fields, key);
        expect(ticket).not.toContain('acme/widgets');
        expect(ticket).not.toContain('org-1');
    });

    it('refuses another key, a changed byte, a plain sealed token and a non-ticket', () => {
        const ticket = mintSourceTicket(fields, key);
        expect(reasonOf(() => openSourceTicket(ticket, randomBytes(32), now))).toBe('malformed');
        // The character that changes is the one compared: a ticket whose second-to-last is already 'A' still changes.
        const flipped = ticket.slice(0, -2) + (ticket.at(-2) === 'A' ? 'B' : 'A') + ticket.slice(-1);
        expect(flipped).not.toBe(ticket);
        expect(reasonOf(() => openSourceTicket(flipped, key, now))).toBe('malformed');
        // A token sealed for a Run is not a ticket, even under the same key and prefix.
        const runToken = SOURCE_TICKET_PREFIX + sealSecret(JSON.stringify({ v: 1, ...fields }), key, 'run-1');
        expect(reasonOf(() => openSourceTicket(runToken, key, now))).toBe('malformed');
        expect(reasonOf(() => openSourceTicket('ghp_example', key, now))).toBe('malformed');
        expect(isSourceTicket('ghs_example')).toBe(false);
    });

    // The ticket key is an HKDF subkey: a seal under the raw key (another secret
    // sealed by the product, or a ticket from before the subkey) never opens.
    it('seals with the HKDF subkey and refuses a ticket sealed with the raw seal key', () => {
        expect(sourceTicketKey(key)).toHaveLength(32);
        expect(sourceTicketKey(key).equals(key)).toBe(false);
        const ticket = mintSourceTicket(fields, key);
        expect(openSecret(ticket.slice(SOURCE_TICKET_PREFIX.length), sourceTicketKey(key), 'runtime-source-ticket')).toBe(JSON.stringify({ v: 1, ...fields }));
        const raw = SOURCE_TICKET_PREFIX + sealSecret(JSON.stringify({ v: 1, ...fields }), key, 'runtime-source-ticket');
        expect(reasonOf(() => openSourceTicket(raw, key, now))).toBe('malformed');
    });

    it('refuses a ticket at or after its expiry', () => {
        const ticket = mintSourceTicket(fields, key);
        expect(reasonOf(() => openSourceTicket(ticket, key, new Date(fields.expiresAt)))).toBe('expired');
        expect(reasonOf(() => openSourceTicket(ticket, key, new Date('2026-12-10T12:59:59Z')))).toBeUndefined();
    });

    it('does not mint a ticket with a missing field', () => {
        expect(() => mintSourceTicket({ ...fields, repositoryName: '' }, key)).toThrow();
    });
});

describe('source scope', () => {
    const parts = {
        organizationId: 'org-1',
        teamId: 'team-1',
        integrationId: 'integration-1',
        platform: 'github',
        apiHost: 'api.github.com',
        repositoryId: '123456',
    };

    it('is 32 lowercase hex, stable for the same parts and key, and carries no id', () => {
        const scope = sourceScope(key, parts);
        expect(scope).toMatch(/^[0-9a-f]{32}$/);
        expect(sourceScope(key, { ...parts })).toBe(scope);
        for (const value of Object.values(parts)) expect(scope).not.toContain(value);
    });

    it.each([
        ['organization', { organizationId: 'org-2' }],
        ['team', { teamId: 'team-2' }],
        ['integration', { integrationId: 'integration-2' }],
        ['GHES host instead of github.com', { apiHost: 'ghes.example.test' }],
        ['repository', { repositoryId: '654321' }],
        ['platform', { platform: 'gitlab' }],
    ])('differs for another %s', (_label, change) => {
        expect(sourceScope(key, { ...parts, ...change })).not.toBe(sourceScope(key, parts));
    });

    it('differs under another seal key and is not keyed with the ticket subkey', () => {
        expect(sourceScope(randomBytes(32), parts)).not.toBe(sourceScope(key, parts));
        expect(sourceScope(sourceTicketKey(key), parts)).not.toBe(sourceScope(key, parts));
    });

    it('the parts are separated, so shifting text between two parts changes the scope', () => {
        expect(sourceScope(key, { ...parts, organizationId: 'org-1x', teamId: 'team-1' }))
            .not.toBe(sourceScope(key, { ...parts, organizationId: 'org-1', teamId: 'xteam-1' }));
    });

    it('the authorize route sits under the redeem route; the header is lowercase', () => {
        expect(SOURCE_AUTHORIZE_PATH).toBe(`${SOURCE_REDEEM_PATH}/authorize`);
        expect(SOURCE_SCOPE_HEADER).toBe('x-kodus-source-scope');
    });
});

describe('source identity', () => {
    const opened = { v: 1 as const, ...fields };

    it('matches the org and the repository id and name it was minted for (name case-insensitive)', () => {
        expect(sourceIdentityMismatch(opened, { organizationId: 'org-1', repositoryId: '123456', repositoryName: 'ACME/Widgets' })).toBeNull();
        expect(sourceIdentityMismatch(opened, { organizationId: 'org-1', repositoryName: 'acme/widgets' })).toBeNull();
    });

    it('names the first part that differs', () => {
        expect(sourceIdentityMismatch(opened, { organizationId: 'org-2', repositoryId: '123456' })).toBe('organization');
        expect(sourceIdentityMismatch(opened, { organizationId: 'org-1', repositoryId: '999' })).toBe('repository_id');
        expect(sourceIdentityMismatch(opened, { organizationId: 'org-1', repositoryName: 'acme/other' })).toBe('repository_name');
    });
});
