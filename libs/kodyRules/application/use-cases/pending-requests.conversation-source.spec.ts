import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    KodyRuleRequestType,
    KodyRulesOrigin,
    KodyRulesStatus,
    KodyRulesType,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

import { ApplyPendingKodyRulesUseCase } from './apply-pending-kody-rules.use-case';
import { ConvertPendingUpdatesToNewUseCase } from './convert-pending-updates-to-new.use-case';

const conversationSource = {
    platformType: PlatformType.GITHUB,
    repository: { id: '42', name: 'acme/ledger' },
    pullRequest: { number: 7, url: 'https://github.com/acme/ledger/pull/7' },
    comment: {
        id: '99',
        url: 'https://github.com/acme/ledger/pull/7#discussion_r99',
    },
    requestedBy: { login: 'dev', id: '1' },
};

const target = {
    uuid: 'm1',
    type: KodyRulesType.MEMORY,
    status: KodyRulesStatus.ACTIVE,
    title: 'Ledger calls',
    rule: 'Use the ledger',
    repositoryId: '42',
    origin: KodyRulesOrigin.MANUAL,
};
const pendingCreate = {
    uuid: 'p1',
    type: KodyRulesType.MEMORY,
    status: KodyRulesStatus.PENDING,
    title: 'Ledger calls go through its client',
    rule: 'Call the ledger through its client',
    repositoryId: '42',
    origin: KodyRulesOrigin.MCP_AGENT,
    requestType: KodyRuleRequestType.CREATE,
    conversationSource,
};
const pendingUpdate = {
    ...pendingCreate,
    uuid: 'p2',
    requestType: KodyRuleRequestType.UPDATE,
    targetRuleUuid: 'm1',
};

const request = {
    user: {
        uuid: 'user-1',
        email: 'approver@acme.test',
        organization: { uuid: 'org-1' },
        teamId: 'team-1',
    },
};
const allRules = [target, pendingCreate, pendingUpdate];

describe('approving a pending item keeps where it was asked for', () => {
    let createOrUpdateUseCase: { execute: jest.Mock };
    let kodyRulesService: { createOrUpdate: jest.Mock };
    let useCase: ApplyPendingKodyRulesUseCase;

    beforeEach(() => {
        createOrUpdateUseCase = {
            execute: jest.fn(async (rule: any) => rule),
        };
        kodyRulesService = { createOrUpdate: jest.fn(async (_o, r) => r) };
        useCase = new ApplyPendingKodyRulesUseCase(
            kodyRulesService as any,
            createOrUpdateUseCase as any,
            { execute: jest.fn().mockResolvedValue(allRules) } as any,
            { ensure: jest.fn() } as any,
            request as any,
        );
    });

    it('on a new memory', async () => {
        await useCase.execute({ ruleIds: ['p1'] } as any);

        const activated = createOrUpdateUseCase.execute.mock.calls[0][0];
        expect(activated.status).toBe(KodyRulesStatus.ACTIVE);
        expect(activated.conversationSource).toEqual(conversationSource);
    });

    it('on the applied change request, leaving the changed memory its own', async () => {
        await useCase.execute({ ruleIds: ['p2'] } as any);

        const updatedTarget = createOrUpdateUseCase.execute.mock.calls[0][0];
        expect(updatedTarget.uuid).toBe('m1');
        expect(updatedTarget).not.toHaveProperty('conversationSource');

        const applied = kodyRulesService.createOrUpdate.mock.calls[0][1];
        expect(applied.status).toBe(KodyRulesStatus.APPLIED);
        expect(applied.conversationSource).toEqual(conversationSource);
    });
});

describe('creating a change request as a new item keeps where it was asked for', () => {
    it('carries the source to the new memory', async () => {
        const createOrUpdateUseCase = {
            execute: jest.fn(async (rule: any) => ({ ...rule, uuid: 'n1' })),
        };
        const useCase = new ConvertPendingUpdatesToNewUseCase(
            createOrUpdateUseCase as any,
            { execute: jest.fn().mockResolvedValue(allRules) } as any,
            { execute: jest.fn() } as any,
            {} as any,
            { ensure: jest.fn() } as any,
            request as any,
        );

        await useCase.execute({ ruleIds: ['p2'] } as any);

        const created = createOrUpdateUseCase.execute.mock.calls[0][0];
        expect(created.uuid).toBeUndefined();
        expect(created.conversationSource).toEqual(conversationSource);
    });
});
