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

        const output = printed.join('\n');
        expect(output).toContain('at capacity');
        expect(output).not.toContain('0/2');
        expect(output).not.toContain('limit reached');
    });

    it('shows the count when this device used its reviews', () => {
        showTrialLimitPrompt({
            ...status,
            reviewsUsed: 2,
            limitReason: 'quota',
        });

        expect(printed.join('\n')).toContain('Trial limit reached');
        expect(printed.join('\n')).toContain('2/2 reviews');
    });

    it('treats an API that does not send the reason as the quota', () => {
        showTrialLimitPrompt({ ...status, reviewsUsed: 2 });

        expect(printed.join('\n')).toContain('Trial limit reached');
    });
});
