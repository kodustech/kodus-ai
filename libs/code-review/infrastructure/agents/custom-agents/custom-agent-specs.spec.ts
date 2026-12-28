/**
 * Specs linked by path pattern (#2921): what a save of one must state, how a
 * directory overrides one, and the limit per agent.
 * Fixture domain: an invented refunds service kept spec-driven.
 */
import { withDirectoryAgentLists } from '@libs/code-review/domain/custom-agents/directory-cascade';
import {
    CUSTOM_AGENT_LIMITS,
    knowledgeItemSchema,
    knowledgeSourceProblems,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';

const spec = (over: Record<string, unknown> = {}) => ({
    path: 'openspec/changes/**',
    kind: 'spec',
    linkedTo: [{ agentId: 'refunds' }],
    ...over,
});

describe('saving a spec pattern', () => {
    it('is a knowledge kind of its own', () => {
        expect(knowledgeItemSchema.safeParse(spec()).success).toBe(true);
        expect(CUSTOM_AGENT_LIMITS.maxSpecs).toBe(10);
    });

    it.each([
        'openspec/changes/**',
        'openspec/changes',
        'specs/*/spec.md',
        '.kiro/specs/**/requirements.md',
        'packages/@app/specs/**',
    ])('accepts %s', (path) => {
        expect(knowledgeSourceProblems([spec({ path })])).toEqual([]);
    });

    it.each([
        '**',
        '**/*.md',
        '*.md',
        '*/specs/**',
        '{specs,docs}/**',
        '!(src)/**',
    ])('refuses %s, which does not start with a folder', (path) => {
        expect(knowledgeSourceProblems([spec({ path })])).toEqual([
            `${path}: a spec pattern starts with a folder name, like openspec/changes/**`,
        ]);
    });

    it.each([
        '../specs/**',
        'specs/../../x/**',
        '/specs/**',
        '.git/**',
        'specs/.git/**',
    ])('refuses %s, which is not a path of the repository', (path) => {
        expect(knowledgeSourceProblems([spec({ path })])).toEqual([
            `${path}: a spec pattern is a path inside the reviewed repository`,
        ]);
    });

    it.each([
        ' /**',
        '\t/**/*.md',
        'openspec/changes/** ',
        '\u200b/**',
        '\ufeff**',
        'openspec/\u200bchanges/**',
    ])(
        'refuses %j, whose spaces or invisible characters would hide what it matches',
        (path) => {
            expect(knowledgeSourceProblems([spec({ path })])).toEqual([
                `${JSON.stringify(path)}: a spec pattern has no spaces around it and no invisible characters`,
            ]);
        },
    );

    it('refuses a spec of another repository: specs are read from the pull request', () => {
        expect(
            knowledgeSourceProblems([
                spec({ repository: 'acme/contracts' }),
                spec({
                    path: 'specs/**',
                    repository: 'acme/contracts',
                    ref: 'main',
                }),
            ]),
        ).toEqual([
            'acme/contracts:openspec/changes/** is a spec of another repository; a spec is read from the pull request, so link a pattern of the reviewed repository',
            'acme/contracts:specs/** is a spec of another repository; a spec is read from the pull request, so link a pattern of the reviewed repository',
        ]);
    });

    it('refuses a spec linked to the main review, and only that', () => {
        expect(
            knowledgeSourceProblems([
                spec({ linkedTo: ['main-review'] }),
                spec({
                    path: 'specs/**',
                    linkedTo: [{ agentId: 'refunds' }, 'main-review'],
                }),
            ]),
        ).toEqual([
            'openspec/changes/** is a spec, which only custom agents follow; unlink it from the main review',
            'specs/** is a spec, which only custom agents follow; unlink it from the main review',
        ]);
    });

    it('refuses the same spec twice, but not a doc of the same path', () => {
        expect(
            knowledgeSourceProblems([
                spec(),
                spec(),
                { ...spec(), kind: 'doc' },
            ]),
        ).toEqual(['openspec/changes/** is listed twice']);
    });
});

describe('a directory overriding a spec', () => {
    it('replaces the inherited spec of the same path, and never a doc of that path', () => {
        const doc = {
            path: 'openspec/changes',
            kind: 'doc',
            linkedTo: [{ agentId: 'refunds' }],
        };
        const inherited = [doc, spec({ path: 'openspec/changes' })];
        const directory = [spec({ path: 'openspec/changes', linkedTo: [] })];

        const result = withDirectoryAgentLists(
            {},
            { knowledge: inherited },
            { knowledge: directory },
        ) as { knowledge: unknown[] };

        expect(result.knowledge).toEqual([doc, directory[0]]);
    });
});
