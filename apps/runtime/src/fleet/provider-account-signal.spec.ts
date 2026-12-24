import { ProviderError } from '@libs/runtime/fleet/provider-error';

import { mapAgent37Error } from './providers/agent37/agent37-errors';
import { isAccountRefusal, PROVIDER_ACCOUNT_REFUSED, signalAccountRefusal } from './provider-account-signal';

// Dev stack 2026-12-17: agent37 answered 402 insufficient_balance on every host create; the only trace was a
// fleet.host.create_refused line among the retryable ones. A refusal of Kodus's own account gets its own line.
describe('the provider account refusal signal', () => {
    const lines: Array<[string, Record<string, unknown>]> = [];
    const log = (msg: string, fields: Record<string, unknown>) => void lines.push([msg, fields]);
    beforeEach(() => (lines.length = 0));

    it('logs one line for a 402 with no balance: code and status only', () => {
        const e = mapAgent37Error(402, { error: { code: 'insufficient_balance', message: 'top up' } }, new Headers());
        signalAccountRefusal(log, e, { hostId: 'h1', poolId: 'p1', purpose: 'run' });
        expect(lines).toEqual([[PROVIDER_ACCOUNT_REFUSED, { hostId: 'h1', poolId: 'p1', purpose: 'run', kind: 'quota_exceeded', code: 'insufficient_balance', status: 402 }]]);
        expect(JSON.stringify(lines)).not.toContain('top up');
    });

    it.each([
        ['a suspended account', new ProviderError('quota_exceeded', 'instance_suspended', { status: 402 }), true],
        ['refused credentials', new ProviderError('unauthorized', 'invalid_api_key', { status: 401 }), true],
        ['a full account, which frees when a host ends', new ProviderError('quota_exceeded', 'instance_limit_reached', { status: 402 }), false],
        ['a wait for room that ran out', new ProviderError('quota_exceeded', 'no_room'), false],
        ['no machine at the provider', new ProviderError('capacity_unavailable', 'no_capacity'), false],
        ['a transient error', new ProviderError('transient', 'internal_error', { status: 500 }), false],
        ['an error that is not the provider\'s', new Error('boom'), false],
    ])('%s: %s', (_name, e, account) => {
        expect(isAccountRefusal(e)).toBe(account);
        signalAccountRefusal(log, e, { hostId: 'h1', poolId: 'p1', purpose: 'template' });
        expect(lines.length).toBe(account ? 1 : 0);
    });
});
