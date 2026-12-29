import { existsSync } from 'fs';
import { join } from 'path';
import {
    ConflictException,
    ForbiddenException,
    NotFoundException,
} from '@nestjs/common';
import { signRunToken } from '../domain/run-token';
import {
    BASE_SHA,
    clock,
    config,
    NOW,
    OTHER_ORG,
    run,
    SECRET,
    SHA,
    storeWith,
} from './fixtures';
const load = () => {
    const file = join(
        __dirname,
        '../application/use-cases/planner-source.use-case.ts',
    );
    expect(existsSync(file)).toBe(true);
    return require(file).RuntimePlannerSourceUseCase;
};
async function setup() {
    const r = run({ state: 'testing' });
    const auth = (patch = {}) =>
        `Bearer ${signRunToken({ runId: r.runId, attempt: r.attempt, organizationId: r.organizationId, teamId: r.teamId, repositoryId: r.repositoryId, prNumber: r.prNumber, exp: NOW.getTime() / 1000 + 3600, ...patch }, SECRET)}`;
    const git = {
        getPullRequestHead: jest.fn(async () => ({ headSha: r.headSha })),
        getPullRequestDiff: jest.fn(async () => ({
            files: [
                { path: 'changed.ts', status: 'modified', patch: '+changed' },
            ],
            truncated: false,
        })),
        listFilesAtCommit: jest.fn(async () => ['changed.ts', 'base-only.ts']),
        listFileCommits: jest.fn(async () => [
            {
                sha: 'e'.repeat(40),
                date: '2026-01-02T00:00:00Z',
                message: 'fix: one\n\nbody',
            },
        ]),
        readFileAtCommit: jest.fn(async (i: any) =>
            i.path === '.env'
                ? 'TOKEN=supersecret\nPORT=3000'
                : 'source at exact commit',
        ),
    };
    const uc = new (load())(config(), clock, await storeWith(r), git);
    const scope = { runId: r.runId, attempt: r.attempt };
    const call = (body: unknown, authorization = auth()) =>
        uc.execute({ authorization, body: { v: 1, scope, ...(body as any) } });
    return { uc, git, r, auth, call, scope };
}
describe('product-scoped planner source', () => {
    it('reads the history of a changed file at the base commit, and of no other file', async () => {
        const h = await setup();
        expect(
            await h.call({ op: 'history', path: 'changed.ts', limit: 5 }),
        ).toEqual({
            commits: [
                {
                    sha: 'e'.repeat(40),
                    date: '2026-01-02T00:00:00Z',
                    subject: 'fix: one',
                },
            ],
        });
        expect(h.git.listFileCommits).toHaveBeenCalledWith(
            expect.objectContaining({
                sha: BASE_SHA,
                repositoryId: h.r.repositoryId,
                path: 'changed.ts',
                limit: 5,
            }),
        );
        await expect(
            h.call({ op: 'history', path: 'base-only.ts', limit: 5 }),
        ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('pages the base tree and reads many base files as single reads show them, never a path outside the repository', async () => {
        const h = await setup();
        const many = Array.from({ length: 5_001 }, (_, i) => `src/f${i}.ts`);
        h.git.listFilesAtCommit.mockResolvedValue(many);
        const first: any = await h.call({ op: 'tree', offset: 0 });
        expect(first).toMatchObject({ next: 5_000 });
        const second: any = await h.call({ op: 'tree', offset: first.next });
        expect([...first.paths, ...second.paths]).toEqual(many);
        expect(second.next).toBeUndefined();
        const got: any = await h.call({
            op: 'files',
            paths: ['.env', 'a.ts', '../out.ts'],
            maxBytes: 1000,
        });
        expect(JSON.stringify(got)).not.toContain('supersecret');
        expect(got.files.map((f: any) => [f.path, f.text === null])).toEqual(
            expect.arrayContaining([
                ['.env', false],
                ['a.ts', false],
                ['../out.ts', true],
            ]),
        );
        expect(h.git.readFileAtCommit).toHaveBeenCalledWith(
            expect.objectContaining({
                sha: BASE_SHA,
                repositoryId: h.r.repositoryId,
            }),
        );
        expect(h.git.readFileAtCommit).not.toHaveBeenCalledWith(
            expect.objectContaining({ path: '../out.ts' }),
        );
        await expect(
            h.call({
                op: 'files',
                side: 'head',
                paths: ['a.ts'],
                maxBytes: 10,
            }),
        ).rejects.toThrow('Invalid planner source request');
        await expect(
            h.call(
                { op: 'files', paths: ['a.ts'], maxBytes: 10 },
                h.auth({ organizationId: OTHER_ORG }),
            ),
        ).rejects.toThrow();
        await expect(
            h.call(
                { op: 'tree', offset: 0 },
                h.auth({ organizationId: OTHER_ORG }),
            ),
        ).rejects.toThrow();
    });

    it('lists a repository of tens of thousands of files, page by page, and refuses one past the bound', async () => {
        const h = await setup();
        const all = Array.from({ length: 45_000 }, (_, i) => `packages/some-long-package-name/src/module-${i}/index.ts`);
        h.git.listFilesAtCommit.mockResolvedValue(all);
        const got: string[] = [];
        for (let offset: number | undefined = 0; offset !== undefined; ) {
            const page: any = await h.call({ op: 'tree', offset });
            got.push(...page.paths);
            offset = page.next;
        }
        expect(got).toEqual(all);
        const large = await setup();
        large.git.listFilesAtCommit.mockResolvedValue(Array.from({ length: 100_001 }, (_, i) => `f${i}.ts`));
        await expect(large.call({ op: 'tree', offset: 0 })).rejects.toThrow();
    });

    it('answers what fits of a batch, always at least one file', async () => {
        const h = await setup();
        h.git.readFileAtCommit.mockResolvedValue('x'.repeat(150_000));
        const got: any = await h.call({
            op: 'files',
            paths: ['a.ts', 'b.ts', 'c.ts'],
            maxBytes: 200_000,
        });
        expect(got.files).toHaveLength(1);
        // Alone past the answer's bound once escaped: cut, not refused.
        h.git.readFileAtCommit.mockResolvedValue('"\n'.repeat(120_000));
        const big: any = await h.call({
            op: 'files',
            paths: ['d.ts'],
            maxBytes: 256 * 1024,
        });
        expect(big.files[0].text).toContain('[cut]');
    });

    it('reads exact base/head commits without allowing caller-selected repositories or SHAs', async () => {
        const h = await setup();
        expect(await h.call({ op: 'context' })).toMatchObject({
            repositoryName: h.r.repositoryName,
            baseSha: BASE_SHA,
            headSha: SHA,
        });
        await h.call({
            op: 'read',
            side: 'base',
            path: 'base-only.ts',
            maxBytes: 1024,
        });
        expect(h.git.readFileAtCommit).toHaveBeenLastCalledWith(
            expect.objectContaining({
                sha: BASE_SHA,
                repositoryId: h.r.repositoryId,
                path: 'base-only.ts',
            }),
        );
        await h.call({
            op: 'read',
            side: 'head',
            path: 'changed.ts',
            maxBytes: 1024,
        });
        expect(h.git.readFileAtCommit).toHaveBeenLastCalledWith(
            expect.objectContaining({ sha: SHA, path: 'changed.ts' }),
        );
        await expect(
            h.call({
                op: 'read',
                side: 'head',
                path: 'base-only.ts',
                maxBytes: 1024,
            }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
            h.call({
                op: 'read',
                side: 'base',
                path: 'changed.ts',
                sha: 'f'.repeat(40),
                maxBytes: 1024,
            }),
        ).rejects.toThrow();
    });
    it('refuses another org, attempt, traversal and an active PR that moved before trusted head-file discovery', async () => {
        const h = await setup();
        await expect(
            h.call({ op: 'context' }, h.auth({ organizationId: OTHER_ORG })),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
            h.call({ op: 'context' }, h.auth({ teamId: 'other-team' })),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
            h.uc.execute({
                authorization: h.auth(),
                body: {
                    v: 1,
                    scope: { ...h.scope, attempt: 2 },
                    op: 'context',
                },
            }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
            h.call({
                op: 'read',
                side: 'base',
                path: '../../secret',
                maxBytes: 1024,
            }),
        ).rejects.toThrow();
        h.git.getPullRequestHead.mockResolvedValueOnce({
            headSha: 'c'.repeat(40),
        });
        await expect(h.call({ op: 'context' })).rejects.toBeInstanceOf(
            ConflictException,
        );
    });
    it('withholds secret file values and bounds repository listings and read data', async () => {
        const h = await setup();
        const env = await h.call({
            op: 'read',
            side: 'base',
            path: '.env',
            maxBytes: 1024,
        });
        expect(JSON.stringify(env)).not.toContain('supersecret');
        expect(env).toMatchObject({ text: expect.stringContaining('TOKEN') });
        await expect(
            h.call({
                op: 'read',
                side: 'base',
                path: 'changed.ts',
                maxBytes: 2_000_000,
            }),
        ).rejects.toThrow();
        const out = await h.call({ op: 'list', side: 'base', path: '' });
        expect(out).toEqual({ entries: ['base-only.ts', 'changed.ts'] });
    });
    it('never exposes raw Git diagnostics in a source context failure', async () => {
        const h = await setup();
        h.git.getPullRequestHead.mockRejectedValueOnce(
            new Error('PRIVATE_GIT_DIAGNOSTIC'),
        );
        const error = await h.call({ op: 'context' }).catch((e: unknown) => e);
        expect(error.getStatus()).toBe(502);
        expect(JSON.stringify(error.getResponse())).not.toContain(
            'PRIVATE_GIT_DIAGNOSTIC',
        );
    });
});

describe('a batch of base files', () => {
    const files = ['a.ts', 'gen/big.ts', 'b.ts'];
    it.each([(p: string) => `${p} is 2000000 bytes, more than 1048576`, (p: string) => `${p} is larger than 1048576 bytes`, (p: string) => `File ${p} is larger than 1048576 bytes`])('keeps the readable ones when one is too large, and says how many calls it took', async (words) => {
        const h = await setup();
        h.git.readFileAtCommit.mockImplementation(async (i: any) => {
            if (i.path === 'gen/big.ts') throw new Error(words(i.path));
            return 'text';
        });
        const out = (await h.call({ op: 'files', paths: files, maxBytes: 1000 })) as any;
        expect(Object.fromEntries(out.files.map((f: any) => [f.path, f.text]))).toEqual({ 'a.ts': 'text', 'gen/big.ts': null, 'b.ts': 'text' });
        expect(out.singleReads).toBe(3);
    });
    it('still fails when the platform does', async () => {
        const h = await setup();
        h.git.readFileAtCommit.mockRejectedValue(new Error('502 from the platform'));
        await expect(h.call({ op: 'files', paths: files, maxBytes: 1000 })).rejects.toThrow('Repository source unavailable');
    });
});
