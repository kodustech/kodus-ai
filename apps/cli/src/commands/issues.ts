import chalk from 'chalk';
import { Command } from 'commander';
import {
    FIX_PROMPT_MAX_ISSUES,
    issuesService,
} from '../services/issues.service.js';
import type {
    IssueListItem,
    IssueStatus,
    RepositoryChecks,
} from '../types/issues.js';
import { exitWithCode } from '../utils/cli-exit.js';
import {
    CommandError,
    normalizeCommandError,
} from '../utils/command-errors.js';
import { cliError, cliInfo, cliWarn } from '../utils/logger.js';

export type IssuesListOptions = {
    status?: IssueStatus | 'all';
    security?: boolean;
    repo?: string;
    json?: boolean;
    promptOnly?: boolean;
};

export type IssuesChecksOptions = {
    repo?: string;
    key?: string[];
    json?: boolean;
    promptOnly?: boolean;
};

/**
 * A value from a scan for the terminal: paths and names come from the
 * repository, so control characters (escape sequences) and characters that
 * reorder or hide text are dropped before they reach it.
 */
export const plain = (value: string, max = 200) =>
    String(value)
        .replace(
            // oxlint-disable-next-line no-control-regex -- removing them is the point
            /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/gu,
            '',
        )
        .slice(0, max)
        // A cut in the middle of an emoji leaves half of it.
        .replace(/[\uD800-\uDBFF]$/, '');

export type IssuesShowOptions = {
    json?: boolean;
    promptOnly?: boolean;
};

const SEVERITY_COLOR: Record<string, (s: string) => string> = {
    critical: chalk.red,
    high: chalk.yellow,
    medium: chalk.blue,
    low: chalk.gray,
};

function printIssue(issue: IssueListItem): void {
    const severity = (SEVERITY_COLOR[issue.severity] ?? chalk.white)(
        issue.severity.toUpperCase().padEnd(8),
    );
    cliInfo(`${severity} ${issue.title}`);
    cliInfo(
        chalk.dim(
            `         ${issue.repository?.name ?? ''} · ${issue.filePath}${issue.cwe ? ` · ${issue.cwe}` : ''} · ${issue.uuid}`,
        ),
    );
}

/** The fix prompt on stdout, so an agent can pipe or read it whole. */
async function printFixPrompt(
    ids: string[],
    options: { json?: boolean; promptOnly?: boolean },
): Promise<void> {
    const result = await issuesService.fixPrompt(ids);
    if (options.json) {
        cliInfo(JSON.stringify(result, null, 2));
        return;
    }
    if (!result.prompt) {
        throw new CommandError(
            'INVALID_INPUT',
            'None of these issues can be read with your account (unknown id, or a repository you have no access to).',
        );
    }
    process.stdout.write(`${result.prompt}\n`);
    if (!options.promptOnly) {
        if (result.skipped.length) {
            cliWarn(
                `Left out (unknown or not readable): ${result.skipped.join(', ')}`,
            );
        }
        cliInfo(
            chalk.dim(
                '\nHand this to your coding agent, or run it with --prompt-only to pipe it.',
            ),
        );
    }
}

export async function issuesListAction(
    options: IssuesListOptions,
): Promise<void> {
    try {
        const issues = await issuesService.list({
            status: options.status,
            security: options.security,
            repo: options.repo,
        });

        if (options.promptOnly) {
            if (issues.length === 0) {
                throw new CommandError('INVALID_INPUT', 'No issues match.');
            }
            if (issues.length > FIX_PROMPT_MAX_ISSUES) {
                cliWarn(
                    `${issues.length} issues match; the prompt carries the ${FIX_PROMPT_MAX_ISSUES} most severe. Narrow with --repo or --security, or fix these and run it again.`,
                );
            }
            await printFixPrompt(
                issues.slice(0, FIX_PROMPT_MAX_ISSUES).map((i) => i.uuid),
                { json: options.json, promptOnly: true },
            );
            return;
        }

        if (options.json) {
            cliInfo(JSON.stringify(issues, null, 2));
            return;
        }

        if (issues.length === 0) {
            cliInfo(chalk.green('No issues match.'));
            return;
        }
        issues.forEach(printIssue);
        const count = `${issues.length} issue${issues.length === 1 ? '' : 's'}.`;
        cliInfo(
            chalk.dim(
                (await issuesService.fixPromptEnabled())
                    ? `\n${count} kodus issues show <id> prints a fix prompt for your coding agent.`
                    : `\n${count}`,
            ),
        );
    } catch (error) {
        const normalized = normalizeCommandError(error);
        cliError(chalk.red(normalized.message));
        exitWithCode(normalized.exitCode);
    }
}

export async function issuesShowAction(
    ids: string[],
    options: IssuesShowOptions,
): Promise<void> {
    try {
        await printFixPrompt(ids, options);
    } catch (error) {
        const normalized = normalizeCommandError(error);
        cliError(chalk.red(normalized.message));
        exitWithCode(normalized.exitCode);
    }
}

const NO_FINISHED_SCAN =
    'No finished deep scan of this repository that you can read. Run one with Infrastructure selected in the Kodus app.';

function printChecks(repo: RepositoryChecks): void {
    cliInfo(
        chalk.bold(plain(repo.repository.fullName)) +
            chalk.dim(
                ` · scan ${plain(repo.scanId, 40)}${repo.finishedAt ? ' · ' + plain(repo.finishedAt, 40) : ''}${repo.partial ? ' · partial' : ''}`,
            ),
    );
    if (!repo.issues.length) {
        cliInfo(chalk.green('  Nothing to fix in the files the scan read.'));
        return;
    }
    for (const issue of repo.issues) {
        const severity = (SEVERITY_COLOR[issue.severity] ?? chalk.white)(
            plain(issue.severity, 10).toUpperCase().padEnd(8),
        );
        cliInfo(
            `${severity} ${plain(issue.title)}  ${chalk.dim(plain(issue.key))}`,
        );
        for (const r of issue.resources.slice(0, 5)) {
            cliInfo(
                chalk.dim(
                    `         ${plain(r.id)}${r.note ? ' · ' + plain(r.note) : ''}`,
                ),
            );
        }
        if (issue.resources.length > 5) {
            cliInfo(
                chalk.dim(`         and ${issue.resources.length - 5} more`),
            );
        }
    }
}

export async function issuesChecksAction(
    options: IssuesChecksOptions,
): Promise<void> {
    try {
        const repos = await issuesService.checks({
            repo: options.repo,
            keys: options.key,
        });
        if (options.json) {
            cliInfo(JSON.stringify(repos, null, 2));
            return;
        }
        if (options.promptOnly) {
            // No scan, or one that read only a part, never reads as clean.
            if (!repos.length) {
                throw new CommandError('INVALID_INPUT', NO_FINISHED_SCAN);
            }
            const withPrompt = repos.filter((r) => r.prompt);
            if (withPrompt.length !== 1) {
                throw new CommandError(
                    'INVALID_INPUT',
                    withPrompt.length
                        ? 'Several repositories have checks: pick one with --repo <owner/name>.'
                        : repos.some((r) => r.partial)
                          ? 'Nothing to fix in the files the latest deep scan read, but it did not read everything.'
                          : 'Nothing to fix: no check of the latest deep scan found a problem.',
                );
            }
            process.stdout.write(`${withPrompt[0].prompt}\n`);
            return;
        }
        if (!repos.length) {
            cliInfo(chalk.yellow(NO_FINISHED_SCAN));
            return;
        }
        repos.forEach(printChecks);
        cliInfo(
            chalk.dim(
                '\nkodus issues checks --prompt-only prints a fix prompt for your coding agent; --key <key> narrows it.',
            ),
        );
    } catch (error) {
        const normalized = normalizeCommandError(error);
        cliError(chalk.red(normalized.message));
        exitWithCode(normalized.exitCode);
    }
}

export const issuesCommand = new Command('issues')
    .description(
        'List Kody issues and deep-scan findings, and hand them to your coding agent to fix (requires kodus auth login)',
    )
    .showHelpAfterError();

issuesCommand
    .command('list')
    .description('List the issues you can read, most severe first')
    .option('--status <status>', 'open, resolved, dismissed or all', 'open')
    .option('--security', 'Only deep-scan security findings')
    .option('--repo <repo>', 'Only this repository (name or id)')
    .option('--json', 'Output the issues as JSON')
    .option(
        '--prompt-only',
        `Print one fix prompt for the listed issues (the ${FIX_PROMPT_MAX_ISSUES} most severe) for your coding agent (deep scan private alpha)`,
    )
    .action(issuesListAction);

issuesCommand
    .command('show')
    .description(
        'Print a fix prompt for one or more issues: location, explanation, suggested fix, attack path and reproduction test (deep scan private alpha)',
    )
    .argument('<ids...>', 'Issue ids (from kodus issues list)')
    .option('--json', 'Output the prompt and which issues it carries as JSON')
    .option('--prompt-only', 'Print only the prompt, for piping to an agent')
    .action(issuesShowAction);

issuesCommand
    .command('checks')
    .description(
        'Checks of the latest deep scan: AI agent files (MCP, hooks, skills, workflows), containers and images, with a fix prompt for your coding agent (deep scan private alpha)',
    )
    .option(
        '--repo <repo>',
        'Repository (owner/name, name or id); default: the origin of this directory; all: every one you can read',
    )
    .option('--key <keys...>', 'Only these issues (keys from the list)')
    .option('--json', 'Output the checks as JSON')
    .option(
        '--prompt-only',
        'Print only the fix prompt, for piping to an agent',
    )
    .action(issuesChecksAction);
