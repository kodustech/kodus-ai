import type { CustomAgentConfig } from '@libs/core/infrastructure/config/types/general/codeReview.type';

import {
    customAgentSlug,
    filesInAgentScope,
    ignoredFilesInAgentScope,
    namesFilesExplicitly,
    parseCustomAgentCommand,
    selectCustomAgents,
    customAgentRiskSkipReason,
    customAgentSkipReason,
    customAgentPrConditionSkipReason,
    ignoredFilesForCustomAgents,
} from './custom-agent-scope';

const agent = (over: Partial<CustomAgentConfig> = {}) =>
    ({
        id: 'a',
        name: 'Ledger Rules',
        enabled: true,
        instructions: '',
        scope: {},
        tools: {},
        presentation: {
            tag: { color: 'blue' },
            format: 'inline',
            suggestedFix: 'when-confident',
        },
        ...over,
    }) as CustomAgentConfig;

describe('pull-request conditions (#2974)', () => {
    const ticketAgent = agent({
        prConditions: [
            {
                field: 'title-or-description',
                operator: 'contains',
                values: ['PF-', 'PF '],
            },
        ],
    });
    const pr = (over: Record<string, unknown> = {}) => ({
        title: 'Refactor ledger',
        body: '',
        head: { ref: 'feature/ledger' },
        tags: [],
        ...over,
    });

    it('starts only on a PR whose title or description carries a ticket', () => {
        expect(
            selectCustomAgents([ticketAgent], undefined, undefined, pr()),
        ).toEqual([]);
        expect(
            selectCustomAgents(
                [ticketAgent],
                undefined,
                undefined,
                pr({ title: 'fix: rounding (pf-123)' }),
            ),
        ).toEqual([ticketAgent]);
        expect(
            selectCustomAgents(
                [ticketAgent],
                undefined,
                undefined,
                pr({ body: 'Long template...\n\nFixes PF 88' }),
            ),
        ).toEqual([ticketAgent]);
    });

    it('reads the description without the summary Kody writes into it', () => {
        const fixes = agent({
            prConditions: [
                { field: 'description', operator: 'contains', values: ['fix'] },
            ],
        });
        const summary =
            '<!-- kody-pr-summary:start -->\nFix rounding in totals.\n<!-- kody-pr-summary:end -->';
        expect(
            customAgentPrConditionSkipReason(
                fixes,
                pr({ body: `Adds a rounding helper.\n\n${summary}` }),
            ),
        ).toBe('condition 1: description contains');
        expect(
            customAgentPrConditionSkipReason(
                fixes,
                pr({ body: `Fix the rounding.\n\n${summary}` }),
            ),
        ).toBeUndefined();
    });

    it('reads only the carried ticket lines once the summary replaces the description', () => {
        // What commentManager writes by default from the second review on:
        // the author's task-reference lines, then the summary block.
        const replaced =
            'Closes #12\n\n<!-- kody-pr-summary:start -->\nHotfix for the rounding in totals.\n<!-- kody-pr-summary:end -->';
        const ticket = agent({
            prConditions: [
                { field: 'description', operator: 'contains', values: ['#12'] },
            ],
        });
        const hotfix = agent({
            prConditions: [
                {
                    field: 'description',
                    operator: 'contains',
                    values: ['hotfix'],
                },
            ],
        });
        expect(
            customAgentPrConditionSkipReason(ticket, pr({ body: replaced })),
        ).toBeUndefined();
        expect(
            customAgentPrConditionSkipReason(hotfix, pr({ body: replaced })),
        ).toBe('condition 1: description contains');
    });

    it('treats a condition with only blank values as not met, never as met', () => {
        const blank = agent({
            prConditions: [
                { field: 'title', operator: 'contains', values: [' ', ''] },
            ],
        });
        expect(
            customAgentPrConditionSkipReason(blank, pr({ title: 'anything' })),
        ).toBe('condition 1: title contains');
    });

    it('ignores leading spaces and lines for starts-with, and spaces around values', () => {
        const ticket = agent({
            prConditions: [
                {
                    field: 'description',
                    operator: 'starts-with',
                    values: [' PROJ- '],
                },
            ],
        });
        expect(
            customAgentPrConditionSkipReason(
                ticket,
                pr({ body: '\n  PROJ-12: fix totals' }),
            ),
        ).toBeUndefined();
        expect(
            customAgentPrConditionSkipReason(
                ticket,
                pr({ body: 'Fixes PROJ-12' }),
            ),
        ).toBe('condition 1: description starts-with');
    });

    it('matches a term where a word starts, not inside another word', () => {
        const pf = agent({
            prConditions: [
                { field: 'title', operator: 'contains', values: ['PF'] },
            ],
        });
        for (const title of ['PF-12 fix', 'fix pf 12', 'Fix (pf12)']) {
            expect(
                customAgentPrConditionSkipReason(pf, pr({ title })),
            ).toBeUndefined();
        }
        expect(
            customAgentPrConditionSkipReason(pf, pr({ title: 'Upfront PDF' })),
        ).toBe('condition 1: title contains');
    });

    it('says which condition was not met, without the PR text', () => {
        expect(customAgentPrConditionSkipReason(ticketAgent, pr())).toBe(
            'condition 1: title-or-description contains',
        );
        expect(customAgentSkipReason(ticketAgent, undefined, pr())).toEqual({
            status: 'pr-condition-not-met',
            reason: 'condition 1: title-or-description contains',
        });
    });

    it('requires every condition, and composes with the risk condition', () => {
        const both = agent({
            runWhen: 'risk-found',
            prConditions: [
                ...ticketAgent.prConditions!,
                { field: 'label', operator: 'is-one-of', values: ['Bug'] },
            ],
        });
        const ticket = pr({ title: 'PF-1 fix' });
        expect(
            customAgentSkipReason(both, { status: 'disabled' }, ticket),
        ).toEqual({
            status: 'risk-condition-not-met',
            reason: 'risk-disabled',
        });
        const risky = {
            status: 'assessed' as const,
            riskIdentified: true,
            reason: 'Evidence.',
            snapshot: {
                organizationId: 'org',
                repositoryId: 'repo',
                prNumber: 1,
                baseSha: 'base',
                headSha: 'head',
                assessmentKey: 'key',
            },
        };
        expect(customAgentSkipReason(both, risky, ticket)?.reason).toBe(
            'condition 2: label is-one-of',
        );
        expect(
            customAgentSkipReason(both, risky, { ...ticket, tags: [' bug '] }),
        ).toBeUndefined();
    });

    it('reads labels from a fetched PR as well as from webhook tags', () => {
        const labelled = agent({
            prConditions: [
                { field: 'label', operator: 'is-one-of', values: ['hotfix'] },
            ],
        });
        expect(
            customAgentPrConditionSkipReason(labelled, {
                ...pr(),
                tags: undefined,
                labels: [{ name: 'HotFix' }],
            }),
        ).toBeUndefined();
        expect(customAgentPrConditionSkipReason(labelled, { labels: [] })).toBe(
            'condition 1: label is-one-of',
        );
    });

    it('matches a branch prefix with or without refs/heads/', () => {
        const fixes = agent({
            prConditions: [
                {
                    field: 'branch',
                    operator: 'starts-with',
                    values: ['fix/', 'bugfix/'],
                },
            ],
        });
        for (const ref of ['fix/rounding', 'refs/heads/bugfix/x']) {
            expect(
                customAgentPrConditionSkipReason(fixes, pr({ head: { ref } })),
            ).toBeUndefined();
        }
        expect(
            customAgentPrConditionSkipReason(
                fixes,
                pr({ head: { ref: 'feature/fix/x' } }),
            ),
        ).toBe('condition 1: branch starts-with');
    });

    it('leaves agents without conditions, and explicit commands, as before', () => {
        const plain = agent();
        expect(selectCustomAgents([plain], undefined, undefined, pr())).toEqual(
            [plain],
        );
        expect(selectCustomAgents([plain])).toEqual([plain]);
        expect(
            selectCustomAgents([ticketAgent], 'ledger-rules', undefined, pr()),
        ).toEqual([ticketAgent]);
    });

    it('does not hand ignored files to an agent whose conditions fail', () => {
        const scoped = {
            ...ticketAgent,
            scope: { include: ['package.json'] },
        };
        const ignored = [{ filename: 'package.json', status: 'modified' }];
        const review = (pullRequest: ReturnType<typeof pr>) => ({
            codeReviewConfig: { customAgents: [scoped] },
            pullRequest,
        });
        expect(ignoredFilesForCustomAgents(review(pr()), ignored)).toEqual([]);
        expect(
            ignoredFilesForCustomAgents(review(pr({ title: 'PF-9' })), ignored),
        ).toEqual(ignored);
    });
});

describe('risk-conditioned custom agent selection', () => {
    const conditional = agent({ runWhen: 'risk-found' });
    const risk = (riskIdentified: boolean) => ({
        status: 'assessed' as const,
        riskIdentified,
        reason: 'Evidence.',
        snapshot: {
            organizationId: 'org',
            repositoryId: 'repo',
            prNumber: 1,
            baseSha: 'base',
            headSha: 'head',
            assessmentKey: 'key',
        },
    });
    it('runs an automatic conditional agent only for confirmed risk', () => {
        expect(
            selectCustomAgents([conditional], undefined, risk(true)),
        ).toEqual([conditional]);
        for (const result of [
            undefined,
            { status: 'disabled' } as const,
            { status: 'unavailable', reason: 'Failed.' } as const,
            risk(false),
        ]) {
            expect(
                selectCustomAgents([conditional], undefined, result),
            ).toEqual([]);
            expect(
                customAgentRiskSkipReason(conditional, result),
            ).toBeDefined();
        }
    });
    it('preserves existing activation and scopes without a risk condition', () => {
        const normal = agent();
        expect(selectCustomAgents([normal])).toEqual([normal]);
        expect(
            selectCustomAgents(
                [{ ...normal, enabled: false }],
                undefined,
                risk(true),
            ),
        ).toEqual([]);
    });
    it('lets an explicit command test a disabled agent without confirmed risk', () => {
        const disabled = { ...conditional, enabled: false };
        expect(
            selectCustomAgents([disabled], 'ledger-rules', {
                status: 'disabled',
            }),
        ).toEqual([disabled]);
        expect(
            customAgentRiskSkipReason(disabled, undefined, 'ledger-rules'),
        ).toBeUndefined();
    });
    it('makes file-based skip decisions using the same risk condition as dispatch', () => {
        const scoped = { ...conditional, scope: { include: ['package.json'] } };
        const review = { codeReviewConfig: { customAgents: [scoped] } };
        const ignored = [{ filename: 'package.json', status: 'modified' }];
        expect(
            ignoredFilesForCustomAgents(
                { ...review, riskAssessment: risk(false) },
                ignored,
            ),
        ).toEqual([]);
        expect(
            ignoredFilesForCustomAgents(
                { ...review, riskAssessment: risk(true) },
                ignored,
            ),
        ).toEqual(ignored);
        expect(
            ignoredFilesForCustomAgents(
                { ...review, onlyCustomAgent: 'ledger-rules' },
                ignored,
            ),
        ).toEqual(ignored);
    });
});

describe('customAgentSlug', () => {
    it.each([
        ['Ledger Rules', 'ledger-rules'],
        ['  API / Contracts v2 ', 'api-contracts-v2'],
        ['Revisão de Migrações', 'revisao-de-migracoes'],
        ['***', 'agent'],
    ])('%s → %s', (name, slug) => {
        expect(customAgentSlug(name)).toBe(slug);
    });
});

describe('filesInAgentScope', () => {
    const files = [
        { filename: 'src/ledger/post.ts' },
        { filename: 'src/ledger/post.spec.ts' },
        { filename: 'web/app.tsx' },
    ];

    it('reads a `!` include glob as an exclusion', () => {
        // Teams write negations next to their includes; matching any
        // pattern let `!` patterns add nothing and exclude nothing.
        const scoped = filesInAgentScope(
            agent({ scope: { include: ['src/**/*.ts', '!**/*.spec.ts'] } }),
            files,
        );
        expect(scoped.map((f) => f.filename)).toEqual(['src/ledger/post.ts']);
    });

    it('keeps a leading negative extglob as an include pattern', () => {
        const scoped = filesInAgentScope(
            agent({ scope: { include: ['!(test).ts'] } }),
            [
                { filename: 'post.ts' },
                { filename: 'test.ts' },
                { filename: 'README.md' },
            ],
        );
        expect(scoped.map((f) => f.filename)).toEqual(['post.ts']);
    });

    it('takes every file when the only include globs are negations', () => {
        const scoped = filesInAgentScope(
            agent({ scope: { include: ['!web/**'] } }),
            files,
        );
        expect(scoped.map((f) => f.filename)).toEqual([
            'src/ledger/post.ts',
            'src/ledger/post.spec.ts',
        ]);
    });

    it('matches Next.js route folders written literally', () => {
        const routes = [
            { filename: 'src/app/(shop)/[id]/page.tsx' },
            { filename: 'src/app/(shop)/cart/page.tsx' },
            { filename: 'src/app/about/page.tsx' },
        ];
        expect(
            filesInAgentScope(
                agent({ scope: { include: ['src/app/(shop)/[id]/**'] } }),
                routes,
            ).map((f) => f.filename),
        ).toEqual(['src/app/(shop)/[id]/page.tsx']);
        expect(
            filesInAgentScope(
                agent({ scope: { exclude: ['src/app/(shop)/**'] } }),
                routes,
            ).map((f) => f.filename),
        ).toEqual(['src/app/about/page.tsx']);
    });

    it('still reads brackets as a glob class when that matches', () => {
        const scoped = filesInAgentScope(
            agent({ scope: { include: ['src/[ab]/*.ts'] } }),
            [{ filename: 'src/a/x.ts' }, { filename: 'src/c/x.ts' }],
        );
        expect(scoped.map((f) => f.filename)).toEqual(['src/a/x.ts']);
    });

    it('takes every file when the agent lists no include glob', () => {
        expect(filesInAgentScope(agent(), files)).toHaveLength(3);
    });

    it('applies include, then exclude', () => {
        const scoped = filesInAgentScope(
            agent({
                scope: { include: ['src/**'], exclude: ['**/*.spec.ts'] },
            }),
            files,
        );
        expect(scoped.map((f) => f.filename)).toEqual(['src/ledger/post.ts']);
    });

    it('matches a glob saved with surrounding spaces', () => {
        const scoped = filesInAgentScope(
            agent({
                scope: { include: [' src/** '], exclude: [' **/*.spec.ts'] },
            }),
            files,
        );
        expect(scoped.map((f) => f.filename)).toEqual(['src/ledger/post.ts']);
    });

    it('ignores blank globs instead of matching nothing', () => {
        expect(
            filesInAgentScope(agent({ scope: { include: [' '] } }), files),
        ).toHaveLength(3);
    });
});

describe('namesFilesExplicitly', () => {
    it.each([
        ['package.json', true],
        ['apps/web/package.json', true],
        ['./package.json', true],
        ['**/Dockerfile', true],
        ['infra/**/*.tf', true],
        ['config/limits.json', true],
        ['src/[ab]/*.ts', true],
        ['src/app/(shop)/[id]/page.tsx', true],
        ['src/**', false],
        ['web/**', false],
        ['apps/web/*', false],
        ['packages/@ledger/ui/**', false],
        ['infra/**/*', false],
        ['./src/**/', false],
        ['**', false],
        ['**/*', false],
        ['*', false],
        ['./*', false],
        ['*.lock', false],
        ['**/*.ts', false],
        ['**/*.{ts,tsx}', false],
        ['Dockerfile.*', false],
        ['(shop)/**', false],
        ['!(test).ts', false],
        ['', false],
    ])('%j → %s', (glob, explicit) => {
        expect(namesFilesExplicitly(glob)).toBe(explicit);
    });
});

describe('ignoredFilesInAgentScope', () => {
    const ignored = [
        { filename: 'package.json' },
        { filename: 'apps/web/package.json' },
        { filename: 'infra/envs/prod/main.tf' },
        { filename: 'infra/envs/prod/notes.md' },
        { filename: 'src/prod/handler.ts' },
    ];
    const names = (include?: string[], exclude?: string[]) =>
        ignoredFilesInAgentScope(
            agent({ scope: { include, exclude } }),
            ignored,
        ).map((f) => f.filename);

    it('gives an agent the ignored file its glob names', () => {
        expect(names(['package.json'])).toEqual(['package.json']);
        expect(names(['**/package.json'])).toEqual([
            'package.json',
            'apps/web/package.json',
        ]);
    });

    it('reaches a file under an ignored directory through a glob that names it', () => {
        // `**/prod/**` is among the default ignore paths.
        expect(names(['infra/**/*.tf'])).toEqual(['infra/envs/prod/main.tf']);
    });

    it('gives nothing to a folder glob', () => {
        expect(names(['infra/**'])).toEqual([]);
        expect(names(['src/**', 'apps/web/*'])).toEqual([]);
    });

    it('never gives an agent a secret file, even one its glob names', () => {
        const secrets = [
            { filename: 'web/.env.production' },
            { filename: 'src/certs/server.pem' },
            { filename: 'src/config/master.key' },
            { filename: 'deploy/id_rsa' },
            { filename: 'android/release.KEYSTORE' },
            { filename: 'web/package-lock.json' },
        ];
        const named = (include: string[]) =>
            ignoredFilesInAgentScope(
                agent({ scope: { include } }),
                secrets,
            ).map((f) => f.filename);

        expect(named(['web/**', 'src/**'])).toEqual([]);
        expect(
            named([
                'web/.env.production',
                'src/certs/server.pem',
                'src/config/master.key',
                'deploy/id_rsa',
                'android/release.KEYSTORE',
                'web/package-lock.json',
            ]),
        ).toEqual(['web/package-lock.json']);
    });

    it('gives nothing to a broad glob or to an agent with no include glob', () => {
        expect(names(['**/*.ts', '**/*.json'])).toEqual([]);
        expect(names(['**/*', '*.tf'])).toEqual([]);
        expect(names()).toEqual([]);
    });

    it('takes only the files the explicit glob matches when broad ones sit beside it', () => {
        expect(names(['**/*.ts', 'package.json'])).toEqual(['package.json']);
    });

    it('still applies the excludes', () => {
        expect(names(['**/package.json'], ['apps/**'])).toEqual([
            'package.json',
        ]);
        expect(names(['**/package.json', '!package.json'])).toEqual([
            'apps/web/package.json',
        ]);
    });
});

describe('selectCustomAgents', () => {
    it('keeps the enabled agents', () => {
        const picked = selectCustomAgents([
            agent({ id: '1' }),
            agent({ id: '2', enabled: false }),
        ]);
        expect(picked.map((a) => a.id)).toEqual(['1']);
    });

    it('finds the requested agent by slug, enabled or not', () => {
        const picked = selectCustomAgents(
            [
                agent({ id: '1', enabled: false }),
                agent({ id: '2', name: 'Other' }),
            ],
            'ledger-rules',
        );
        expect(picked.map((a) => a.id)).toEqual(['1']);
    });

    it('runs only the first of two agents sharing a slug', () => {
        const twins = [
            agent({ id: '1', name: 'Ledger Rules' }),
            agent({ id: '2', name: 'ledger rules' }),
            agent({ id: '3', name: 'Other' }),
        ];
        expect(selectCustomAgents(twins).map((a) => a.id)).toEqual(['1', '3']);
        expect(
            selectCustomAgents(twins, 'ledger-rules').map((a) => a.id),
        ).toEqual(['1']);
    });

    it('runs nothing for an unknown slug', () => {
        expect(selectCustomAgents([agent()], 'nope')).toEqual([]);
    });
});

describe('parseCustomAgentCommand', () => {
    it.each([
        ['@kody -v ledger-rules', 'ledger-rules'],
        ['  @Kody -v Ledger-Rules  \nplease', 'ledger-rules'],
        ['@kody -v business-logic', undefined],
        ['@kody -v business-logic TASK-1', undefined],
        ['@kody review', undefined],
        ['@kody -v ledger rules', undefined],
        ['', undefined],
    ])('%j → %s', (text, slug) => {
        expect(parseCustomAgentCommand(text)).toBe(slug);
    });
});
