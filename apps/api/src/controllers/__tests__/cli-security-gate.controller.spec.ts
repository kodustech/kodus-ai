import {
    ForbiddenException,
    NotFoundException,
    UnauthorizedException,
} from '@nestjs/common';

import { ReleaseGateUseCase } from '@libs/security-scan/application/release-gate.use-case';
import { GetSecurityScansUseCase } from '@libs/security-scan/application/get-security-scans.use-case';

import { CliSecurityGateController } from '../cli/cli-security-gate.controller';

const ORG = 'org-1';
const repo = (id: string, full: string) => ({
    id,
    name: full.split('/')[1],
    full_name: full,
    http_url: `https://github.com/${full}.git`,
});

function setup(opts: {
    capabilities?: string[];
    repositoryIds?: string[];
    alpha?: boolean;
    scans?: object[];
    issues?: object[];
}) {
    const configs = {
        findByOrganizationAndConfigKey: jest.fn(async (org: string) =>
            org === ORG
                ? [
                      {
                          integration: { platform: 'GITHUB' },
                          configValue: [
                              repo('r1', 'acme/api'),
                              repo('r2', 'acme/web'),
                          ],
                      },
                  ]
                : [],
        ),
    };
    const scans = {
        findRecent: jest.fn(async () => opts.scans ?? []),
        findLatestContextEvidence: jest.fn(async () => null),
    };
    const issues = {
        findOpenScanFindingVerdicts: jest.fn(async () => opts.issues ?? []),
    };
    const getScans = new GetSecurityScansUseCase(
        scans as never,
        configs as never,
    );
    const useCase = new ReleaseGateUseCase(
        scans as never,
        issues as never,
        getScans,
    );
    const keys = {
        validateKey: jest.fn(async (key: string) =>
            key === 'kodus_good'
                ? {
                      keyId: 'k1',
                      keyName: 'ci',
                      team: { uuid: 't1' },
                      organization: { uuid: ORG },
                      config: {
                          capabilities: opts.capabilities ?? [
                              'securityGate:read',
                          ],
                          ...(opts.repositoryIds
                              ? { repositoryIds: opts.repositoryIds }
                              : {}),
                      },
                  }
                : null,
        ),
    };
    const alpha = { isEnabledFor: jest.fn(async () => opts.alpha ?? true) };
    const controller = new CliSecurityGateController(
        keys as never,
        useCase,
        alpha as never,
    );
    return { controller, issues, scans };
}

const scanOf = (id: string, over: object = {}) => ({
    uuid: 'scan-' + id,
    status: 'completed',
    analyses: ['code'],
    finishedAt: '2026-12-18T10:00:00.000Z',
    commitSha: 'abc123',
    repository: {
        id,
        name: 'api',
        fullName: 'acme/api',
        platform: 'GITHUB',
        host: 'github.com',
    },
    coverage: { unitsFailed: 0, unitsSkippedByBudget: 0, notExaminedTotal: 0 },
    ...over,
});

describe('CliSecurityGateController', () => {
    it('refuses a missing or invalid key', async () => {
        const { controller } = setup({ repositoryIds: ['r1'] });
        await expect(
            controller.gate(undefined, undefined, 'r1'),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        await expect(
            controller.gate('kodus_bad', undefined, 'r1'),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a key without the securityGate:read capability', async () => {
        const { controller, issues } = setup({
            capabilities: ['runs:read'],
            repositoryIds: ['r1'],
        });
        await expect(
            controller.gate('kodus_good', undefined, 'r1'),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(issues.findOpenScanFindingVerdicts).not.toHaveBeenCalled();
    });

    it('refuses an organization without the deep scan alpha', async () => {
        const { controller, issues } = setup({
            repositoryIds: ['r1'],
            alpha: false,
        });
        await expect(
            controller.gate('kodus_good', undefined, 'r1'),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(issues.findOpenScanFindingVerdicts).not.toHaveBeenCalled();
    });

    it('answers not found for a repository outside the key list, or with no list', async () => {
        const outside = setup({ repositoryIds: ['r1'] });
        await expect(
            outside.controller.gate('kodus_good', undefined, 'acme/web'),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
            outside.controller.gate('kodus_good', undefined, 'r2'),
        ).rejects.toBeInstanceOf(NotFoundException);
        const none = setup({});
        await expect(
            none.controller.gate('kodus_good', undefined, 'r1'),
        ).rejects.toBeInstanceOf(NotFoundException);
        // An id the org does not hold reads the same as one outside the list.
        const unknown = setup({ repositoryIds: ['r9'] });
        await expect(
            unknown.controller.gate('kodus_good', undefined, 'r9'),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(
            outside.issues.findOpenScanFindingVerdicts,
        ).not.toHaveBeenCalled();
    });

    it('fails on a verified issue and ignores one the check could not judge', async () => {
        const { controller, issues } = setup({
            repositoryIds: ['r1'],
            scans: [scanOf('r1')],
            issues: [
                { uuid: 'i1', title: 'SQLi', severity: 'high', verified: true },
                {
                    uuid: 'i2',
                    title: 'XSS',
                    severity: 'critical',
                    verified: false,
                },
                { uuid: 'i3', title: 'SSRF', severity: 'critical' },
            ],
        });
        const answer = await controller.gate(
            'kodus_good',
            undefined,
            'acme/api',
        );
        expect(answer).toMatchObject({
            result: 'fail',
            repository: { id: 'r1', fullName: 'acme/api' },
            scan: { id: 'scan-r1', commitSha: 'abc123', partial: false },
            counts: { notVerified: 2 },
        });
        expect(answer.blocking.map((b) => b.uuid)).toEqual(['i1']);
        expect(issues.findOpenScanFindingVerdicts).toHaveBeenCalledWith({
            organizationId: ORG,
            repositoryPlatform: 'GITHUB',
            repositoryHost: 'github.com',
            repositoryId: 'r1',
        });
    });

    it('is unknown when the repository was never scanned or the scan stopped by budget', async () => {
        const never = setup({ repositoryIds: ['r1'] });
        expect(
            await never.controller.gate('kodus_good', undefined, 'acme/api'),
        ).toMatchObject({ result: 'unknown', reason: 'never-scanned' });

        const budget = setup({
            repositoryIds: ['r1'],
            scans: [scanOf('r1', { status: 'stopped_by_budget' })],
        });
        expect(
            await budget.controller.gate(
                'kodus_good',
                'Bearer kodus_good',
                'r1',
            ),
        ).toMatchObject({ result: 'unknown', reason: 'partial-scan' });

        // A newer scan without code says nothing about code findings.
        const infraOnly = setup({
            repositoryIds: ['r1'],
            scans: [
                scanOf('r1', { uuid: 'infra', analyses: ['infrastructure'] }),
                scanOf('r1'),
            ],
        });
        expect(
            await infraOnly.controller.gate('kodus_good', undefined, 'r1'),
        ).toMatchObject({ result: 'pass', scan: { id: 'scan-r1' } });
    });

    it('rejects an unknown failOn', async () => {
        const { controller } = setup({ repositoryIds: ['r1'] });
        await expect(
            controller.gate('kodus_good', undefined, 'r1', 'urgent'),
        ).rejects.toThrow('failOn must be one of');
    });
});
