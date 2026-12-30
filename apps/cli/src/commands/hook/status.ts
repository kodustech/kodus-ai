import chalk from 'chalk';
import fs from 'fs/promises';
import path from 'path';
import { gitService } from '../../services/git.service.js';
import { isHookOutdated, KODUS_MARKER } from './install.js';
import { exitWithCode } from '../../utils/cli-exit.js';
import { cliError, cliInfo } from '../../utils/logger.js';

export async function statusAction(): Promise<void> {
    const isRepo = await gitService.isGitRepository();
    if (!isRepo) {
        cliError(chalk.red('Error: Not a git repository.'));
        exitWithCode(1);
    }

    const hookPath = path.join(await gitService.getHooksDir(), 'pre-push');

    let content: string;
    try {
        content = await fs.readFile(hookPath, 'utf-8');
    } catch {
        cliInfo(chalk.yellow('Pre-push hook: not installed'));
        return;
    }

    if (!content.includes(KODUS_MARKER)) {
        cliInfo(chalk.yellow('Pre-push hook: installed (not by kodus)'));
        return;
    }

    cliInfo(chalk.green('Pre-push hook: installed'));

    // Parse config from hook script
    const failOnMatch = content.match(/--fail-on\s+(\S+)/);
    const hasFast = content.includes('--fast');

    cliInfo(chalk.dim(`  Fail on: ${failOnMatch?.[1] ?? 'unknown'}`));
    cliInfo(chalk.dim(`  Fast mode: ${hasFast ? 'yes' : 'no'}`));
    cliInfo(chalk.dim(`  Path: ${hookPath}`));

    const failOn = failOnMatch?.[1] ?? 'critical';
    if (isHookOutdated(content, failOn, hasFast)) {
        cliInfo(
            chalk.yellow(
                '  The script is outdated: it is not the one this version of kodus installs.',
            ),
        );
        cliInfo(
            chalk.yellow(
                `  Refresh it (local edits are replaced): kodus hook install --fail-on ${failOn}${hasFast ? '' : ' --no-fast'}`,
            ),
        );
    }
}
