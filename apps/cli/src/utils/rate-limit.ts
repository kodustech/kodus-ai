import machineId from 'node-machine-id';
import crypto from 'crypto';
import os from 'os';
import chalk from 'chalk';
import { api } from '../services/api/index.js';
import { gitService } from '../services/git.service.js';
import type { TrialStatus } from '../types/trial.js';
import { cliInfo } from './logger.js';

const { machineIdSync } = machineId;

export async function getTrialIdentifier(): Promise<string> {
    try {
        const machineId = machineIdSync();
        const username = os.userInfo().username;

        let repoPath = '';
        try {
            repoPath = await gitService.getGitRoot();
        } catch {
            repoPath = process.cwd();
        }

        const raw = `${machineId}:${username}:${repoPath}`;
        return crypto
            .createHash('sha256')
            .update(raw)
            .digest('hex')
            .substring(0, 32);
    } catch {
        const fallback = `${os.hostname()}:${os.userInfo().username}:${Date.now()}`;
        return crypto
            .createHash('sha256')
            .update(fallback)
            .digest('hex')
            .substring(0, 32);
    }
}

export async function checkTrialStatus(): Promise<TrialStatus> {
    const fingerprint = await getTrialIdentifier();
    return api.trial.getStatus(fingerprint);
}

export function showTrialLimitPrompt(status: TrialStatus): void {
    // Full for everyone: this device may not have used a single review, so
    // its count says nothing about why it has to wait.
    if (status.limitReason === 'capacity') {
        const resetsAt = new Date(status.resetsAt);
        const when = Number.isNaN(resetsAt.getTime())
            ? 'later'
            : `after ${resetsAt.toLocaleTimeString()}`;
        cliInfo(`
${chalk.bold.yellow('⚡ Trial reviews are at capacity right now')}
   Try again ${when}, or sign up for free to review without this limit:
   ${chalk.dim('→')} ${chalk.cyan('kodus auth login')}
`);
        return;
    }

    const box = `
${chalk.yellow('╭──────────────────────────────────────────────────────────╮')}
${chalk.yellow('│')}  ${chalk.bold.yellow('⚡ Trial limit reached')} (${status.reviewsUsed}/${status.reviewsLimit} reviews)${' '.repeat(16)}${chalk.yellow('│')}
${chalk.yellow('│')}                                                          ${chalk.yellow('│')}
${chalk.yellow('│')}  Sign up for free to unlock:                             ${chalk.yellow('│')}
${chalk.yellow('│')}  ${chalk.green('✓')} Unlimited reviews                                    ${chalk.yellow('│')}
${chalk.yellow('│')}  ${chalk.green('✓')} Custom configurations                                ${chalk.yellow('│')}
${chalk.yellow('│')}  ${chalk.green('✓')} Review history                                       ${chalk.yellow('│')}
${chalk.yellow('│')}  ${chalk.green('✓')} Team integration                                     ${chalk.yellow('│')}
${chalk.yellow('│')}                                                          ${chalk.yellow('│')}
${chalk.yellow('│')}  ${chalk.dim('→')} ${chalk.cyan('kodus auth login')}                                     ${chalk.yellow('│')}
${chalk.yellow('╰──────────────────────────────────────────────────────────╯')}
`;

    cliInfo(box);
}
