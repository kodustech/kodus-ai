import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { KodyRulesType } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

import { buildKodyRuleCentralizedMutationRequest } from './kody-rules-centralized-pr.builder';

const source = {
    platformType: PlatformType.GITHUB,
    repository: { id: '42', name: 'acme/ledger' },
    pullRequest: { number: 7, url: 'https://github.com/acme/ledger/pull/7' },
    comment: {
        id: '99',
        url: 'https://github.com/acme/ledger/pull/7#discussion_r99',
    },
    requestedBy: { login: 'dev', id: '1' },
} as const;

const describe_ = (
    ruleContent: Record<string, unknown>,
    operation: 'create' | 'update' | 'delete' = 'create',
) =>
    buildKodyRuleCentralizedMutationRequest({
        centralizedConfigPrService: {} as never,
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        repositoryId: '42',
        ruleContent: { title: 'Use the ledger client', ...ruleContent },
        ruleType: KodyRulesType.MEMORY,
        operation,
    }).description as string;

describe('buildKodyRuleCentralizedMutationRequest: description', () => {
    it('says who asked for it, where, with a link to the comment', () => {
        const description = describe_({ conversationSource: source });

        expect(description).toContain(
            'This pull request proposes a centralized Kody configuration change.',
        );
        expect(description).toContain(
            'Asked by `dev` on `acme/ledger#7` in [this comment](https://github.com/acme/ledger/pull/7#discussion_r99).',
        );
    });

    it('names the requester in code, so the config PR mentions nobody', () => {
        expect(describe_({ conversationSource: source })).not.toMatch(
            /(^|\s)@dev\b/,
        );
    });

    it('links the PR when the comment has no link, and nothing when neither has', () => {
        expect(
            describe_({
                conversationSource: { ...source, comment: { id: '99' } },
            }),
        ).toContain(
            'Asked by `dev` on `acme/ledger#7` in [this pull request](https://github.com/acme/ledger/pull/7).',
        );
        expect(
            describe_({
                conversationSource: {
                    ...source,
                    comment: { id: '99' },
                    pullRequest: { number: 7 },
                },
            }),
        ).toContain('Asked by `dev` on `acme/ledger#7`.');
    });

    it('keeps the description as it was without a source, and on a removal', () => {
        expect(describe_({})).toBe(
            'This pull request proposes a centralized Kody configuration change.',
        );
        expect(describe_({ conversationSource: source }, 'delete')).toBe(
            'This pull request proposes removing a centralized Kody file.',
        );
    });
});
