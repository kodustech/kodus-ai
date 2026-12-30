import chalk from 'chalk';
import { Command } from 'commander';
import { api } from '../services/api/index.js';
import { gitService } from '../services/git.service.js';
import {
    SECURITY_GATE_SEVERITIES,
    type SecurityGateAnswer,
} from '../types/security-gate.js';
import { exitWithCode } from '../utils/cli-exit.js';
import {
    CommandError,
    normalizeCommandError,
} from '../utils/command-errors.js';
import { cliError } from '../utils/logger.js';
import { resolveTeamKeyAccess } from '../utils/team-key-auth.js';
import { plain } from './issues.js';

export const GATE_EXIT = { pass: 0, fail: 1, couldNotDecide: 2 } as const;

export const EXIT_CODES_LINE =
    'Exit codes: 0 pass, 1 fail, 2 could not decide.';

const MISSING_KEY_MESSAGE =
    'No team key. Set KODUS_TEAM_KEY, or run: kodus auth team-key --key <your-key>.';

const MAX_BLOCKING_SHOWN = 10;

/** Why a scan that did not read everything says so, in plain words. */
const CAUSE_TEXT: Record<string, string> = {
    'stopped-by-budget': 'it stopped at the spending limit',
    'failed': 'the scan failed',
    'unit-failures': 'some files failed to read',
    'files-beyond-plan': 'some files are past the plan limit',
    'not-examined': 'some areas were not read to the end',
    'map-failed': 'a language could not be mapped',
    'unfinished-plan': 'it did not finish its plan',
    'no-coverage': 'it stored no coverage',
};

export type GateOptions = {
    repo?: string;
    failOn?: string;
    commit?: string;
    maxAge?: string;
    json?: boolean;
};

export type GateOutcome = { exitCode: number; lines: string[] };

const n = (v: number) => v.toLocaleString('en-US');

function ageText(seconds?: number): string {
    if (seconds === undefined) return 'an unknown time';
    const unit = (v: number, name: string) =>
        `${v} ${name}${v === 1 ? '' : 's'}`;
    if (seconds < 3600)
        return unit(Math.max(1, Math.floor(seconds / 60)), 'minute');
    if (seconds < 86400) return unit(Math.floor(seconds / 3600), 'hour');
    return unit(Math.floor(seconds / 86400), 'day');
}

const sha7 = (sha?: string) => (sha ? plain(sha, 7) : 'an unknown commit');

/**
 * The verdict of an answer. Only `pass` with a `clean` reason exits 0; `fail`
 * exits 1; everything else, including a result or reason this CLI does not
 * know, is "could not decide" (2): an unknown answer is never a pass.
 */
export function describeGate(
    answer: SecurityGateAnswer,
    ask: { repo: string; failOn: string; commit?: string; maxAge?: string },
): GateOutcome {
    const repo = plain(answer.repository?.fullName ?? ask.repo, 120);
    const scan = answer.scan;
    const lines: string[] = [];
    const concerns = (answer.concerns ?? []).map(
        (c) => `  ${plain(c.code, 40)}: ${plain(c.note, 300)}`,
    );
    const blocking = (answer.blocking ?? []).slice(0, MAX_BLOCKING_SHOWN);
    const blockingLines = () => [
        ...blocking.flatMap((b) => {
            const second = [
                b.touches
                    ? `Touches ${b.touches} ${b.touches === 1 ? 'file' : 'files'}`
                    : '',
                b.owner ? `Owner: ${plain(b.owner, 100)}` : '',
            ].filter(Boolean);
            return [
                `  ${plain(b.severity, 10).toUpperCase()} ${plain(b.title)}${
                    b.filePath
                        ? ` (${plain(b.filePath)}${b.startLine ? ':' + b.startLine : ''})`
                        : ''
                }`,
                // Older servers send neither: no line, never a placeholder.
                // The precondition has its own line; a "Needs:" line that only
                // repeats it is left out.
                ...(b.needs &&
                (!b.precondition ||
                    !b.needs.startsWith('Needs:') ||
                    b.needs.slice(6).trim() !== b.precondition.trim())
                    ? [`    ${plain(b.needs, 260)}`]
                    : []),
                ...(b.precondition
                    ? [`    needs: ${plain(b.precondition, 260)}`]
                    : []),
                ...(second.length ? [`    ${second.join(' · ')}`] : []),
            ];
        }),
        ...((answer.blocking?.length ?? 0) > MAX_BLOCKING_SHOWN
            ? [`  and ${answer.blocking.length - MAX_BLOCKING_SHOWN} more`]
            : []),
    ];

    if (answer.result === 'pass' && answer.reason === 'clean') {
        const read = scan?.coverage
            ? `read ${n(scan.coverage.read)} of ${n(scan.coverage.total)} files, `
            : '';
        lines.push(
            `PASS ${repo}: ${read}scanned ${ageText(scan?.ageSeconds)} ago at ${sha7(scan?.commitSha)}. Code only.`,
        );
        return { exitCode: GATE_EXIT.pass, lines };
    }
    if (answer.result === 'fail') {
        const count = answer.blocking?.length ?? 0;
        lines.push(
            `FAIL ${repo}: ${count} verified ${plain(answer.failOn ?? ask.failOn, 10)} or higher issues. Fix them or dismiss them with a reason, then run a deep scan.`,
            ...blockingLines(),
        );
        if (
            scan?.staleness?.olderThanMaxAge ||
            scan?.staleness?.commitMatches === false
        )
            lines.push('The latest scan is also not the one you asked for.');
        return { exitCode: GATE_EXIT.fail, lines };
    }
    const unknown = (text: string) => {
        lines.push(`UNKNOWN ${repo}: ${text}`, ...concerns);
        return { exitCode: GATE_EXIT.couldNotDecide, lines };
    };
    if (answer.result === 'unknown') {
        switch (answer.reason) {
            case 'never-scanned':
                return unknown(
                    'never scanned. Run a deep scan of the default branch.',
                );
            case 'stale-scan':
                return unknown(
                    scan?.staleness?.commitMatches === false ||
                        (ask.commit && !scan?.commitSha)
                        ? `the latest scan is of ${sha7(scan?.commitSha)}, not ${plain(ask.commit ?? '', 40).slice(0, 7)}. Run a deep scan of the commit you release.`
                        : `the latest scan is ${ageText(scan?.ageSeconds)} old, older than ${plain(ask.maxAge ?? 'the limit', 20)}. Run a deep scan, then retry.`,
                );
            case 'partial-scan': {
                const cause = scan?.partialCause
                    ? (CAUSE_TEXT[scan.partialCause] ?? undefined)
                    : undefined;
                const read = scan?.coverage
                    ? `read ${n(scan.coverage.read)} of ${n(scan.coverage.total)} files`
                    : 'did not read all files';
                return unknown(
                    `the latest scan ${read}${cause ? ` (${cause})` : ''}. It cannot show the repository is clear.`,
                );
            }
            case 'report-not-clean':
                return unknown(
                    `the scan is clean for code, but the latest report has concerns: ${(answer.concerns ?? []).map((c) => plain(c.code, 40)).join(', ') || 'none named'}.`,
                );
        }
    }
    return {
        exitCode: GATE_EXIT.couldNotDecide,
        lines: [
            couldNotDecide(
                `the gate answered ${plain(String(answer.result), 20)} with reason ${plain(String(answer.reason), 40)}, which this CLI does not know. Update the CLI`,
            ),
        ],
    };
}

export const couldNotDecide = (reason: string) =>
    `COULD NOT DECIDE: ${reason}. The gate did not answer, so nothing was checked.`;

/** An answer this CLI can read: a known result, a reason, a blocking list. */
function readAnswer(value: unknown): SecurityGateAnswer {
    const a = value as Partial<SecurityGateAnswer> | null;
    if (
        !a ||
        typeof a !== 'object' ||
        !['pass', 'fail', 'unknown'].includes(a.result as string) ||
        typeof a.reason !== 'string'
    ) {
        throw new CommandError(
            'API_REQUEST_FAILED',
            'the answer could not be read',
            GATE_EXIT.couldNotDecide,
        );
    }
    return {
        ...a,
        blocking: Array.isArray(a.blocking) ? a.blocking : [],
    } as SecurityGateAnswer;
}

/**
 * The value of an option that was passed. Blank is an unset variable in a
 * script: an error, never the same as leaving the option out.
 */
function given(option: string, value: string): string {
    const sent = value.trim();
    if (!sent) {
        throw new CommandError(
            'INVALID_INPUT',
            `${option} was passed with no value`,
            GATE_EXIT.couldNotDecide,
        );
    }
    return sent;
}

async function resolveRepo(repo?: string): Promise<string> {
    if (repo !== undefined) return given('--repo', repo);
    const remote = await gitService.extractOrgRepo();
    if (!remote) {
        throw new CommandError(
            'INVALID_INPUT',
            'not in a Git repository with an origin remote. Pass --repo <owner/name>',
            GATE_EXIT.couldNotDecide,
        );
    }
    return `${remote.org}/${remote.repo}`;
}

async function resolveCommit(commit?: string): Promise<string | undefined> {
    if (commit === undefined) return undefined;
    const sent = given('--commit', commit);
    if (sent.toUpperCase() !== 'HEAD') return sent;
    const sha = await gitService.getHeadSha().catch(() => null);
    if (!sha) {
        throw new CommandError(
            'INVALID_INPUT',
            'HEAD could not be resolved here. Pass --commit <sha>',
            GATE_EXIT.couldNotDecide,
        );
    }
    return sha;
}

/** Runs the gate and sets the exit code; never maps an error to 0. */
export async function securityGateAction(options: GateOptions): Promise<void> {
    let outcome: GateOutcome;
    let raw: unknown;
    try {
        const failOn = (options.failOn ?? 'high').toLowerCase();
        if (!(SECURITY_GATE_SEVERITIES as readonly string[]).includes(failOn)) {
            throw new CommandError(
                'INVALID_INPUT',
                `--fail-on must be one of ${SECURITY_GATE_SEVERITIES.join(', ')}`,
                GATE_EXIT.couldNotDecide,
            );
        }
        const { teamKey } = await resolveTeamKeyAccess(MISSING_KEY_MESSAGE);
        const repo = await resolveRepo(options.repo);
        const commit = await resolveCommit(options.commit);
        const maxAge =
            options.maxAge === undefined
                ? undefined
                : given('--max-age', options.maxAge);
        const answer = readAnswer(
            await api.securityGate.gate(teamKey, {
                repository: repo,
                failOn,
                ...(commit ? { commit } : {}),
                ...(maxAge ? { maxAge } : {}),
            }),
        );
        raw = answer;
        outcome = describeGate(answer, {
            repo,
            failOn,
            commit,
            maxAge,
        });
    } catch (error) {
        const normalized = normalizeCommandError(error);
        const reason = normalized.message.replace(/[.\s]+$/, '');
        outcome = {
            exitCode: GATE_EXIT.couldNotDecide,
            lines: [couldNotDecide(reason)],
        };
        raw = { error: reason };
    }
    if (options.json) {
        process.stdout.write(
            `${JSON.stringify({ ...(raw as object), exitCode: outcome.exitCode }, null, 2)}\n`,
        );
    } else {
        const paint =
            outcome.exitCode === 0
                ? chalk.green
                : outcome.exitCode === 1
                  ? chalk.red
                  : chalk.yellow;
        const [head, ...rest] = outcome.lines;
        process.stdout.write(`${paint(head)}\n`);
        for (const line of rest) process.stdout.write(`${line}\n`);
        if (outcome.exitCode !== 0)
            process.stdout.write(`${chalk.dim(EXIT_CODES_LINE)}\n`);
        if (outcome.exitCode === 2 && outcome.lines.length === 1)
            cliError(chalk.dim('Nothing was decided: do not release on this.'));
    }
    if (outcome.exitCode !== 0) exitWithCode(outcome.exitCode);
}

export const securityCommand = new Command('security')
    .description('Deep Scan release checks (requires a team key)')
    .showHelpAfterError();

securityCommand
    .command('gate')
    .description(
        'Whether a repository may ship, as far as its deep scan knows, for code only. ' +
            EXIT_CODES_LINE,
    )
    .option(
        '--repo <repo>',
        'owner/name or id (default: the origin remote of this directory)',
    )
    .option(
        '--fail-on <severity>',
        'Lowest severity that fails: critical, high, medium or low',
        'high',
    )
    .option('--commit <sha>', 'Require a scan of this commit (a sha, or HEAD)')
    .option('--max-age <age>', 'Require a scan newer than this, like 24h')
    .option('--json', 'Print the answer as JSON, with the exit code')
    .action(securityGateAction);
