import { areaGlobPattern, parseAreaMap, PR_SELECTION_LIMITS, type PrSelectionRule, selectPrSpecs, specTagsOf } from './pr-selection';

const RULE: PrSelectionRule = { headerLines: 12, always: { tag: 'tier', value: 'critical' }, areas: { file: 'e2e/areas.json', tag: 'domain', when: { tag: 'tier', value: 'daily' } } };
const MAP = JSON.stringify({ billing: ['src/billing/**'], search: ['src/search/*.ts', 'web/search.tsx'], docs: ['docs/**'] });
const spec = (path: string, ...header: string[]) => ({ path, source: [...header, "describe('x', () => {});"].join('\n') });

describe('specTagsOf', () => {
    // Behavior: a single-valued tag is the first `// @tag value` line with exactly one token; the area tag splits on whitespace.
    it('reads the first single value and every area value of the header', () => {
        const t = specTagsOf(['// @tier daily', '// @tier critical', '//@domain  billing   search ', '// @domain docs'].join('\n'), RULE);
        expect(t.first.tier).toBe('daily');
        expect(t.areas).toEqual(['billing', 'search', 'docs']);
    });

    it('ignores a single-valued line with two tokens, a tag that only starts the same, and anything past the header', () => {
        const lines = ['// @tier critical extra', '// @tiers critical', '/* @tier critical */', ...Array.from({ length: 9 }, () => '//'), '// @tier critical'];
        expect(specTagsOf(lines.join('\n'), RULE).first.tier).toBeUndefined();
        expect(specTagsOf(lines.join('\n'), { ...RULE, headerLines: 13 }).first.tier).toBe('critical');
    });

    it('reads a CRLF file and a tag with nothing after it as no value', () => {
        expect(specTagsOf('// @tier critical\r\n// @domain billing\r\n', RULE)).toEqual({ first: { tier: 'critical' }, areas: ['billing'] });
        expect(specTagsOf('// @domain\n// @tier', RULE)).toEqual({ first: {}, areas: [] });
    });
});

describe('areaGlobPattern', () => {
    it.each([
        ['src/billing/**', 'src/billing/a/b.ts', true],
        ['src/billing/**', 'src/billing/', false],
        ['src/**/x.ts', 'src/x.ts', false],
        ['src/**/x.ts', 'src/a/b/x.ts', true],
        ['src/*.ts', 'src/a.ts', true],
        ['src/*.ts', 'src/a/b.ts', false],
        ['src/a.ts', 'src/aXts', false],
        ['src/(x)+[y].ts', 'src/(x)+[y].ts', true],
        // `?` is not escaped: it stays a regex `?` (the previous character is optional), as the selection it reproduces does.
        ['src/ab?.ts', 'src/a.ts', true],
        ['**', 'any/path.ts', true],
    ])('%s against %s is %s', (glob, file, match) => expect(areaGlobPattern(glob).test(file)).toBe(match));
});

describe('parseAreaMap', () => {
    it.each([
        ['not json', '{', 'map_not_json'],
        ['an array', '[]', 'map_not_object'],
        ['a glob that is not a string', '{"a":[1]}', 'map_bad_globs'],
        ['an empty glob', '{"a":[""]}', 'map_bad_globs'],
        ['a glob that is not a pattern', '{"a":["?x"]}', 'map_bad_globs'],
        ['too many `**`', `{"a":["${Array.from({ length: PR_SELECTION_LIMITS.globStars + 1 }, () => '**').join('/')}"]}`, 'map_bad_globs'],
        ['too large', JSON.stringify({ a: ['x'.repeat(PR_SELECTION_LIMITS.mapBytes)] }), 'map_too_large'],
    ])('refuses %s', (_, text, error) => expect(parseAreaMap(text)).toEqual({ ok: false, error }));
});

describe('selectPrSpecs', () => {
    const specs = [
        spec('a.cy.ts', '// @tier critical'),
        spec('b.cy.ts', '// @tier daily', '// @domain billing'),
        spec('c.cy.ts', '// @tier daily', '// @domain search docs'),
        spec('d.cy.ts', '// @tier weekly', '// @domain billing'),
        spec('e.cy.ts', '// @domain billing'),
        spec('f.cy.ts'),
    ];

    it('a shared path runs every tagged area, including new ones, while respecting the tier', () => {
        const areaMap = JSON.stringify({ '*': ['app/start.*', 'app/router/**'], billing: ['app/bill.ts'] });
        const select = (...changed: string[]) => selectPrSpecs({ rule: RULE, specs: [...specs, spec('g.cy.ts', '// @tier daily')], changed, areaMap });
        for (const paths of [['app/start.ts'], ['app/router/a/b.ts', 'app/bill.ts']]) {
            expect(select(...paths)).toMatchObject({ specs: ['a.cy.ts', 'b.cy.ts', 'c.cy.ts'] });
        }
        expect(select('app/bill.ts')).toMatchObject({ areas: ['billing'], specs: ['a.cy.ts', 'b.cy.ts'] });
        expect(select('other/router/x.ts')).toMatchObject({ areas: [], specs: ['a.cy.ts'] });
    });

    // Behavior: always-specs plus the daily specs of the areas the change touches; weekly and untagged ones never.
    it('selects the always specs and the specs of the touched areas, in the suite order', () => {
        expect(selectPrSpecs({ rule: RULE, specs, changed: ['src/billing/pay.ts', 'README.md'], areaMap: MAP })).toEqual({ ok: true, specs: ['a.cy.ts', 'b.cy.ts'], total: 6, always: '@tier critical', areas: ['billing'] });
        expect(selectPrSpecs({ rule: RULE, specs, changed: ['web/search.tsx'], areaMap: MAP })).toMatchObject({ specs: ['a.cy.ts', 'c.cy.ts'], areas: ['search'] });
    });

    it('without `when`, any spec of a touched area runs', () => {
        const rule = { ...RULE, areas: { file: 'e2e/areas.json', tag: 'domain' } };
        expect(selectPrSpecs({ rule, specs, changed: ['src/billing/x.ts'], areaMap: MAP })).toMatchObject({ specs: ['a.cy.ts', 'b.cy.ts', 'd.cy.ts', 'e.cy.ts'] });
    });

    it('with `always` alone, reads no map', () => {
        expect(selectPrSpecs({ rule: { headerLines: 12, always: { tag: 'tier', value: 'critical' } }, specs, changed: ['x'] })).toEqual({ ok: true, specs: ['a.cy.ts'], total: 6, always: '@tier critical', areas: [] });
    });

    // Fail safe: a missing or bad map, or an empty selection, is an error, never a shorter list.
    it('gives an error for a missing map, a bad map and an empty selection', () => {
        expect(selectPrSpecs({ rule: RULE, specs, changed: ['src/billing/x.ts'] })).toEqual({ ok: false, error: 'map_missing' });
        expect(selectPrSpecs({ rule: RULE, specs, changed: ['src/billing/x.ts'], areaMap: '{"a": "x"}' })).toEqual({ ok: false, error: 'map_bad_globs' });
        expect(selectPrSpecs({ rule: RULE, specs: specs.slice(1), changed: ['nothing.md'], areaMap: MAP })).toEqual({ ok: false, error: 'none_selected', noArea: { reason: 'no_glob_matched', changed: 1, underRoot: 1 } });
    });

    // An app in a subdirectory: the map's globs are relative to it, the PR's files to the repository root.
    describe('with areas.root', () => {
        const rooted = (root: string): PrSelectionRule => ({ ...RULE, areas: { ...RULE.areas!, root } });

        it('matches the files inside the root with its prefix taken off', () => {
            for (const root of ['legacy/app', 'legacy/app/', './legacy/app']) {
                expect(selectPrSpecs({ rule: rooted(root), specs, changed: ['legacy/app/src/billing/pay.ts', 'README.md'], areaMap: MAP })).toEqual({ ok: true, specs: ['a.cy.ts', 'b.cy.ts'], total: 6, always: '@tier critical', areas: ['billing'] });
            }
        });

        it('never matches a file outside the root, even one the map would match from the repository root', () => {
            expect(selectPrSpecs({ rule: rooted('legacy/app'), specs, changed: ['src/billing/pay.ts', 'legacy/apple/src/billing/x.ts'], areaMap: MAP })).toMatchObject({
                specs: ['a.cy.ts'],
                areas: [],
                noArea: { reason: 'no_changed_file_under_root', changed: 2, underRoot: 0 },
            });
        });

        it('says no glob matched when files are inside the root but none is mapped', () => {
            expect(selectPrSpecs({ rule: rooted('legacy/app'), specs, changed: ['legacy/app/README.md'], areaMap: MAP })).toMatchObject({ specs: ['a.cy.ts'], noArea: { reason: 'no_glob_matched', changed: 1, underRoot: 1 } });
        });

        it('without a root (or `.`), the repository root, as before', () => {
            expect(selectPrSpecs({ rule: rooted('.'), specs, changed: ['src/billing/pay.ts'], areaMap: MAP })).toMatchObject({ areas: ['billing'] });
            expect(selectPrSpecs({ rule: RULE, specs, changed: ['legacy/app/src/billing/pay.ts'], areaMap: MAP })).toMatchObject({ areas: [], noArea: { reason: 'no_glob_matched' } });
        });
    });
});
