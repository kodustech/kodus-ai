import {
    classifyCleanupError,
    isFinalCleanupOutcome,
} from './webhook-cleanup.type';

describe('classifyCleanupError', () => {
    it.each([
        [{ status: 401 }, 'auth_revoked'],
        [{ response: { status: 403 } }, 'auth_revoked'],
        [{ cause: { response: { status: 404 } } }, 'already_absent'],
        [{ statusCode: 410 }, 'already_absent'],
        [{ status: 500 }, 'transient_error'],
        [{ response: { status: 429 } }, 'transient_error'],
        [new Error('socket hang up'), 'transient_error'],
    ])('%j → %s', (error, outcome) => {
        expect(classifyCleanupError(error)).toBe(outcome);
    });

    it('treats only transient errors as needing a retry', () => {
        expect(isFinalCleanupOutcome('transient_error')).toBe(false);
        expect(isFinalCleanupOutcome('auth_revoked')).toBe(true);
        expect(isFinalCleanupOutcome('kept_shared')).toBe(true);
    });
});

describe('cleanupRepositoryHooks', () => {
    it('keeps shared hooks, removes ours, and classifies each failure on its own', async () => {
        const { cleanupRepositoryHooks } = jest.requireActual(
            './webhook-cleanup.type',
        );
        const removeOne = jest.fn(async (repo: { id: string }) => {
            if (repo.id === 'gone') return 'already_absent';
            if (repo.id === 'revoked') throw { status: 403, message: 'nope' };
            if (repo.id === 'flaky') throw new Error('timeout');
            return 'removed';
        });

        const results = await cleanupRepositoryHooks({
            repositories: ['shared', 'ours', 'gone', 'revoked', 'flaky'].map(
                (id) => ({ id }),
            ),
            hookedElsewhere: new Set(['shared']),
            labelOf: (r: { id: string }) => `acme/${r.id}`,
            removeOne,
        });

        expect(results.map((r: any) => [r.target, r.outcome])).toEqual([
            ['shared', 'kept_shared'],
            ['ours', 'removed'],
            ['gone', 'already_absent'],
            ['revoked', 'auth_revoked'],
            ['flaky', 'transient_error'],
        ]);
        expect(removeOne).not.toHaveBeenCalledWith({ id: 'shared' });
    });
});
