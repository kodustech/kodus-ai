import { describe, expect, it, vi } from 'vitest';
import { RealSecurityGateApi } from '../security-gate.api.js';

describe('RealSecurityGateApi', () => {
    it('sends the key in X-Team-Key and only the params it was given', async () => {
        const requester = vi.fn().mockResolvedValue({});
        await new RealSecurityGateApi(requester as any).gate('kodus_k', {
            repository: 'acme/api',
            maxAge: '24h',
        });
        expect(requester).toHaveBeenCalledWith(
            '/cli/security-gate?repository=acme%2Fapi&maxAge=24h',
            { headers: { 'X-Team-Key': 'kodus_k' } },
        );
    });
});
