import { join } from 'path';

// kodusRuntime/no-silent-catch (scripts/runtime/eslint-no-silent-catch.js), driven as ESLint drives a rule: its
// Program:exit gets the parsed program and the context (cwd, filename, options, source). Fixtures are virtual
// files inside the Runtime tree, so scope and ignores behave as in the real run. ESLint left the repository with
// TypeScript 7; the parse is oxc's (scripts/runtime/silent-catch-parse.js), as the baseline tool's.

const ROOT = join(__dirname, '../../../../..');
const rule = require(join(ROOT, 'scripts/runtime/eslint-no-silent-catch.js'));
const sites = require(join(ROOT, 'scripts/runtime/silent-catch-sites.js'));
const { parseTs } = require(join(ROOT, 'scripts/runtime/silent-catch-parse.js'));
const parser = { parse: (code: string, _opts?: unknown) => parseTs(code) };

function lint(code: string, file = 'apps/runtime/src/worker/fixture.ts', baseline: { entries: Array<{ fingerprint: string }> } = { entries: [] }) {
    const reports: Array<{ ruleId: string; messageId: string }> = [];
    const listeners = rule.create({
        cwd: ROOT,
        filename: join(ROOT, file),
        options: [{ baseline }],
        sourceCode: { getText: () => code },
        report: (r: { messageId: string }) => void reports.push({ ruleId: 'kodusRuntime/no-silent-catch', messageId: r.messageId }),
    });
    listeners['Program:exit']?.(parseTs(code, file));
    return reports;
}

const BAD: Array<[string, string]> = [
    ['empty catch', 'async function f() { try { await a(); } catch {} }'],
    ['empty catch with param', 'async function f() { try { await a(); } catch (e) {} }'],
    ['comment-only catch', 'async function f() { try { await a(); } catch (e) { /* ignore */ } }'],
    ['.catch(() => undefined)', 'const f = () => a().catch(() => undefined);'],
    ['.catch(() => null)', 'const f = () => a().catch(() => null);'],
    ['.catch(() => {})', 'const f = () => a().catch(() => {});'],
    ['.catch(async () => {})', 'const f = () => a().catch(async () => {});'],
    ['.catch(() => void 0)', 'const f = () => a().catch(() => void 0);'],
];

describe('kodusRuntime/no-silent-catch', () => {
    it.each(BAD)('reports %s in runtime code', (_n, code) => {
        const msgs = lint(code);
        expect(msgs.map((m) => m.ruleId)).toEqual(['kodusRuntime/no-silent-catch']);
    });

    it.each(BAD)('passes %s in a spec file and in testing.ts', (_n, code) => {
        expect(lint(code, 'apps/runtime/src/worker/fixture.spec.ts')).toEqual([]);
        expect(lint(code, 'apps/runtime/src/hub/testing.ts')).toEqual([]);
        expect(lint(code, 'apps/runtime/src/testing/helper.ts')).toEqual([]);
        expect(lint(code, 'apps/runtime/src/e2e/helper.ts')).toEqual([]);
    });

    it('passes code outside the Runtime', () => {
        expect(lint(BAD[0][1], 'libs/other/x.ts')).toEqual([]);
    });

    it('passes a counted failure and a catch that logs and rethrows', () => {
        expect(lint("const f = () => a().catch((e) => degrade('claim_release', e));")).toEqual([]);
        expect(lint('async function f() { try { await a(); } catch (e) { log(e); throw e; } }')).toEqual([]);
        expect(lint("const f = () => a().catch((): FirstSide => ({}));")).toEqual([]);
    });

    it('reports a new no-op catch in a file that already has baseline entries, and ignores a baselined one when it moves lines', () => {
        const file = 'apps/runtime/src/worker/fixture.ts';
        const old = 'async function g() { await a().catch(() => undefined); }\n';
        const found = sites.findSites(parser.parse(old, { range: true, loc: true }), old, file);
        const baseline = { entries: found.map((s: { fingerprint: string }) => ({ fingerprint: s.fingerprint })) };
        expect(lint(old, file, baseline)).toEqual([]);
        // moved to another line: same fingerprint
        expect(lint(`// a new comment\n\n${old}`, file, baseline)).toEqual([]);
        // one new no-op catch next to it: reported
        const added = `${old}async function h() { await b().catch(() => undefined); }\n`;
        expect(lint(added, file, baseline)).toHaveLength(1);
        // a second no-op catch in the same function and expression is a new occurrence: reported
        const twice = 'async function g() { await a().catch(() => undefined); await a().catch(() => undefined); }\n';
        expect(lint(twice, file, baseline)).toHaveLength(1);
    });

    it('does not report return-only and continue-only catches (watch list, partly covered)', () => {
        expect(lint('async function f() { try { await a(); } catch { return; } }')).toEqual([]);
        expect(lint('async function f() { for (;;) { try { await a(); } catch { continue; } } }')).toEqual([]);
        const code = 'async function f() { try { await a(); } catch { return null; } for (;;) { try { await a(); } catch { continue; } } }';
        const kinds = sites.findSites(parser.parse(code, { range: true, loc: true }), code, 'apps/runtime/src/x.ts').map((s: { kind: string }) => s.kind);
        expect(kinds).toEqual(['watch-return', 'watch-continue']);
    });

    it('says plainly that return-only catches are only partially covered', () => {
        expect(rule.meta.messages.R1).toMatch(/partially covered/);
        expect(rule.meta.messages.R2).toMatch(/partially covered/);
    });
});
