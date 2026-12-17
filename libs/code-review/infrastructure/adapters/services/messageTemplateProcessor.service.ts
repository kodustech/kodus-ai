// services/message-template-processor.service.ts
import { Injectable } from '@nestjs/common';

import {
    getTranslationsForLanguageByCategory,
    TranslationsCategory,
} from '@libs/common/utils/translations/translations';
import { getDefaultKodusConfigFile } from '@libs/common/utils/validateCodeReviewConfigFile';
import { LanguageValue } from '@libs/core/domain/enums/language-parameter.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { createLogger } from '@libs/core/log/logger';
import {
    CodeReviewConfig,
    FileChange,
    ReviewCadenceType,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { CommentResult } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { ConfigLevel } from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';

/**
 * Longest comment body each host accepts. GitHub rejects anything longer with
 * a 422, which loses the whole start/end review comment, not just the prompt.
 * Bitbucket documents no limit; 32 KB is a conservative ceiling.
 */
const COMMENT_BODY_LIMITS: Partial<Record<PlatformType, number>> = {
    [PlatformType.GITHUB]: 65_536,
    [PlatformType.BITBUCKET]: 32_768,
    [PlatformType.AZURE_REPOS]: 150_000,
    [PlatformType.GITLAB]: 1_000_000,
    [PlatformType.FORGEJO]: 1_048_576,
};

/** Share of the comment the @agentPrompt block may take; the template keeps the rest. */
const AGENT_PROMPT_SHARE = 0.75;

/**
 * Share the @changedFiles tables may take together: what the rest of the
 * template needs is left alone, and less when the fixes share the comment.
 */
const CHANGED_FILES_SHARE = 0.75;
const CHANGED_FILES_SHARE_BESIDE_AGENT_PROMPT = 0.15;

const commentBodyLimit = (platformType?: PlatformType): number =>
    COMMENT_BODY_LIMITS[platformType] ??
    COMMENT_BODY_LIMITS[PlatformType.GITHUB];

/**
 * Entities, not backslashes: GitHub never reads one as markup. Only GitHub gets
 * them, since it is the only host where they were seen to render as the name.
 */
const escapeMarkup = (path: string): string =>
    path
        .replace(/&(?=#?\w+;)/g, '&amp;')
        .replace(
            /[\\`*[\]<>|~]|(?<![a-z0-9])_|_(?![a-z0-9])/gi,
            (char) => `&#${char.charCodeAt(0)};`,
        );

/**
 * A repository path as text in one table cell. Off GitHub a pipe becomes its
 * full-width twin, the one form that cannot end the cell in any renderer, and
 * other markup stays as the author wrote it. Names without markup are unchanged.
 */
const pathText = (path: string, platformType?: PlatformType): string => {
    const line = path.replace(/[\r\n]+/g, ' ');
    return platformType === PlatformType.GITHUB
        ? escapeMarkup(line)
        : line.replace(/\|/g, '\uFF5C');
};

/**
 * Where nothing links the name, `@group` or `#12` would notify or cross-link.
 * The zero-width space is the character itself, so no host has to decode it.
 */
const withoutReferences = (text: string): string =>
    text.replace(/(?<![\w&])([@#!])(?=[\w{&<])/g, '$1\u200B');

/** The host already encodes the URL; this keeps it inside `(…)` and the cell. */
const escapeUrl = (url: string): string =>
    url.replace(
        /[\s()<>|\\]/g,
        (char) =>
            `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    );

export interface PlaceholderContext {
    changedFiles?: FileChange[];
    codeReviewConfig?: CodeReviewConfig;
    language?: string;
    platformType?: PlatformType;
    organizationAndTeamData?: OrganizationAndTeamData;
    prNumber?: number;
    lineComments?: CommentResult[];
    /** Longest each @changedFiles table may be; set by processTemplate. */
    changedFilesMaxChars?: number;
}

/**
 * One review suggestion distilled into the fields the consolidated agent-prompt
 * block renders (see MessageTemplateProcessor.getConsolidatedLLMPromptBody).
 */
type ConsolidatedPromptEntry = {
    file: string;
    line?: number;
    prompt: string;
    improvedCode?: string;
};

export type PlaceholderHandler = (
    context: PlaceholderContext,
) => Promise<string> | string;

@Injectable()
export class MessageTemplateProcessor {
    private readonly logger = createLogger(MessageTemplateProcessor.name);
    private handlers = new Map<string, PlaceholderHandler>();

    // Deprecated placeholder names kept resolvable for backward-compat with
    // custom message templates saved before a rename. Aliases resolve to the
    // current handler but are intentionally NOT advertised by
    // getAvailablePlaceholders() so the UI only offers the current name.
    private aliases = new Map<string, string>([
        // @consolidatedLLMPrompt was renamed to @agentPrompt; old saved
        // templates must still render the consolidated block, not the literal.
        ['consolidatedLLMPrompt', 'agentPrompt'],
    ]);

    constructor() {
        this.registerDefaultHandlers();
    }

    private registerDefaultHandlers(): void {
        this.handlers.set('changedFiles', this.generateChangedFilesTable);
        this.handlers.set('changeSummary', this.generateChangeSummary);
        this.handlers.set('reviewOptions', this.generateReviewOptionsAccordion);
        this.handlers.set('reviewCadence', this.generateReviewCadenceInfo);
        this.handlers.set(
            'agentPrompt',
            async (context: PlaceholderContext) => {
                return this.getConsolidatedLLMPromptBody(
                    context.lineComments || [],
                    context.platformType,
                    {
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        prNumber: context.prNumber,
                    },
                );
            },
        );
        this.handlers.set('reviewScope', this.generateReviewScope);
    }

    /**
     * Process the template with the registered handlers
     *
     * Available placeholders:
     * @changedFiles - requires: context.changedFiles, context.language
     * @changeSummary - requires: context.changedFiles, context.language
     * @reviewOptions - requires: context.codeReviewConfig, context.language
     * @reviewCadence - requires: context.codeReviewConfig, context.language
     * @reviewScope - requires: context.codeReviewConfig
     * @agentPrompt - requires: context.lineComments
     *
     * @param template Template with @placeholders
     * @param context Context for the handlers
     * @returns Processed template with the handlers applied
     */
    async processTemplate(
        template: string,
        context: PlaceholderContext,
    ): Promise<string> {
        const placeholderRegex = /@(\w+)/g;
        const matches = [...template.matchAll(placeholderRegex)];
        const names = matches.map(([, name]) => this.aliases.get(name) ?? name);
        const tables = names.filter((name) => name === 'changedFiles').length;
        const share =
            names.includes('agentPrompt') && context.lineComments?.length
                ? CHANGED_FILES_SHARE_BESIDE_AGENT_PROMPT
                : CHANGED_FILES_SHARE;
        const handlerContext: PlaceholderContext = {
            ...context,
            changedFilesMaxChars: Math.floor(
                (commentBodyLimit(context.platformType) * share) /
                    Math.max(1, tables),
            ),
        };

        // Built from the template's own positions: what a handler returns is
        // never searched for placeholders, nor read as a `$` pattern.
        let processedContent = '';
        let copiedUpTo = 0;
        for (const match of matches) {
            const placeholder = match[1];
            const aliasTarget = this.aliases.get(placeholder);
            const handler =
                this.handlers.get(placeholder) ??
                (aliasTarget ? this.handlers.get(aliasTarget) : undefined);

            if (handler) {
                const replacement = await handler(handlerContext);
                processedContent +=
                    template.slice(copiedUpTo, match.index) + replacement;
                copiedUpTo = match.index + match[0].length;
            }
        }

        return processedContent + template.slice(copiedUpTo);
    }

    // Registra novos handlers dinamicamente
    registerHandler(placeholder: string, handler: PlaceholderHandler): void {
        this.handlers.set(placeholder, handler);
    }

    // Lista handlers disponíveis
    getAvailablePlaceholders(): string[] {
        return Array.from(this.handlers.keys()).map((key) => `@${key}`);
    }

    /**
     * Generate the accordion with the changed files table
     * @requires context.changedFiles - Array of changed files
     * @requires context.language - Language for translation
     * @param context PlaceholderContext
     * @returns Markdown of the accordion with the changed files table
     */
    private generateChangedFilesTable = (
        context: PlaceholderContext,
    ): string => {
        if (!context.changedFiles?.length) return '';

        const translation = this.getTranslation(context.language);

        // Only GitHub gives a page for the file; elsewhere the name stands
        // alone instead of linking to "undefined".
        const rows = context.changedFiles.map((file) => {
            const text = pathText(file.filename, context.platformType);
            const name = file.blob_url
                ? `[${text}](${escapeUrl(file.blob_url)})`
                : withoutReferences(text);
            return `| ${name} | ${file.status} | ${file.additions} | ${file.deletions} | ${file.changes} |`;
        });
        const filesTable = this.fitRows(rows, context).join('\n');

        return `
<details>
<summary>${translation.changedFiles}</summary>

| ${translation.filesTable.join(' | ')} |
|------|--------|-------------|-------------|------------|
${filesTable}
</details>`.trim();
    };

    /**
     * Whole rows, in order, while they fit; the last one counts the files left
     * out. A host that rejects the body loses the whole comment, and with it
     * the one the end of the review edits.
     */
    private fitRows(rows: string[], context: PlaceholderContext): string[] {
        const budget =
            context.changedFilesMaxChars ??
            Math.floor(
                commentBodyLimit(context.platformType) * CHANGED_FILES_SHARE,
            );
        let used = 0;
        const firstOut = rows.findIndex(
            (row) => (used += row.length + 1) > budget,
        );
        if (firstOut === -1) return rows;

        this.logger.warn({
            message: `@changedFiles cut to ${firstOut}/${rows.length} files to fit the comment size limit`,
            context: MessageTemplateProcessor.name,
            metadata: {
                organizationAndTeamData: context.organizationAndTeamData,
                prNumber: context.prNumber,
                platformType: context.platformType,
                budget,
            },
        });
        return [
            ...rows.slice(0, firstOut),
            `| … +${rows.length - firstOut} | | | | |`,
        ];
    }

    /**
     * Generate the accordion with the change summary
     * @requires context.changedFiles - Array of changed files
     * @requires context.language - Language for translation
     * @param context PlaceholderContext
     * @returns Markdown of the accordion with the change summary
     */
    private generateChangeSummary = (context: PlaceholderContext): string => {
        if (!context.changedFiles?.length) return '';

        const translation = this.getTranslation(context.language);

        const totalFilesModified = context.changedFiles.length;
        const totalAdditions = context.changedFiles.reduce(
            (acc, file) => acc + file.additions,
            0,
        );
        const totalDeletions = context.changedFiles.reduce(
            (acc, file) => acc + file.deletions,
            0,
        );
        const totalChanges = context.changedFiles.reduce(
            (acc, file) => acc + file.changes,
            0,
        );

        return `
<details>
<summary>${translation.summary}</summary>

- **${translation.totalFiles}**: ${totalFilesModified}
- **${translation.totalAdditions}**: ${totalAdditions}
- **${translation.totalDeletions}**: ${totalDeletions}
- **${translation.totalChanges}**: ${totalChanges}
</details>`.trim();
    };

    /**
     * Generate the accordion with the review options
     * @requires context.codeReviewConfig - Review configuration
     * @param context PlaceholderContext
     * @returns Markdown of the accordion with the review options
     */
    private generateReviewOptionsAccordion = (
        context: PlaceholderContext,
    ): string => {
        if (!context.codeReviewConfig?.reviewOptions) return '';

        const language =
            context.codeReviewConfig?.languageResultPrompt ??
            LanguageValue.ENGLISH;
        const translation = getTranslationsForLanguageByCategory(
            language as LanguageValue,
            TranslationsCategory.ConfigReviewMarkdown,
        );

        if (!translation) return '';

        const defaultConfig = getDefaultKodusConfigFile();
        const defaultReviewOptions = Object.keys(
            defaultConfig?.reviewOptions || {},
        );

        const reviewOptionsMarkdown = Object.entries(
            context.codeReviewConfig.reviewOptions,
        )
            .filter(([key]) => defaultReviewOptions.includes(key))
            .map(
                ([key, value]) =>
                    `| **${key.replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase())}** | ${
                        value ? translation.enabled : translation.disabled
                    } |`,
            )
            .join('\n');

        return `
<details>
<summary>${translation.reviewOptionsTitle}</summary>

${translation.reviewOptionsDesc}

| ${translation.tableOptions}                        | ${translation.tableEnabled} |
|-------------------------------|---------|
${reviewOptionsMarkdown}

</details>`.trim();
    };

    /**
     * Generate the review cadence information
     * @requires context.codeReviewConfig - Review configuration
     * @requires context.language - Language for translation
     * @param context PlaceholderContext
     * @returns Markdown with the review cadence information
     */
    private generateReviewCadenceInfo = (
        context: PlaceholderContext,
    ): string => {
        if (!context.codeReviewConfig?.reviewCadence) {
            return '';
        }

        const language =
            context.codeReviewConfig?.languageResultPrompt ??
            LanguageValue.ENGLISH;
        const translation = getTranslationsForLanguageByCategory(
            language as LanguageValue,
            TranslationsCategory.ReviewCadenceInfo,
        );

        if (!translation) {
            return '';
        }

        const cadenceType = context.codeReviewConfig.reviewCadence.type;
        let statusText: string;
        let description: string;

        switch (cadenceType) {
            case ReviewCadenceType.AUTOMATIC:
                statusText = translation.automaticTitle || 'Automatic Review';
                description =
                    translation.automaticDesc ||
                    'Kody will automatically review every push to this PR.';
                break;

            case ReviewCadenceType.AUTO_PAUSE: {
                statusText = translation.autoPauseTitle || 'Auto-Pause Mode';
                const timeWindow =
                    context.codeReviewConfig.reviewCadence.timeWindow || 15;
                const pushes =
                    context.codeReviewConfig.reviewCadence.pushesToTrigger || 3;
                description =
                    translation.autoPauseDesc
                        ?.replace('{timeWindow}', String(timeWindow))
                        ?.replace('{pushes}', String(pushes)) ||
                    `Kody reviews the first push automatically, then pauses if you make ${pushes}+ pushes in ${timeWindow} minutes. Use @kody start-review to continue.`;
                break;
            }

            case ReviewCadenceType.MANUAL:
                statusText = translation.manualTitle || 'Manual Review';
                description =
                    translation.manualDesc ||
                    'Kody only reviews when you request with @kody start-review command.';
                break;

            default:
                return '';
        }

        return `**${statusText}**: ${description}`;
    };

    /**
     * Generate the review scope information
     * @requires context.codeReviewConfig - Review configuration (configLevel, directoryFolders)
     * @param context PlaceholderContext
     * @returns Markdown describing which configuration scope was used for this review
     */
    private generateReviewScope = (context: PlaceholderContext): string => {
        const configLevel = context.codeReviewConfig?.configLevel;

        if (!configLevel || configLevel === ConfigLevel.GLOBAL) {
            return 'This PR was reviewed using **global** configuration.';
        }

        if (configLevel === ConfigLevel.REPOSITORY) {
            return 'This PR was reviewed using **repository** configuration.';
        }

        if (configLevel === ConfigLevel.DIRECTORY) {
            const folders = context.codeReviewConfig?.directoryFolders;

            if (!folders?.length) {
                return 'This PR was reviewed using **directory** configuration.';
            }

            const primaryPath = folders[0].path;
            const remaining = folders.length - 1;

            if (remaining === 0) {
                return `This PR was reviewed using directory configuration (\`${primaryPath}\`).`;
            }

            return `This PR was reviewed using directory configuration (\`${primaryPath}\` and ${remaining} other${remaining > 1 ? 's' : ''}).`;
        }

        return '';
    };

    private getTranslation(language?: string) {
        return getTranslationsForLanguageByCategory(
            (language as LanguageValue) ?? LanguageValue.ENGLISH,
            TranslationsCategory.PullRequestSummaryMarkdown,
        );
    }

    private extractPromptsFromComments(
        lineComments: CommentResult[],
    ): ConsolidatedPromptEntry[] {
        if (!lineComments?.length) return [];

        return lineComments.reduce<ConsolidatedPromptEntry[]>(
            (acc, { comment }) => {
                if (comment?.suggestion?.llmPrompt) {
                    acc.push({
                        file: comment.path,
                        line: comment.line,
                        prompt: comment.suggestion.llmPrompt,
                        improvedCode: comment.suggestion.improvedCode,
                    });
                }
                return acc;
            },
            [],
        );
    }

    private buildConsolidatedCommentBody(
        prompts: ConsolidatedPromptEntry[],
        omitted = 0,
        total = prompts.length,
    ): string {
        const taskList = prompts
            .map(
                ({ file, line }) =>
                    `- ${file}${line != null ? `:${line}` : ''}`,
            )
            .join('\n');

        const tasks = prompts
            .map(({ file, line, prompt, improvedCode }, index) => {
                const location = `${file}${line != null ? `:${line}` : ''}`;

                const referenceSection = improvedCode
                    ? [
                          `Reference implementation (from code review):`,
                          ``,
                          `// ${location}`,
                          improvedCode.trim(),
                      ].join('\n')
                    : '';

                return [
                    `### [${index + 1}/${total}] ${location}`,
                    ``,
                    `Issue identified during code review:`,
                    prompt.trim(),
                    ``,
                    referenceSection,
                ]
                    .filter(Boolean)
                    .join('\n');
            })
            .join('\n\n---\n\n');

        const agentBlock = [
            `A code review identified the following issues in this pull request.`,
            `Each section describes what was found and includes a reference implementation where available.`,
            ``,
            `Files involved:`,
            taskList,
            ``,
            `---`,
            ``,
            tasks,
            ...(omitted > 0
                ? [
                      ``,
                      `${omitted} more fixes are not included here: this comment would exceed the platform's size limit. Each one has its own "Prompt for LLM" on its review comment.`,
                  ]
                : []),
            ``,
            `---`,
            ``,
            `Review each issue in context, use the reference implementations as guidance, and apply fixes that are consistent with the surrounding codebase.`,
        ].join('\n');

        // The block is fenced so the user can copy it verbatim. improvedCode /
        // llmPrompt may themselves contain ``` fences; pick a backtick run
        // longer than any inside the content so the outer fence can't be closed
        // early (CommonMark fenced-code rule).
        const longestBacktickRun = Math.max(
            0,
            ...(agentBlock.match(/`+/g) ?? []).map((run) => run.length),
        );
        const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));

        return [
            `**Kody Code Review** — ${total} suggested fix${total > 1 ? 'es' : ''}.`,
            `Paste the prompt below to your agent and all review fixed at once!\n`,
            `<details>`,
            `<summary>🛠️ Open Agent Prompt</summary>`,
            ``,
            fence,
            agentBlock,
            fence,
            ``,
            `</details>`,
        ].join('\n');
    }

    public getConsolidatedLLMPromptBody(
        lineComments: CommentResult[],
        platformType?: PlatformType,
        logContext?: {
            organizationAndTeamData?: OrganizationAndTeamData;
            prNumber?: number;
        },
    ): string {
        const prompts = this.extractPromptsFromComments(lineComments);
        if (prompts.length === 0) return '';

        const budget = Math.floor(
            commentBodyLimit(platformType) * AGENT_PROMPT_SHARE,
        );
        const full = this.buildConsolidatedCommentBody(prompts);
        if (full.length <= budget) return full;

        // Keep whole fixes, in order, while the block fits; cutting one in
        // half would hand the agent a broken instruction.
        let kept = prompts.length - 1;
        let body = this.buildConsolidatedCommentBody(
            prompts.slice(0, kept),
            prompts.length - kept,
            prompts.length,
        );
        while (kept > 1 && body.length > budget) {
            kept--;
            body = this.buildConsolidatedCommentBody(
                prompts.slice(0, kept),
                prompts.length - kept,
                prompts.length,
            );
        }

        this.logger.warn({
            message: `@agentPrompt cut to ${kept}/${prompts.length} fixes to fit the comment size limit`,
            context: MessageTemplateProcessor.name,
            metadata: {
                ...logContext,
                platformType,
                budget,
                fullChars: full.length,
                keptChars: body.length,
                kept,
                total: prompts.length,
            },
        });
        return body;
    }
}
