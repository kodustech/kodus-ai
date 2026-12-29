import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

/**
 * Every place the Deep Scan reads a repository, counted per file and kind.
 * A read that feeds a prompt must go through the deny-list and the data
 * record (data-manifest.ts); one that does not must say why. A new read
 * fails here until someone classifies it.
 *
 *  - "prompt": the text reaches a model prompt; denied and recorded.
 *  - "local": compared or parsed here, never sent (or sent only as masked
 *    facts and counts); not part of the record.
 *  - "names": file names, git metadata, or a command that runs tests.
 */
type Kind =
    | 'remoteCommands'
    | 'sandboxRun'
    | 'getFileContentAtRef'
    | 'runReadingExit'
    | 'runCommand';

const PATTERNS: Record<Kind, RegExp> = {
    remoteCommands: /\bremoteCommands\b/g,
    sandboxRun: /\bsandbox \??\. run \(/g,
    getFileContentAtRef: /getFileContentAtRef/g,
    runReadingExit: /\brunReadingExit \(/g,
    runCommand: /\brunCommand \(/g,
};

/**
 * The file's code, its tokens one space apart: no comments, and strings and
 * the fixed text of templates left empty. What a template computes stays.
 */
function codeOf(text: string): string {
    const file = ts.createSourceFile('a.ts', text, ts.ScriptTarget.Latest);
    const out: string[] = [];
    const visit = (node: ts.Node) => {
        if (
            ts.isStringLiteralLike(node) ||
            ts.isTemplateHead(node) ||
            ts.isTemplateMiddleOrTemplateTail(node)
        )
            return void out.push("''");
        const parts = node.getChildren(file);
        if (parts.length) parts.forEach(visit);
        else if (!ts.isJSDoc(node)) out.push(node.getText(file));
    };
    visit(file);
    return out.join(' ');
}

const ALLOWED: Record<string, Partial<Record<Kind, number>>> = {
    // local: lockfiles of a merged PR, parsed into packages.
    'application/advisory-monitor.ts': { getFileContentAtRef: 1 },
    // prompt: readBlobs (agent and infrastructure files, filtered by the
    // deny-list before the command is built, recorded as 'derived'); the
    // other call is git metadata (HEAD, tree listing).
    'application/application-context.ts': { sandboxRun: 2 },
    // prompt: contract files (filtered, recorded as 'derived'); the call
    // wrapper reads git metadata.
    'application/linked-repositories.ts': {
        sandboxRun: 1,
        runReadingExit: 1,
    },
    // local: counts of where a package is used; no text reaches a prompt.
    'application/package-reach.ts': { sandboxRun: 3 },
    // local: where the code names a resource the account read found.
    'application/resource-usage.ts': { sandboxRun: 1 },
    // the exit-code wrapper itself.
    'application/sandbox-run.ts': { sandboxRun: 1, runReadingExit: 1 },
    // prompt: the file before and after a merge, in the fix check's prompt.
    'application/scan-fix-review.ts': { getFileContentAtRef: 1 },
    // local: CODEOWNERS and history, for an owner lookup.
    'application/scan-owner-resolver.ts': { remoteCommands: 1, sandboxRun: 2 },
    // local: places, and a grant up to the database user's name; the user's
    // name reaches the chain prompt, never the rest of the line.
    'application/safeguard-sweep.ts': { sandboxRun: 1 },
    // local: masked hints and counts, never the value.
    'application/secret-sweep.ts': { sandboxRun: 2 },
    // prompt: lens and verifier tools (guardOf), the surface search, the
    // snippets (readAround), the reproduction hints (testHints). The rest is
    // git metadata, the reproduction sandbox and the attack-path compare.
    // local: the unit's file parsed by the cookie check (readableCookies);
    // it reaches no prompt, only the finding's cookie name and lines.
    'application/security-scan-engine.ts': {
        remoteCommands: 10,
        sandboxRun: 5,
        runReadingExit: 1,
        runCommand: 10,
    },
    // git metadata: HEAD of the checkout, and its blob listing (which
    // version of a file an earlier proof was made on).
    'application/security-scan-job.processor.ts': { sandboxRun: 2 },
};

function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory())
            return entry.name === 'test-support' ? [] : sources(full);
        return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')
            ? [full]
            : [];
    });
}

describe('repository reads of the Deep Scan', () => {
    it('are counted in the code, not in comments and strings', () => {
        const code = codeOf(
            [
                '// sandbox.run(a)',
                '/** sandbox.run(b) */',
                "const s = 'sandbox.run(c)';",
                'const t = `sandbox.run(d) ${await sandbox.run(e)}`;',
                'await this.sandbox',
                '    .run(f);',
                'await sandbox?.run(g);',
            ].join('\n'),
        );
        expect(code.match(PATTERNS.sandboxRun)).toHaveLength(3);
    });

    it('are all classified: a new read fails until it is', () => {
        const root = path.resolve(__dirname, '..');
        const found: Record<string, Partial<Record<Kind, number>>> = {};
        for (const file of sources(root)) {
            const text = codeOf(fs.readFileSync(file, 'utf8'));
            for (const kind of Object.keys(PATTERNS) as Kind[]) {
                const count = text.match(PATTERNS[kind])?.length ?? 0;
                if (!count) continue;
                const key = path.relative(root, file).split(path.sep).join('/');
                (found[key] ??= {})[kind] = count;
            }
        }
        // The domain file that holds the rule names the calls it wraps.
        delete found['domain/data-manifest.ts'];
        expect(found).toEqual(ALLOWED);
    });
});
