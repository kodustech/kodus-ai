import { CliSecurityGateController } from './cli-security-gate.controller';

describe('CliSecurityGateController', () => {
    it('passes the gate answer through, new fields included', async () => {
        const answer = {
            result: 'unknown',
            reason: 'report-not-clean',
            scope: 'code',
            concerns: [{ code: 'live-aws-key', count: 1, note: 'x' }],
            failOn: 'high',
            blocking: [],
            counts: {},
        };
        const releaseGate = { check: jest.fn().mockResolvedValue(answer) };
        const controller = new CliSecurityGateController(
            {
                validateKey: jest.fn().mockResolvedValue({
                    team: { uuid: 't' },
                    organization: { uuid: 'o' },
                    config: {
                        capabilities: ['securityGate:read'],
                        repositoryIds: ['1'],
                    },
                }),
            } as any,
            releaseGate as any,
            { isEnabledFor: jest.fn().mockResolvedValue(true) } as any,
            {
                checkRateLimit: jest
                    .fn()
                    .mockResolvedValue({ allowed: true, remaining: 9 }),
            } as any,
        );
        const out = await controller.gate('kodus_abc', undefined, 'a/b');
        expect(out).toBe(answer);
        expect(releaseGate.check).toHaveBeenCalledWith({
            organizationId: 'o',
            reach: ['1'],
            repository: 'a/b',
        });
    });
});
