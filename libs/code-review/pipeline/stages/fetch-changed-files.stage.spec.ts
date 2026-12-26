import { Test, TestingModule } from '@nestjs/testing';
import { FetchChangedFilesStage } from './fetch-changed-files.stage';
import { PULL_REQUEST_MANAGER_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { AutomationMessage } from '@libs/automation/domain/automation/enum/automation-status';
import { PipelineReasons } from '@libs/core/infrastructure/pipeline/constants/pipeline-reasons.const';
import { StageMessageHelper } from '@libs/core/infrastructure/pipeline/utils/stage-message.helper';
import { buildUserPrompt } from '@libs/code-review/infrastructure/agents/prompts/prompt-builder';
import { KodyRulesScope } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { SkipReason } from '../constants/skip-reason';

describe('FetchChangedFilesStage', () => {
    let stage: FetchChangedFilesStage;
    let mockPullRequestManagerService: any;
    let context: CodeReviewPipelineContext;

    beforeEach(async () => {
        mockPullRequestManagerService = {
            getChangedFilesMetadata: jest.fn(),
            enrichFilesWithContent: jest.fn(),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                FetchChangedFilesStage,
                {
                    provide: PULL_REQUEST_MANAGER_SERVICE_TOKEN,
                    useValue: mockPullRequestManagerService,
                },
            ],
        }).compile();

        stage = module.get<FetchChangedFilesStage>(FetchChangedFilesStage);

        context = {
            pullRequest: { number: 1 } as any,
            repository: { id: 'repo-1', name: 'repo' } as any,
            organizationAndTeamData: {} as any,
            codeReviewConfig: { ignorePaths: [] },
            pipelineMetadata: {},
        } as CodeReviewPipelineContext;
    });

    it('should skip if no files changed (using PipelineReasons)', async () => {
        // Mock no files
        mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
            [],
        );

        const result = await stage.execute(context);

        expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);

        const expectedMessage = StageMessageHelper.skippedWithReason(
            PipelineReasons.FILES.NO_CHANGES,
        );

        expect(result.statusInfo.message).toBe(expectedMessage);
        expect(result.statusInfo.reasonKey).toBe(SkipReason.NO_FILES_CHANGED);
    });

    it('skips when the provider returns null instead of a list', async () => {
        mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
            null,
        );

        const result = await stage.execute(context);

        expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);
    });

    it('should skip if all files are ignored (using PipelineReasons)', async () => {
        context.codeReviewConfig.ignorePaths = ['**/*.js'];
        const files = [{ filename: 'file.js' }];

        mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
            files,
        );

        const result = await stage.execute(context);

        expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);

        const expectedMessage = StageMessageHelper.skippedWithReason(
            PipelineReasons.FILES.ALL_IGNORED,
            'Ignored: file.js',
        );

        expect(result.statusInfo.message).toBe(expectedMessage);
        expect(result.statusInfo.reasonKey).toBe(SkipReason.ALL_FILES_IGNORED);
        expect(result.ignoredFiles).toEqual(['file.js']);
        // No file content is fetched for a PR it will not review.
        expect(
            mockPullRequestManagerService.enrichFilesWithContent,
        ).not.toHaveBeenCalled();
    });

    it('should populate ignoredFiles and proceed if some files are valid', async () => {
        context.codeReviewConfig.ignorePaths = ['**/*.js'];
        const files = [
            { filename: 'file.js' },
            { filename: 'file.ts', patch: 'some patch', status: 'modified' },
        ];

        mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
            files,
        );
        mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue([
            { filename: 'file.ts', patch: 'some patch', status: 'modified' },
        ]);

        const result = await stage.execute(context);

        expect(result.ignoredFiles).toEqual(['file.js']);
        expect(result.changedFiles).toHaveLength(1);
        expect(result.changedFiles[0].filename).toBe('file.ts');
    });

    it('should ignore lastAnalyzedCommit when forceFullRerun is enabled', async () => {
        context.lastExecution = { lastAnalyzedCommit: 'sha-prev' };
        context.pipelineMetadata = { forceFullRerun: true } as any;

        mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
            [],
        );

        await stage.execute(context);

        expect(
            mockPullRequestManagerService.getChangedFilesMetadata,
        ).toHaveBeenCalledWith(
            context.organizationAndTeamData,
            context.repository,
            context.pullRequest,
            undefined,
            undefined,
        );
    });

    it('passes lastAnalyzedCommit as the base of an incremental fetch', async () => {
        context.lastExecution = {
            lastAnalyzedCommit: 'sha-prev',
            reviewedBaseBranch: 'develop',
            reviewedBaseSha: 'base-at-review',
        };

        mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
            [],
        );

        await stage.execute(context);

        expect(
            mockPullRequestManagerService.getChangedFilesMetadata,
        ).toHaveBeenCalledWith(
            context.organizationAndTeamData,
            context.repository,
            context.pullRequest,
            'sha-prev',
            { branch: 'develop', sha: 'base-at-review' },
        );
    });

    it('supplies previous-round filenames for PR rules without loading their patches into the review', async () => {
        context.lastExecution = { lastAnalyzedCommit: 'sha-prev' };
        context.codeReviewConfig.kodyRules = [
            { scope: KodyRulesScope.PULL_REQUEST },
        ];
        const recent = {
            filename: 'web/page.ts',
            status: 'modified',
            patch: '',
        };
        mockPullRequestManagerService.getChangedFilesMetadata
            .mockResolvedValueOnce([recent])
            .mockResolvedValueOnce([{ filename: 'api/controller.ts' }, recent]);
        mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue([
            recent,
        ]);

        const result = await stage.execute(context);

        expect(result.prFilePaths).toEqual([
            'api/controller.ts',
            'web/page.ts',
        ]);
        expect(result.changedFiles.map(({ filename }) => filename)).toEqual([
            'web/page.ts',
        ]);
        expect(
            mockPullRequestManagerService.enrichFilesWithContent,
        ).toHaveBeenCalledTimes(1);
    });

    describe('a custom agent with a spec (#2921)', () => {
        const SPEC = 'openspec/changes/add-refunds/specs/refunds/spec.md';
        const withSpec = () => {
            context.codeReviewConfig.customAgents = [
                { id: 'refunds', name: 'Refunds', enabled: true } as any,
            ];
            context.codeReviewConfig.knowledge = [
                {
                    path: 'openspec/changes/**',
                    kind: 'spec',
                    linkedTo: [{ agentId: 'refunds' }],
                },
            ];
        };
        const code = {
            filename: 'src/refunds/refunds.ts',
            status: 'modified',
            patch: '',
        };

        it('lists every file of the pull request, earlier rounds included, without touching the PR-rule listing', async () => {
            withSpec();
            context.lastExecution = { lastAnalyzedCommit: 'sha-prev' };
            mockPullRequestManagerService.getChangedFilesMetadata
                .mockResolvedValueOnce([code])
                .mockResolvedValueOnce([{ filename: SPEC }, code]);
            mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
                [code],
            );

            const result = await stage.execute(context);

            expect(result.specPullRequestFiles).toEqual([SPEC, code.filename]);
            expect(result.prFilePaths).toBeUndefined();
        });

        it('takes the files of a first round, ignored ones included, without a second listing', async () => {
            withSpec();
            context.codeReviewConfig.ignorePaths = ['openspec/**'];
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                [{ filename: SPEC, status: 'added', patch: '' }, code],
            );
            mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
                [code],
            );

            const result = await stage.execute(context);

            expect(result.specPullRequestFiles).toEqual([SPEC, code.filename]);
            expect(
                mockPullRequestManagerService.getChangedFilesMetadata,
            ).toHaveBeenCalledTimes(1);
        });

        it("falls back to this round's files when the full listing fails", async () => {
            withSpec();
            context.lastExecution = { lastAnalyzedCommit: 'sha-prev' };
            mockPullRequestManagerService.getChangedFilesMetadata
                .mockResolvedValueOnce([code])
                .mockRejectedValueOnce(new Error('rate limited'));
            mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
                [code],
            );

            const result = await stage.execute(context);

            expect(result.specPullRequestFiles).toEqual([code.filename]);
        });

        it('lists nothing more without a spec linked to an agent', async () => {
            context.codeReviewConfig.customAgents = [
                { id: 'refunds', name: 'Refunds', enabled: true } as any,
            ];
            context.codeReviewConfig.knowledge = [
                {
                    path: 'openspec/changes/**',
                    kind: 'spec',
                    linkedTo: [{ agentId: 'someone-else' }],
                },
            ];
            context.lastExecution = { lastAnalyzedCommit: 'sha-prev' };
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                [code],
            );
            mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
                [code],
            );

            const result = await stage.execute(context);

            expect(result.specPullRequestFiles).toBeUndefined();
            expect(
                mockPullRequestManagerService.getChangedFilesMetadata,
            ).toHaveBeenCalledTimes(1);
        });
    });

    it('reuses preliminaryFiles from the context instead of fetching', async () => {
        const files = [{ filename: 'src/a.ts', status: 'modified', patch: '' }];
        context.preliminaryFiles = files as any;
        mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
            files,
        );

        const result = await stage.execute(context);

        expect(
            mockPullRequestManagerService.getChangedFilesMetadata,
        ).not.toHaveBeenCalled();
        expect(result.changedFiles).toHaveLength(1);
    });

    it('skips when there is no config in the context', async () => {
        context.codeReviewConfig = undefined;

        const result = await stage.execute(context);

        expect(result.statusInfo).toEqual({
            status: AutomationStatus.SKIPPED,
            message: AutomationMessage.NO_CONFIG_IN_CONTEXT,
        });
    });

    it('computes the PR stats from the files it will review', async () => {
        const files = [
            {
                filename: 'a.ts',
                status: 'modified',
                additions: 10,
                deletions: 3,
                patch: '',
            },
            { filename: 'b.ts', status: 'added', additions: 50, patch: '' },
            {
                filename: 'c.ts',
                status: 'modified',
                additions: 5,
                deletions: 20,
                patch: '',
            },
        ];
        mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
            files,
        );
        mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
            files,
        );

        const result = await stage.execute(context);

        expect(result.pullRequest.stats).toEqual({
            total_additions: 65,
            total_deletions: 23,
            total_files: 3,
            total_lines_changed: 88,
        });
    });

    it('reviews a PR right at the 2000-file ceiling (the legacy 350 ceiling is gone)', async () => {
        const files = Array.from({ length: 2000 }, (_, i) => ({
            filename: `file${i}.ts`,
            status: 'modified',
            additions: 1,
            patch: '',
        }));
        mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
            files,
        );
        mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
            files,
        );

        const result = await stage.execute(context);

        expect(result.statusInfo).toBeUndefined();
        expect(result.changedFiles).toHaveLength(2000);
    });

    describe('a PR far above the ceiling (2026-11-23: 8,319 files held the event loop 22s)', () => {
        const bigPr = (count: number) =>
            Array.from({ length: count }, (_, i) => ({
                filename:
                    i % 3 === 0 ? `assets/img${i}.png` : `src/mod${i}/f${i}.ts`,
                status: i % 7 === 0 ? 'removed' : 'modified',
                additions: 1,
                patch: '',
            }));

        it('lets other work run while it matches ignorePaths', async () => {
            context.codeReviewConfig.ignorePaths = ['**/*.png'];
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                bigPr(8319),
            );
            let otherWorkRan = false;
            setImmediate(() => {
                otherWorkRan = true;
            });
            // Without a yield the whole split runs in microtasks, before
            // any setImmediate callback.
            let ranBeforeSkip = false;
            const warn = jest
                .spyOn((stage as any).logger, 'warn')
                .mockImplementation(() => {
                    ranBeforeSkip = otherWorkRan;
                });

            const result = await stage.execute(context);

            expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);
            expect(result.statusInfo.message).toContain('Limit: 2000');
            expect(result.statusInfo.reasonKey).toBe(SkipReason.TOO_MANY_FILES);
            expect(ranBeforeSkip).toBe(true);
            warn.mockRestore();
        });

        it('yields once every 500 files', async () => {
            const spy = jest.spyOn(global, 'setImmediate');
            try {
                await (stage as any).splitIgnoredFiles(bigPr(1500), [
                    '**/*.png',
                ]);
                // At files 500 and 1,000.
                expect(spy).toHaveBeenCalledTimes(2);
            } finally {
                spy.mockRestore();
            }
        });

        it('splits reviewed and ignored files as before, in order', async () => {
            context.codeReviewConfig.ignorePaths = ['**/*.png'];
            const files = bigPr(1500);
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                files,
            );
            mockPullRequestManagerService.enrichFilesWithContent.mockImplementation(
                async (_o, _r, _p, kept) => kept,
            );

            const result = await stage.execute(context);

            const isIgnored = (f: { filename: string; status: string }) =>
                f.status === 'removed' || f.filename.endsWith('.png');
            expect(result.changedFiles.map((f) => f.filename)).toEqual(
                files.filter((f) => !isIgnored(f)).map((f) => f.filename),
            );
            expect(result.ignoredFiles).toEqual(
                files.filter(isIgnored).map((f) => f.filename),
            );
        });
    });

    it('keeps files with no patch or a patch it cannot number, instead of failing the stage', async () => {
        const binary = { filename: 'binary.png', status: 'added' };
        const files = [
            binary,
            {
                filename: 'malformed.ts',
                status: 'modified',
                patch: 'this is not a valid patch format',
            },
        ];
        mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
            files,
        );
        mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
            files,
        );

        const result = await stage.execute(context);

        expect(result.changedFiles.map((f) => f.filename)).toEqual([
            'binary.png',
            'malformed.ts',
        ]);
        expect(result.changedFiles[0]).toEqual(binary);
    });

    describe('trailing deletion hunks reach the prompt (#3176)', () => {
        const addHunk = [
            '@@ -1,3 +1,4 @@',
            ' import logging',
            '+import os',
            ' logger = logging.getLogger(__name__)',
            ' ',
        ];
        const delHunk = [
            '@@ -40,4 +41,3 @@ def charge(order):',
            '     except PaymentFailed:',
            '         logger.exception("Payment failed")',
            '-        raise',
            ' ',
        ];
        const files = [
            {
                filename: 'add_then_del.py',
                status: 'modified',
                patch: [...addHunk, ...delHunk].join('\n'),
            },
            {
                filename: 'del_then_add.py',
                status: 'modified',
                patch: [...delHunk, ...addHunk].join('\n'),
            },
            {
                filename: 'del_only.py',
                status: 'modified',
                patch: delHunk.join('\n'),
            },
        ];

        it('puts the added line and the removed line of each file in the user prompt, in source order', async () => {
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                files,
            );
            mockPullRequestManagerService.enrichFilesWithContent.mockImplementation(
                async (_o, _r, _p, kept) => kept,
            );

            const result = await stage.execute(context);
            const prompt = buildUserPrompt(
                {
                    remoteCommands: {},
                    changedFiles: result.changedFiles,
                    languageResultPrompt: 'en-US',
                    prNumber: 1,
                } as any,
                {
                    identity: {
                        name: 'bug-agent',
                        description: 'x',
                        goal: 'x',
                        expertise: [],
                    },
                    categoryPrompt: '<Category>bugs</Category>',
                    categoryLabel: 'bug',
                    allowedLabels: ['bug'],
                    supportsMixed: false,
                } as any,
            );

            const section = (name: string, next?: string) =>
                prompt.slice(
                    prompt.indexOf(`### ${name}`),
                    next ? prompt.indexOf(`### ${next}`) : undefined,
                );
            const addFirst = section('add_then_del.py', 'del_then_add.py');
            expect(addFirst.indexOf('+import os')).toBeGreaterThan(-1);
            expect(addFirst.indexOf('-        raise')).toBeGreaterThan(
                addFirst.indexOf('+import os'),
            );
            const delFirst = section('del_then_add.py', 'del_only.py');
            expect(delFirst.indexOf('-        raise')).toBeGreaterThan(-1);
            expect(delFirst.indexOf('+import os')).toBeGreaterThan(
                delFirst.indexOf('-        raise'),
            );
            expect(result.changedFiles[2].patchWithLinesStr).toBe(
                [
                    "## file: 'del_only.py'",
                    '@@ -40,4 +41,3 @@ def charge(order):',
                    '    41      except PaymentFailed:',
                    '    42          logger.exception("Payment failed")',
                    '       -        raise',
                    '    43  ',
                ].join('\n'),
            );
            expect(section('del_only.py')).toContain(
                result.changedFiles[2].patchWithLinesStr,
            );
        });
    });

    describe('a patch longer than the line limit (#2206)', () => {
        const bigPatch = [
            '@@ -0,0 +1,50005 @@',
            ...Array.from({ length: 50005 }, (_, i) => `+row ${i}`),
        ].join('\n');
        const smallFile = {
            filename: 'src/small.ts',
            status: 'modified',
            patch: '@@ -1,1 +1,2 @@\n a\n+b',
        };

        it('notes the cut in the diff and records DIFF_TRUNCATED naming the file', async () => {
            const files = [
                { filename: 'data/big.sql', status: 'added', patch: bigPatch },
                smallFile,
            ];
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                files,
            );
            mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
                files,
            );

            const result = await stage.execute(context);

            const [big, small] = result.changedFiles;
            expect(big.patchWithLinesStr).toMatch(
                /\n\.\.\. \(diff truncated: first 50000 of 50006 lines shown;[^\n]*\)$/,
            );
            expect(small.patchWithLinesStr).not.toContain('diff truncated');
            expect(result.reviewWarnings).toEqual([
                expect.objectContaining({
                    kind: 'DIFF_TRUNCATED',
                    reason: 'patch_line_limit',
                    detail: '1 file diff(s) cut at 50000 lines, the rest was not reviewed: data/big.sql',
                }),
            ]);
        });

        it('neither notes nor records a cut for a patch right at the limit that ends in a newline', async () => {
            const atLimit = `${[
                '@@ -0,0 +1,49999 @@',
                ...Array.from({ length: 49999 }, (_, i) => `+row ${i}`),
            ].join('\n')}\n`;
            const files = [
                {
                    filename: 'data/at-limit.sql',
                    status: 'added',
                    patch: atLimit,
                },
                smallFile,
            ];
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                files,
            );
            mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
                files,
            );

            const result = await stage.execute(context);

            expect(result.changedFiles[0].patchWithLinesStr).not.toContain(
                'diff truncated',
            );
            expect(result.reviewWarnings ?? []).toEqual([]);
        });

        it('records the cut of an ignored file a custom agent names', async () => {
            const files = [
                { filename: 'data/big.sql', status: 'added', patch: bigPatch },
                {
                    filename: 'data/seed.sql',
                    status: 'added',
                    patch: bigPatch,
                },
                smallFile,
            ];
            context.codeReviewConfig.ignorePaths = ['data/**'];
            context.codeReviewConfig.customAgents = [
                {
                    id: 'agent-1',
                    name: 'Seeds',
                    enabled: true,
                    instructions: 'Check the seed.',
                    scope: { include: ['data/seed.sql'] },
                },
            ] as any;
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                files,
            );
            mockPullRequestManagerService.enrichFilesWithContent.mockImplementation(
                async (_o: any, _r: any, _p: any, list: any[]) => list,
            );

            const result = await stage.execute(context);

            const seed = result.ignoredFileChanges.find(
                (f) => f.filename === 'data/seed.sql',
            );
            expect(seed.patchWithLinesStr).toContain('diff truncated');
            expect(result.reviewWarnings).toEqual([
                expect.objectContaining({
                    kind: 'DIFF_TRUNCATED',
                    reason: 'patch_line_limit',
                    detail: '1 file diff(s) cut at 50000 lines, the rest was not reviewed: data/seed.sql',
                }),
            ]);
        });

        it('records no warning when every patch fits', async () => {
            const files = [smallFile];
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                files,
            );
            mockPullRequestManagerService.enrichFilesWithContent.mockResolvedValue(
                files,
            );

            const result = await stage.execute(context);

            expect(result.reviewWarnings).toBeUndefined();
        });
    });

    describe('ignored files a custom agent names (#2172)', () => {
        const PATCH =
            '@@ -1,2 +1,2 @@\n {\n-  "name": "hive"\n+  "name": "apiary"';
        const files = [
            { filename: 'src/hive.ts', status: 'modified', patch: PATCH },
            { filename: 'package.json', status: 'modified', patch: PATCH },
            {
                filename: 'infra/prod/main.tf',
                status: 'modified',
                patch: PATCH,
            },
            { filename: 'old.json', status: 'removed', patch: PATCH },
        ];
        const agent = (include: string[]) => ({
            id: 'agent-1',
            name: 'Manifest',
            enabled: true,
            instructions: 'Check the manifest.',
            scope: { include },
        });
        const withContent = async (_o: any, _r: any, _p: any, list: any[]) =>
            list.map((f) => ({
                ...f,
                fileContent: `content of ${f.filename}`,
            }));

        beforeEach(() => {
            context.codeReviewConfig.ignorePaths = [
                'package.json',
                '**/prod/**',
            ];
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                files,
            );
            mockPullRequestManagerService.enrichFilesWithContent.mockImplementation(
                withContent,
            );
        });

        it('fetches content and line numbers for the ignored file an agent names', async () => {
            context.codeReviewConfig.customAgents = [
                agent(['src/**', 'package.json']),
            ] as any;

            const result = await stage.execute(context);

            const fetched =
                mockPullRequestManagerService.enrichFilesWithContent.mock.calls.map(
                    (call: any[]) => call[3].map((f: any) => f.filename),
                );
            expect(fetched).toEqual([['src/hive.ts'], ['package.json']]);
            expect(result.changedFiles.map((f) => f.filename)).toEqual([
                'src/hive.ts',
            ]);
            expect(result.changedFiles[0]).toMatchObject({
                fileContent: 'content of src/hive.ts',
                patchWithLinesStr: expect.stringContaining('apiary'),
            });
            const byName = new Map(
                result.ignoredFileChanges.map((f) => [f.filename, f]),
            );
            expect([...byName.keys()]).toEqual([
                'package.json',
                'infra/prod/main.tf',
            ]);
            expect(byName.get('package.json')).toMatchObject({
                fileContent: 'content of package.json',
                patchWithLinesStr: expect.stringContaining('apiary'),
            });
            expect(byName.get('infra/prod/main.tf')).toEqual(files[2]);
        });

        it('fetches nothing more without a custom agent or for a broad glob', async () => {
            for (const customAgents of [undefined, [agent(['**/*'])]]) {
                mockPullRequestManagerService.enrichFilesWithContent.mockClear();
                const result = await stage.execute({
                    ...context,
                    codeReviewConfig: {
                        ...context.codeReviewConfig,
                        customAgents: customAgents as any,
                    },
                });

                expect(
                    mockPullRequestManagerService.enrichFilesWithContent,
                ).toHaveBeenCalledTimes(1);
                expect(result.ignoredFileChanges).toEqual([files[1], files[2]]);
            }
        });

        it('reviews a PR whose changed files are all ignored when an agent names one', async () => {
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                files.slice(1),
            );
            context.codeReviewConfig.customAgents = [
                agent(['package.json']),
            ] as any;

            const result = await stage.execute(context);

            expect(result.statusInfo).toBeUndefined();
            expect(result.changedFiles).toEqual([]);
            expect(
                result.ignoredFileChanges.find(
                    (f) => f.filename === 'package.json',
                ),
            ).toMatchObject({ fileContent: 'content of package.json' });
        });

        it('still skips an all-ignored PR no agent names a file of', async () => {
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                files.slice(1),
            );
            for (const customAgents of [undefined, [agent(['**/*.json'])]]) {
                const result = await stage.execute({
                    ...context,
                    codeReviewConfig: {
                        ...context.codeReviewConfig,
                        customAgents: customAgents as any,
                    },
                });

                expect(result.statusInfo).toMatchObject({
                    status: AutomationStatus.SKIPPED,
                    message: expect.stringContaining('package.json'),
                });
            }
        });

        it('counts the ignored files an agent names toward the file ceiling', async () => {
            const reviewed = Array.from({ length: 1999 }, (_, i) => ({
                filename: `src/file-${i}.ts`,
                status: 'modified',
                patch: PATCH,
            }));
            mockPullRequestManagerService.getChangedFilesMetadata.mockResolvedValue(
                [...reviewed, ...files.slice(1)],
            );
            context.codeReviewConfig.customAgents = [
                agent(['package.json', 'infra/**/*.tf']),
            ] as any;

            const result = await stage.execute(context);

            expect(result.statusInfo).toEqual({
                status: AutomationStatus.SKIPPED,
                message: StageMessageHelper.skippedWithReason(
                    PipelineReasons.FILES.TOO_MANY,
                    'Count: 2001, Limit: 2000',
                ),
                reasonKey: SkipReason.TOO_MANY_FILES,
            });
            expect(
                mockPullRequestManagerService.enrichFilesWithContent,
            ).not.toHaveBeenCalled();
        });
    });
});
