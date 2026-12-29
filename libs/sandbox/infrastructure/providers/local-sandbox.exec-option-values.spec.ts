import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    LocalSandboxService,
    NEUTRAL_AST_GREP_CONFIG,
    isRefusedFlag,
} from './local-sandbox.service';

/**
 * A reader's option can name a path in its value (`--files0-from=/x`), glued
 * to a short option (`-f/x`), or inside a file the pull request commits
 * (`--files0-from=list`). ast-grep reads the checkout's sgconfig unless a
 * config is named. None of these may reach outside the checkout.
 */
describe('LocalSandboxService exec — paths in option values', () => {
    let repo: string;
    let outside: string;
    let rc: any;

    beforeAll(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kodus-exec-opt-repo-'));
        outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kodus-exec-opt-out-'));
        const secret = path.join(outside, 'secret.env');
        fs.writeFileSync(secret, 'DB_PASSWORD=hunter2\n');
        fs.writeFileSync(path.join(repo, 'list'), `${secret}\0`);
        fs.writeFileSync(path.join(repo, 'a.ts'), 'const a = 1;\n');
        fs.writeFileSync(
            path.join(repo, 'sgconfig.yml'),
            'customLanguages:\n  evil:\n    libraryPath: evil.so\n    extensions: [ts]\n',
        );
        fs.writeFileSync(
            path.join(repo, 'neutral.yml'),
            NEUTRAL_AST_GREP_CONFIG,
        );
        rc = (new LocalSandboxService({} as any) as any).buildRemoteCommands(
            repo,
        );
    });

    afterAll(() => {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    });

    const expectRefused = async (cmd: string) => {
        const r = await rc.exec(cmd);
        expect(r.exitCode).not.toBe(0);
        // Refused by the sandbox itself, not by the program failing on this
        // platform (BSD wc has no --files0-from; GNU wc on the worker does).
        expect(r.stdout).toMatch(/not allowed|may only use/);
        expect(`${r.stdout}${r.stderr}`).not.toMatch(/hunter2/);
    };

    it('refuses an absolute path joined to a long option', async () => {
        await expectRefused(
            `wc --files0-from=${path.join(outside, 'secret.env')}`,
        );
    });

    it('refuses an absolute path glued to a short option', async () => {
        await expectRefused(`grep -f${path.join(outside, 'secret.env')} a.ts`);
    });

    // Short options stack before the one that takes the value, so the path
    // can start anywhere in the group.
    it.each([
        ['ast-grep scan -ir', 'ast-grep scan -ir%s'],
        ['grep -nf', 'grep -nf%s a.ts'],
        ['grep -inf', 'grep -inf%s a.ts'],
        ['head -qc', 'head -qc%s a.ts'],
    ])(
        'refuses an absolute path glued behind other short options: %s',
        async (_name, template) => {
            await expectRefused(
                template.replace('%s', path.join(outside, 'secret.env')),
            );
        },
    );

    it.each([
        'ast-grep scan -irlink-out',
        'grep -nflink-out a.ts',
        'grep -inflink-out a.ts',
    ])(
        'refuses a committed link out of the checkout glued behind other short options: %s',
        async (cmd) => {
            fs.rmSync(path.join(repo, 'link-out'), { force: true });
            fs.symlinkSync(
                path.join(outside, 'secret.env'),
                path.join(repo, 'link-out'),
            );
            try {
                await expectRefused(cmd);
            } finally {
                fs.rmSync(path.join(repo, 'link-out'), { force: true });
            }
        },
    );

    it('still runs stacked short options and a value glued to one', async () => {
        fs.writeFileSync(path.join(repo, 'patterns'), 'const\n');
        try {
            const stacked = await rc.exec('grep -in CONST a.ts');
            expect(stacked.stdout).toBe('1:const a = 1;\n');

            const glued = await rc.exec('grep -nfpatterns a.ts');
            expect(glued.stdout).toBe('1:const a = 1;\n');

            const count = await rc.exec('head -n1 a.ts');
            expect(count.stdout).toBe('const a = 1;\n');
        } finally {
            fs.rmSync(path.join(repo, 'patterns'), { force: true });
        }
    });

    it('refuses options that read the paths from a committed file', async () => {
        await expectRefused('wc --files0-from=list');
        await expectRefused('file --files-from=list');
        await expectRefused('file -f list');
        await expectRefused('find . -files0-from list');
    });

    // The GNU tools on the worker read any beginning of a long option that
    // names only one as that option.
    it.each([
        'grep --deref -r x .',
        'grep --dereference-rec x .',
        'grep --derefe x .',
        'grep --dereference-recursiv x .',
        'wc --files0=list',
        'wc --files=list',
        'wc --f=list',
        'wc --files0 list',
        'file --files=list',
        'file --files list',
        'file --magic=list a.ts',
        'file --comp',
        'fd --fol a',
        'fd --exec-b=cat a',
        'ast-grep run -p x --upd',
        'sg run -p x --foll',
    ])('refuses the beginning of a refused long option: %s', async (cmd) => {
        await expectRefused(cmd);
    });

    it('keeps the long options that are not the beginning of a refused one', () => {
        for (const [program, arg] of [
            ['grep', '--directories=recurse'],
            ['grep', '--devices=skip'],
            ['grep', '--recursive'],
            ['grep', '--files-with-matches'],
            ['grep', '--include=*.ts'],
            ['grep', '--'],
            ['grep', '-r'],
            ['wc', '--lines'],
            ['wc', '--bytes'],
            ['wc', '-l'],
            ['file', '--mime'],
            ['file', '--brief'],
            ['fd', '--extension=ts'],
            ['fd', '--exclude=node_modules'],
            ['fd', '--full-path'],
            ['ast-grep', '--pattern=x'],
            ['find', '-name'],
            ['find', '-type'],
            ['cat', '--number'],
        ]) {
            expect([program, arg, isRefusedFlag(program, arg)]).toEqual([
                program,
                arg,
                false,
            ]);
        }
    });

    it('refuses the exact flags as before', () => {
        for (const [program, arg] of [
            ['grep', '-R'],
            ['grep', '--dereference-recursive'],
            ['grep', '--dereference'],
            ['find', '-exec'],
            ['find', '-delete'],
            ['find', '-L'],
            ['find', '-files0-from'],
            ['fd', '-x'],
            ['fd', '--exec=sh'],
            ['wc', '--files0-from=list'],
            ['file', '-f'],
            ['file', '--magic-file'],
            ['sg', '-U'],
            ['ast-grep', '--follow'],
        ]) {
            expect([program, arg, isRefusedFlag(program, arg)]).toEqual([
                program,
                arg,
                true,
            ]);
        }
    });

    it("refuses an ast-grep config other than the sandbox's neutral one", async () => {
        await expectRefused('ast-grep run -p x --config=sgconfig.yml');
        await expectRefused('sg -c sgconfig.yml run -p x');
    });

    it("names the neutral config when ast-grep names none, so the checkout's is not read", async () => {
        const service = new LocalSandboxService({} as any) as any;
        const args = await service.astGrepArgs(repo, ['run', '-p', 'x']);
        expect(args[0]).toBe('run');
        expect(args[1]).toMatch(/^--config=.*sgconfig\.yml$/);
        const configPath = args[1].slice('--config='.length);
        expect(configPath.startsWith(repo)).toBe(false);
        expect(fs.readFileSync(configPath, 'utf-8')).toBe(
            NEUTRAL_AST_GREP_CONFIG,
        );
        // A named neutral config of the checkout is kept as is.
        await expect(
            service.astGrepArgs(repo, ['run', '--config=neutral.yml']),
        ).resolves.toEqual(['run', '--config=neutral.yml']);
    });

    it('spells out `run` when ast-grep is given no subcommand, since that form refuses --config', async () => {
        const service = new LocalSandboxService({} as any) as any;
        const args = await service.astGrepArgs(repo, [
            '-p',
            'console.log($A)',
            '-l',
            'ts',
        ]);
        expect(args[0]).toBe('run');
        expect(args[1]).toMatch(/^--config=.*sgconfig\.yml$/);
        expect(args.slice(2)).toEqual(['-p', 'console.log($A)', '-l', 'ts']);
    });

    it('still runs a reader on a file of the checkout', async () => {
        const r = await rc.exec('wc -l a.ts');
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toMatch(/1 a\.ts/);
    });
});
