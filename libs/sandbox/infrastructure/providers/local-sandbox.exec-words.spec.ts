import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { LocalSandboxService, parsePipeline } from './local-sandbox.service';

/** How the review tools quote a value before handing a command to `exec`. */
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The local sandbox does not run a shell: it splits the command itself and
 * validates each word. The split must agree with the quoting its callers use,
 * or a quote inside a value would turn the rest of it into more words and
 * more programs.
 */
describe('LocalSandboxService exec — words and programs of a command', () => {
    const stagesOf = (command: string) => {
        const parsed = parsePipeline(command);
        if ('unsupported' in parsed) throw new Error(parsed.unsupported);
        return parsed.stages;
    };

    it.each([
        "it's",
        "zz' | cat a.ts | grep -c zz -- '.",
        "' | cat a.ts '",
        "''",
        "'",
        `a "b" 'c'`,
        'a | b',
        'a ; b && c > d < e',
        '2>&1',
        'a\\b',
        "\\'",
        '$A.query($B)',
        '',
        ' leading and trailing ',
    ])('reads a quoted value back as one word: %j', (value) => {
        const argv = ['ast-grep', 'run', '--pattern', value, '.'];

        expect(stagesOf(argv.map(shellQuote).join(' '))).toEqual([argv]);
    });

    it('splits words, quotes and programs', () => {
        expect(
            stagesOf(
                `grep -n --include='*.ts' "two words" src 2>&1 | head -n 5`,
            ),
        ).toEqual([
            ['grep', '-n', '--include=*.ts', 'two words', 'src'],
            ['head', '-n', '5'],
        ]);
    });

    it('keeps a backslash that is not before a quote', () => {
        expect(stagesOf('grep -n a\\.b ..\\x "c\\d" \'e\\f\'')).toEqual([
            ['grep', '-n', 'a\\.b', '..\\x', 'c\\d', 'e\\f'],
        ]);
    });

    it.each([
        'cat a.ts > out',
        'cat a.ts >> out',
        'cat < a.ts',
        'cat a.ts; cat b.ts',
        'cat a.ts && cat b.ts',
        'cat a.ts || cat b.ts',
        'cat a.ts &',
        "cat 'a.ts",
        'cat "a.ts',
        "cat a.ts 2>&1'",
    ])('refuses %j', (command) => {
        expect(parsePipeline(command)).toHaveProperty('unsupported');
    });

    describe('through exec', () => {
        let repo: string;
        let rc: any;

        beforeAll(() => {
            repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kodus-exec-words-'));
            fs.writeFileSync(path.join(repo, 'a.ts'), 'const a = 1;\n');
            fs.writeFileSync(path.join(repo, "it's.ts"), 'const b = 2;\n');
            rc = (
                new LocalSandboxService({} as any) as any
            ).buildRemoteCommands(repo);
        });

        afterAll(() => {
            fs.rmSync(repo, { recursive: true, force: true });
        });

        it('a quote inside a quoted value does not start another program', async () => {
            // One program with one odd pattern: nothing matches, and `cat`
            // never runs.
            const value = "zz' | cat a.ts | grep -c const -- '.";
            const result = await rc.exec(
                ['grep', '-c', '-e', value, 'a.ts'].map(shellQuote).join(' '),
            );

            expect(result.stdout).toBe('0\n');
        });

        it('reads a file whose name holds a quote', async () => {
            const result = await rc.exec(`cat ${shellQuote("it's.ts")}`);

            expect(result.stdout).toBe('const b = 2;\n');
        });
    });
});
