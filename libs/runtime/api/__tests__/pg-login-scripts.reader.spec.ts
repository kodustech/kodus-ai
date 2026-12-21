import { PgLoginScriptsReader } from '../infrastructure/pg-login-scripts.reader';

const reader = (rows: unknown[]) => new PgLoginScriptsReader({ query: async () => ({ rows }) });
const row = (over: Record<string, unknown>) => ({
    role: 'admin',
    state: 'learned',
    verified_at: new Date('2026-12-01T00:00:00Z'),
    failure_code: null,
    failure_step: null,
    checked_at: new Date('2026-12-05T00:00:00Z'),
    ...over,
});

describe('learned login states as the account screen reads them', () => {
    it('shows a learned script with a failure note as failed, with the code and step, and gives the time of its last word', async () => {
        const states = await reader([
            row({ failure_code: 'not_signed_in', failure_step: 0 }),
            row({ role: 'viewer', failure_code: 'credential_unavailable' }),
            row({ role: 'ok' }),
        ]).states('o', 'e');
        expect(states.admin).toEqual({ state: 'failed', at: '2026-12-01T00:00:00.000Z', code: 'not_signed_in', step: 0, checkedAt: '2026-12-05T00:00:00.000Z' });
        expect(states.viewer).toMatchObject({ state: 'failed', code: 'credential_unavailable' });
        expect(states.ok).toEqual({ state: 'learned', at: '2026-12-01T00:00:00.000Z', checkedAt: '2026-12-05T00:00:00.000Z' });
    });
});
