import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { MessageTemplateProcessor } from './messageTemplateProcessor.service';

describe('MessageTemplateProcessor', () => {
    let processor: MessageTemplateProcessor;

    beforeEach(() => {
        processor = new MessageTemplateProcessor();
    });

    describe('processTemplate', () => {
        it('returns the template unchanged when there are no placeholders', async () => {
            const result = await processor.processTemplate(
                'Olá! Bem-vindo ao seu PR review.',
                {},
            );
            expect(result).toBe('Olá! Bem-vindo ao seu PR review.');
        });

        it('preserves arbitrary user content with a recognized placeholder appended', async () => {
            const result = await processor.processTemplate(
                'Custom intro line.\n\n@changedFiles',
                {
                    changedFiles: [
                        {
                            filename: 'src/foo.ts',
                            blob_url:
                                'https://github.com/x/y/blob/main/src/foo.ts',
                            status: 'modified',
                            additions: 10,
                            deletions: 2,
                            changes: 12,
                        } as any,
                    ],
                    language: 'en-US',
                },
            );
            expect(result.startsWith('Custom intro line.\n\n')).toBe(true);
            expect(result).toContain('src/foo.ts');
            expect(result).toContain('<details>');
            expect(result).not.toContain('@changedFiles');
        });

        it('leaves unknown placeholders untouched (no handler = no replacement)', async () => {
            const result = await processor.processTemplate(
                'Hi @notARealPlaceholder bye',
                {},
            );
            expect(result).toBe('Hi @notARealPlaceholder bye');
        });

        it('handles multiple distinct placeholders in the same template', async () => {
            const changedFiles = [
                {
                    filename: 'a.ts',
                    blob_url: 'https://x/a.ts',
                    status: 'modified',
                    additions: 5,
                    deletions: 1,
                    changes: 6,
                } as any,
                {
                    filename: 'b.ts',
                    blob_url: 'https://x/b.ts',
                    status: 'added',
                    additions: 20,
                    deletions: 0,
                    changes: 20,
                } as any,
            ];
            const result = await processor.processTemplate(
                '@changedFiles\n\n@changeSummary',
                { changedFiles, language: 'en-US' },
            );
            expect(result).toContain('a.ts');
            expect(result).toContain('b.ts');
            // Summary block contains totals
            expect(result).toContain('25'); // total additions = 5 + 20
            expect(result).toContain('1'); // total deletions = 1 + 0
        });

        // GitLab and Forgejo send no link for a file, Azure Repos and
        // Bitbucket send null: the name must not become a link to nowhere.
        it.each([
            ['no link', undefined],
            ['a null link', null],
            ['an empty link', ''],
        ])(
            'names a file the host gave %s for, without linking it',
            async (_name, blob_url) => {
                const result = await processor.processTemplate(
                    '@changedFiles',
                    {
                        changedFiles: [
                            {
                                filename: 'docs/guide.md',
                                blob_url,
                                status: 'modified',
                                additions: 3,
                                deletions: 1,
                                changes: 4,
                            } as any,
                        ],
                        language: 'en-US',
                    },
                );

                expect(result).toContain(
                    '| docs/guide.md | modified | 3 | 1 | 4 |',
                );
                expect(result).not.toContain('](');
            },
        );

        it('links a file to the page the host gave for it', async () => {
            const result = await processor.processTemplate('@changedFiles', {
                changedFiles: [
                    {
                        filename: 'docs/guide.md',
                        blob_url:
                            'https://github.com/acme/api/blob/abc/docs/guide.md',
                        status: 'modified',
                        additions: 3,
                        deletions: 1,
                        changes: 4,
                    } as any,
                ],
                language: 'en-US',
            });

            expect(result).toContain(
                '| [docs/guide.md](https://github.com/acme/api/blob/abc/docs/guide.md) | modified | 3 | 1 | 4 |',
            );
        });

        it('returns empty content from @changedFiles when there are no files', async () => {
            const result = await processor.processTemplate(
                'Body @changedFiles tail',
                { changedFiles: [], language: 'en-US' },
            );
            // @changedFiles replaced by empty string
            expect(result).toBe('Body  tail');
        });

        it('processes the same placeholder repeatedly only once (regex matchAll captures all)', async () => {
            // The current implementation replaces every match of the same placeholder
            // with the same content. This guards against accidental "replace once" change.
            const result = await processor.processTemplate(
                '@changedFiles AND @changedFiles',
                {
                    changedFiles: [
                        {
                            filename: 'only.ts',
                            blob_url: 'u',
                            status: 'modified',
                            additions: 1,
                            deletions: 0,
                            changes: 1,
                        } as any,
                    ],
                    language: 'en-US',
                },
            );
            const occurrences = (result.match(/only\.ts/g) || []).length;
            expect(occurrences).toBe(2);
            expect(result).not.toContain('@changedFiles');
        });
    });

    describe('@changedFiles size budget', () => {
        const GITHUB_LIMIT = 65_536;
        const filesOf = (count: number) =>
            Array.from({ length: count }, (_, i) => {
                const filename = `packages/example/src/module/file-${i}.ts`;
                return {
                    filename,
                    blob_url: `https://github.com/acme/example/blob/${'a'.repeat(40)}/${encodeURIComponent(filename)}`,
                    status: 'modified',
                    additions: 10,
                    deletions: 2,
                    changes: 12,
                } as any;
            });
        const render = (template: string, count: number, over = {}) =>
            processor.processTemplate(template, {
                changedFiles: filesOf(count),
                language: 'en-US',
                platformType: PlatformType.GITHUB,
                ...over,
            });
        /** Per table: the files it lists, and how many it says it left out. */
        const tables = (body: string) =>
            [...body.matchAll(/<details>.*?<\/details>/gs)]
                .map(([table]) => ({
                    files: [...table.matchAll(/file-(\d+)\.ts\]/g)].map(
                        ([, i]) => Number(i),
                    ),
                    omitted: Number(table.match(/\| … \+(\d+) \|/)?.[1] ?? 0),
                }))
                .filter(({ files }) => files.length);
        const firstFiles = (count: number) =>
            Array.from({ length: count }, (_, i) => i);

        it('keeps the start comment of a 2,000-file PR under the GitHub limit', async () => {
            const body = await render('@changedFiles\n\n@changeSummary', 2000);

            expect(body.length).toBeLessThan(GITHUB_LIMIT);
            // Whole rows only, and the rest is counted.
            expect(tables(body)).toEqual([
                { files: firstFiles(249), omitted: 1751 },
            ]);
            // The totals still cover every file.
            expect(body.slice(body.lastIndexOf('<details>'))).toBe(
                [
                    '<details>',
                    '<summary>📊 Summary of Changes</summary>',
                    '',
                    '- **Total Files**: 2000',
                    '- **Total Lines Added**: 20000',
                    '- **Total Lines Removed**: 4000',
                    '- **Total Changes**: 24000',
                    '</details>',
                ].join('\n'),
            );
        });

        it('lists every file when the table fits', async () => {
            const body = await render('@changedFiles', 100);

            expect(tables(body)).toEqual([
                { files: firstFiles(100), omitted: 0 },
            ]);
        });

        it('leaves room for @agentPrompt in the same comment', async () => {
            const body = await render('@changedFiles\n\n@agentPrompt', 2000, {
                lineComments: Array.from({ length: 80 }, (_, i) => ({
                    comment: {
                        path: `src/${i}.ts`,
                        line: i + 1,
                        suggestion: { llmPrompt: 'x'.repeat(2_000) },
                    },
                })),
            });

            expect(body.length).toBeLessThan(GITHUB_LIMIT);
            expect(tables(body)).toEqual([
                { files: firstFiles(50), omitted: 1950 },
            ]);
            // Whole prompts only, the first ones.
            expect(body.match(/x{6,}/g)).toEqual(
                Array(23).fill('x'.repeat(2_000)),
            );
        });

        it('splits the budget when the template repeats the table', async () => {
            const body = await render('@changedFiles\n\n@changedFiles', 2000);

            expect(body.length).toBeLessThan(GITHUB_LIMIT);
            const half = { files: firstFiles(125), omitted: 1875 };
            expect(tables(body)).toEqual([half, half]);
        });
    });

    describe('@changedFiles names', () => {
        const row = async (
            filename: string,
            blob_url: string | null = null,
            platformType = PlatformType.GITHUB,
        ) => {
            const body = await processor.processTemplate('@changedFiles', {
                changedFiles: [
                    {
                        filename,
                        blob_url,
                        status: 'added',
                        additions: 1,
                        deletions: 0,
                        changes: 1,
                    } as any,
                ],
                language: 'en-US',
                platformType,
            });
            return body
                .split('\n')
                .find((line) => line.endsWith('| added | 1 | 0 | 1 |'))
                ?.replace(/^\| (.*) \| added \| 1 \| 0 \| 1 \|$/, '$1');
        };
        const url = 'https://github.com/x/y/blob/main/f';

        it.each([
            'src/user_service/my-file.spec.ts',
            'app/(group)/page.tsx',
            'docs/Read me & more.md',
            'assets/icon@2x.png',
            'routes/$id.tsx',
        ])('leaves %s as it is, linked or not', async (name) => {
            expect(await row(name)).toBe(name);
            expect(await row(name, url)).toBe(`[${name}](${url})`);
        });

        it.each([
            ['a|b.ts', 'a&#124;b.ts'],
            ['`a`.ts', '&#96;a&#96;.ts'],
            ['app/[id].tsx', 'app/&#91;id&#93;.tsx'],
            ['x](//evil).ts', 'x&#93;(//evil).ts'],
            ['<b>*a*~.ts', '&#60;b&#62;&#42;a&#42;&#126;.ts'],
            ['a/__tests__/b.ts', 'a/&#95;&#95;tests&#95;&#95;/b.ts'],
            ['a\\b&lt;.ts', 'a&#92;b&amp;lt;.ts'],
            ['a\nb.ts', 'a b.ts'],
        ])('keeps the markup in %j inert', async (name, escaped) => {
            expect(await row(name)).toBe(escaped);
            expect(await row(name, url)).toBe(`[${escaped}](${url})`);
        });

        // Hosts read no mention or reference inside a link.
        it('breaks mentions and references where the name has no link', async () => {
            expect(await row('packages/@acme/ui/#12.ts')).toBe(
                'packages/@\u200Bacme/ui/#\u200B12.ts',
            );
            expect(await row('packages/@acme/ui.ts', url)).toBe(
                `[packages/@acme/ui.ts](${url})`,
            );
        });

        // Entities were only seen to render on GitHub: elsewhere a name must not
        // depend on the host decoding one.
        it.each([
            PlatformType.GITLAB,
            PlatformType.BITBUCKET,
            PlatformType.AZURE_REPOS,
            PlatformType.FORGEJO,
        ])('sends no entity to %s, and keeps the row whole', async (host) => {
            for (const name of [
                '__init__.py',
                'pages/_app.tsx',
                'a/__tests__/b.ts',
                'app/[repositoryId]/page.tsx',
            ]) {
                expect(await row(name, null, host)).toBe(name);
            }
            expect(await row('a|b.ts', null, host)).toBe('a\uFF5Cb.ts');
            expect(await row('a\nb.ts', null, host)).toBe('a b.ts');
            expect(await row('packages/@acme/ui.ts', null, host)).toBe(
                'packages/@\u200Bacme/ui.ts',
            );
        });

        it('keeps the URL inside its link and its cell', async () => {
            expect(await row('a.ts', `${url}/(a) |b`)).toBe(
                `[a.ts](${url}/%28a%29%20%7Cb)`,
            );
        });

        it('does not fill a placeholder or a $ pattern that a name spells', async () => {
            const names = ['@changeSummary/a.ts', "b$'$&.ts"];
            const body = await processor.processTemplate(
                '@changedFiles\n@changeSummary\nend',
                {
                    changedFiles: names.map(
                        (filename) =>
                            ({
                                filename,
                                blob_url: url,
                                status: 'added',
                                additions: 1,
                                deletions: 0,
                                changes: 1,
                            }) as any,
                    ),
                    language: 'en-US',
                },
            );
            const [table, rest] = body.split('\n</details>\n');
            expect(table.split('\n').slice(-2)).toEqual(
                names.map(
                    (name) => `| [${name}](${url}) | added | 1 | 0 | 1 |`,
                ),
            );
            expect(rest.split('\n')).toEqual([
                '<details>',
                '<summary>📊 Summary of Changes</summary>',
                '',
                '- **Total Files**: 2',
                '- **Total Lines Added**: 2',
                '- **Total Lines Removed**: 0',
                '- **Total Changes**: 2',
            ]);
            expect(body.endsWith('\n</details>\nend')).toBe(true);
        });
    });

    describe('handler registry', () => {
        it('exposes the default placeholders', () => {
            expect(new Set(processor.getAvailablePlaceholders())).toEqual(
                new Set([
                    '@changedFiles',
                    '@changeSummary',
                    '@reviewOptions',
                    '@reviewCadence',
                    '@reviewScope',
                    '@agentPrompt',
                ]),
            );
        });

        it('resolves the deprecated @consolidatedLLMPrompt alias without advertising it', async () => {
            // Renamed to @agentPrompt, but saved templates may still use the old
            // name — it must render the same block, not the literal placeholder.
            expect(processor.getAvailablePlaceholders()).not.toContain(
                '@consolidatedLLMPrompt',
            );

            const viaAlias = await processor.processTemplate(
                '@consolidatedLLMPrompt',
                { lineComments: [] },
            );
            const viaCurrent = await processor.processTemplate('@agentPrompt', {
                lineComments: [],
            });

            expect(viaAlias).not.toContain('@consolidatedLLMPrompt');
            expect(viaAlias).toBe(viaCurrent);
        });

        it('does not route unknown placeholders through an empty-string handler', async () => {
            // Guards the alias fallback: an empty-key handler must not become
            // reachable for every unrecognized placeholder.
            processor.registerHandler('', () => '__EMPTY__');

            const result = await processor.processTemplate(
                'Hi @notARealPlaceholder bye',
                {},
            );

            expect(result).toBe('Hi @notARealPlaceholder bye');
            expect(result).not.toContain('__EMPTY__');
        });

        it('lets callers register a custom placeholder handler', async () => {
            processor.registerHandler('greeting', () => 'Hello, world!');

            const result = await processor.processTemplate('@greeting', {});

            expect(result).toBe('Hello, world!');
            expect(processor.getAvailablePlaceholders()).toContain('@greeting');
        });

        it('supports async custom handlers', async () => {
            processor.registerHandler('asyncOne', async () => 'resolved value');

            const result = await processor.processTemplate('X: @asyncOne', {});

            expect(result).toBe('X: resolved value');
        });

        it('overrides an existing default handler when registered with the same name', async () => {
            processor.registerHandler('changedFiles', () => '__OVERRIDDEN__');

            const result = await processor.processTemplate('@changedFiles', {
                changedFiles: [],
                language: 'en-US',
            });

            expect(result).toBe('__OVERRIDDEN__');
        });
    });

    describe('agent prompt (@agentPrompt)', () => {
        const makeLineComment = (
            suggestion: Record<string, unknown>,
            over: Record<string, unknown> = {},
        ) =>
            ({
                comment: {
                    path: 'src/foo.ts',
                    line: 8,
                    body: {},
                    suggestion,
                    ...over,
                },
                deliveryStatus: 'sent',
            }) as any;

        it('returns empty for an empty comment list', () => {
            expect(processor.getConsolidatedLLMPromptBody([])).toBe('');
        });

        describe('size budget', () => {
            const many = (count: number, promptChars: number) =>
                Array.from({ length: count }, (_, i) =>
                    makeLineComment(
                        {
                            llmPrompt: `Fix ${i}: ${'x'.repeat(promptChars)}`,
                            improvedCode: 'const y = 1;',
                        },
                        { path: `src/f${i}.ts`, line: i + 1 },
                    ),
                );

            it('keeps every fix when the block fits', () => {
                const body = processor.getConsolidatedLLMPromptBody(
                    many(3, 100),
                    PlatformType.GITHUB,
                );

                expect(body).toContain('[3/3]');
                expect(body).not.toContain('more fixes are not included');
            });

            it('drops whole fixes from the end to stay under the GitHub comment limit, and says so', () => {
                const body = processor.getConsolidatedLLMPromptBody(
                    many(40, 3000),
                    PlatformType.GITHUB,
                );

                expect(body.length).toBeLessThan(65_536 * 0.8);
                expect(body).toMatch(/\d+ more fixes are not included here/);
                expect(body).toContain('src/f0.ts');
                expect(body).not.toContain('src/f39.ts');
                // The fence still closes: the block ends with the fence and </details>.
                expect(body.trimEnd().endsWith('</details>')).toBe(true);
            });

            it('uses a smaller budget on Bitbucket', () => {
                const github = processor.getConsolidatedLLMPromptBody(
                    many(40, 3000),
                    PlatformType.GITHUB,
                );
                const bitbucket = processor.getConsolidatedLLMPromptBody(
                    many(40, 3000),
                    PlatformType.BITBUCKET,
                );

                expect(bitbucket.length).toBeLessThan(github.length);
                expect(bitbucket.length).toBeLessThan(32_768);
            });
        });

        it('returns empty when no comment carries an llmPrompt', () => {
            const body = processor.getConsolidatedLLMPromptBody([
                makeLineComment({ suggestionContent: 'x', improvedCode: '' }),
            ]);
            expect(body).toBe('');
        });

        it('builds a block with the file list and one section per issue', () => {
            const body = processor.getConsolidatedLLMPromptBody([
                makeLineComment(
                    { llmPrompt: 'Fix the null deref', improvedCode: '' },
                    { path: 'src/a.ts', line: 3 },
                ),
                makeLineComment(
                    { llmPrompt: 'Guard the index', improvedCode: '' },
                    { path: 'src/b.ts', line: 9 },
                ),
            ]);
            expect(body).toContain('2 suggested fixes');
            expect(body).toContain('- src/a.ts:3');
            expect(body).toContain('- src/b.ts:9');
            expect(body).toContain('[1/2] src/a.ts:3');
            expect(body).toContain('Fix the null deref');
            expect(body).toContain('[2/2] src/b.ts:9');
            expect(body).toContain('Guard the index');
        });

        it('omits the :line suffix when the comment has no line number', () => {
            const body = processor.getConsolidatedLLMPromptBody([
                makeLineComment(
                    { llmPrompt: 'File-level finding', improvedCode: '' },
                    { path: 'src/c.ts', line: undefined },
                ),
            ]);
            expect(body).toContain('- src/c.ts');
            expect(body).not.toContain('src/c.ts:');
            expect(body).toContain('[1/1] src/c.ts');
        });

        it('includes improvedCode as a reference implementation when present', () => {
            const body = processor.getConsolidatedLLMPromptBody([
                makeLineComment({
                    llmPrompt: 'Rename the variable',
                    improvedCode: 'const total = a + b;',
                }),
            ]);
            expect(body).toContain('Reference implementation');
            expect(body).toContain('const total = a + b;');
        });

        it('wraps the block in a fence longer than any backtick run inside it', () => {
            // improvedCode carrying its own ``` fence must NOT close the outer
            // block early — the outer fence has to grow past the inner run.
            const body = processor.getConsolidatedLLMPromptBody([
                makeLineComment({
                    llmPrompt: 'See the fenced snippet',
                    improvedCode: '```ts\nconst x = 1;\n```',
                }),
            ]);
            expect(body).toMatch(/`{4,}/); // outer fence bumped to >=4 backticks
            expect(body).toContain('```ts'); // inner 3-backtick fence preserved
        });

        it('renders through the @agentPrompt placeholder', async () => {
            const result = await processor.processTemplate(
                'Summary:\n\n@agentPrompt',
                {
                    lineComments: [
                        makeLineComment({
                            llmPrompt: 'Fix it',
                            improvedCode: '',
                        }),
                    ],
                },
            );
            expect(result).toContain('Summary:');
            expect(result).not.toContain('@agentPrompt');
            expect(result).toContain('Fix it');
        });
    });
});
