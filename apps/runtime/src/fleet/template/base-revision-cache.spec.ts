import { baseRevisionCache } from './base-revision-cache';

describe('baseRevisionCache', () => {
    it('reads a base once per window, then again after it', async () => {
        let at = 0;
        const get = jest.fn(async () => ({ name: 'kodus-cell-dev', state: 'ready' as const, revision: '4' }));
        const of = baseRevisionCache({ get }, 60_000, () => at);
        await expect(of('kodus-cell-dev')).resolves.toBe('4');
        await expect(of('kodus-cell-dev')).resolves.toBe('4');
        expect(get).toHaveBeenCalledTimes(1);
        at = 60_000;
        await of('kodus-cell-dev');
        expect(get).toHaveBeenCalledTimes(2);
    });

    it('does not keep a read that failed', async () => {
        const get = jest.fn().mockRejectedValueOnce(new Error('provider down')).mockResolvedValueOnce({ name: 'b', state: 'ready', revision: '5' });
        const of = baseRevisionCache({ get }, 60_000, () => 0);
        await expect(of('b')).rejects.toThrow('provider down');
        await expect(of('b')).resolves.toBe('5');
    });

    it('is null without an image port or for a base the provider does not list', async () => {
        await expect(baseRevisionCache(undefined, 60_000)('b')).resolves.toBeNull();
        await expect(baseRevisionCache({ get: async () => null }, 60_000)('b')).resolves.toBeNull();
    });
});
