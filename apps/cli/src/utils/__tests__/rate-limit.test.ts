import chalk from 'chalk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const printed: string[] = [];
vi.mock('../logger.js', () => ({
    cliInfo: (...args: unknown[]) => printed.push(args.join(' ')),
}));
vi.mock('../../services/api/index.js', () => ({ api: {} }));
vi.mock('../../services/git.service.js', () => ({ gitService: {} }));

const { showTrialLimitPrompt } = await import('../rate-limit.js');

const status = {
    fingerprint: 'fp',
    reviewsLimit: 2,
    filesLimit: 10,
    linesLimit: 500,
    resetsAt: '2026-12-15T01:00:00.000Z',
    isLimited: true,
};

describe('showTrialLimitPrompt', () => {
    beforeEach(() => {
        printed.length = 0;
    });

    it('says trial reviews are at capacity, not that this device used its reviews', () => {
        showTrialLimitPrompt({
            ...status,
            reviewsUsed: 0,
            limitReason: 'capacity',
        });

        const time = new Date(status.resetsAt).toLocaleTimeString();
        expect(printed).toEqual([
            `
${chalk.bold.yellow('⚡ Trial reviews are at capacity right now')}
   Try again after ${time}, or sign up for free to review without this limit:
   ${chalk.dim('→')} ${chalk.cyan('kodus auth login')}
`,
        ]);
    });

    it('shows the count when this device used its reviews', () => {
        showTrialLimitPrompt({
            ...status,
            reviewsUsed: 2,
            limitReason: 'quota',
        });

        expect(printed).toHaveLength(1);
        expect(printed[0].split('\n')[2]).toBe(
            `${chalk.yellow('│')}  ${chalk.bold.yellow('⚡ Trial limit reached')} (2/2 reviews)${' '.repeat(16)}${chalk.yellow('│')}`,
        );
    });

    it('shows the same count when the API does not send a reason', () => {
        showTrialLimitPrompt({ ...status, reviewsUsed: 2 });
        const withoutReason = [...printed];
        printed.length = 0;

        showTrialLimitPrompt({
            ...status,
            reviewsUsed: 2,
            limitReason: 'quota',
        });

        expect(withoutReason).toEqual(printed);
    });
});
