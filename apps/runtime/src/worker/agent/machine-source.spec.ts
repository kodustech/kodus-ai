import type { ClaimSourceRequest, ClaimSourceResult } from '@libs/runtime/protocol';

import { machineSource } from './machine-source';

const RUN = '3f0e2c1b-1111-4222-8333-444455556666';

function platformOf(files: Record<string, string>) {
    const asked: string[] = [];
    return {
        asked,
        reader: {
            paths: async () => (asked.push('paths'), Object.keys(files)),
            readMany: async (paths: string[]) => (asked.push(...paths), new Map(paths.map((p) => [p, files[p] ?? null] as const))),
            read: async (path: string) => files[path] ?? null,
            singleReads: () => 0,
        },
    };
}

describe('the repository read on the base machine', () => {
    it('lists page by page once, reads again what an answer left out, and asks nothing of the platform', async () => {
        const platform = platformOf({});
        const sent: ClaimSourceRequest[] = [];
        const machine = machineSource(
            async (r): Promise<ClaimSourceResult> => {
                sent.push(r);
                if (r.op === 'tree') return r.offset === 0 ? { paths: ['a.ts', 'b.ts'], next: 2 } : { paths: ['c.ts'] };
                const [first] = r.paths!;
                return { files: [first === 'none.ts' ? { path: first } : { path: first, text: `text of ${first}` }] };
            },
            platform.reader,
            RUN,
        );
        expect(await Promise.all([machine.paths(), machine.paths()])).toEqual([['a.ts', 'b.ts', 'c.ts'], ['a.ts', 'b.ts', 'c.ts']]);
        expect(sent).toHaveLength(2);
        expect(await machine.readMany(['a.ts', './b.ts', 'none.ts', '../out.ts'], 100)).toEqual(
            new Map([['../out.ts', null], ['a.ts', 'text of a.ts'], ['./b.ts', 'text of b.ts'], ['none.ts', null]]),
        );
        expect(platform.asked).toEqual([]);
    });

    it('hides what a secret file holds, as the platform reader does', async () => {
        const machine = machineSource(async (r) => ({ files: r.paths!.map((path) => ({ path, text: path === '.env' ? 'TOKEN=hunter2hunter2' : 'db_password: hunter2hunter2' })) }), platformOf({}).reader, RUN);
        const texts = await machine.readMany(['.env', 'config.yml'], 1_000);
        expect(texts.get('.env')).toContain('TOKEN');
        expect(JSON.stringify([...texts])).not.toContain('hunter2');
    });

    it('takes a call it does not answer to the platform, and stops asking after three', async () => {
        const platform = platformOf({ 'a.ts': 'from the platform' });
        let calls = 0;
        const machine = machineSource(async () => (calls++, undefined), platform.reader, RUN);
        expect(await machine.read('a.ts', 100)).toBe('from the platform');
        expect(await machine.grep('createOrder', {})).toBeNull();
        expect(await machine.paths()).toEqual(['a.ts']);
        expect(await machine.read('a.ts', 100)).toBe('from the platform');
        expect(calls).toBe(3);
    });

    it('goes on after one call that failed', async () => {
        const platform = platformOf({ 'a.ts': 'from the platform' });
        let calls = 0;
        const machine = machineSource(async (r) => (calls++ === 0 ? undefined : { files: [{ path: r.paths![0], text: 'from the machine' }] }), platform.reader, RUN);
        expect([await machine.read('a.ts', 100), await machine.read('a.ts', 100)]).toEqual(['from the platform', 'from the machine']);
    });

    it('takes a search that found nothing as an answer: the cell leaves the empty list out', async () => {
        const platform = platformOf({});
        let calls = 0;
        const machine = machineSource(async () => (calls++, { scanned: 45_000 }), platform.reader, RUN);
        for (let i = 0; i < 5; i++) expect(await machine.grep(`nothing-${i}`, {})).toEqual({ paths: [], scanned: 45_000, truncated: false });
        expect(calls).toBe(5);
        expect(platform.asked).toEqual([]);
    });

    it('takes a listing that is not whole to the platform, once, and goes on searching the machine', async () => {
        const platform = platformOf({ 'a.ts': '' });
        const ops: string[] = [];
        const machine = machineSource(async (r) => (ops.push(r.op), r.op === 'tree' ? { truncated: true } : { scanned: 3 }), platform.reader, RUN);
        for (let i = 0; i < 4; i++) expect(await machine.paths()).toEqual(['a.ts']);
        expect(await machine.grep('createOrder', {})).toEqual({ paths: [], scanned: 3, truncated: false });
        expect(ops).toEqual(['tree', 'grep']);
    });

    it('marks a text the machine cut, and asks the platform for a file it could not read', async () => {
        const platform = platformOf({ 'closed.ts': 'from the platform' });
        const machine = machineSource(async () => ({ files: [{ path: 'long.ts', text: 'abc', cut: true }, { path: 'closed.ts', cut: true }, { path: 'none.ts' }] }), platform.reader, RUN);
        expect(await machine.readMany(['long.ts', 'closed.ts', 'none.ts'], 100)).toEqual(new Map([['long.ts', 'abc\n[cut at 3 bytes]'], ['none.ts', null], ['closed.ts', 'from the platform']]));
        expect(platform.asked).toEqual(['closed.ts']);
    });

    it('keeps two calls in flight: a claim takes four steps, the planner runs commands beside them', async () => {
        let now = 0;
        let most = 0;
        const machine = machineSource(async () => {
            most = Math.max(most, ++now);
            await new Promise((r) => setTimeout(r, 2));
            now--;
            return { paths: ['a.ts'], scanned: 1 };
        }, platformOf({}).reader, RUN);
        const found = await Promise.all(Array.from({ length: 9 }, () => machine.grep('createOrder', { ignoreCase: true })));
        expect(found).toEqual(Array.from({ length: 9 }, () => ({ paths: ['a.ts'], scanned: 1, truncated: false })));
        expect(most).toBe(2);
    });
});
