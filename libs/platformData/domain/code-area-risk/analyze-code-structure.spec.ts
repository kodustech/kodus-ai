import { version } from '@typescript/typescript6';

import {
    analyzeCodeStructure,
    supportsCodeStructureAnalysis,
} from './analyze-code-structure';

const ifChain = (count: number) =>
    Array.from({ length: count }, (_, i) => `if (x === ${i}) { y++; }`).join(
        '\n',
    );

// A body spanning `lines` lines, braces included.
const functionOfLines = (lines: number) =>
    `function f() {\n${Array.from(
        { length: lines - 2 },
        (_, i) => `  const v${i} = ${i};`,
    ).join('\n')}\n}`;

describe('analyzeCodeStructure', () => {
    it.each(['types.d.ts', 'types.d.mts', 'types.d.cts', 'TYPES.D.MTS'])(
        'excludes declaration file %s without attempting code generation',
        (path) => {
            expect(supportsCodeStructureAnalysis(path)).toBe(false);
            expect(
                analyzeCodeStructure(
                    path,
                    'export declare function example(): void;',
                ),
            ).toBeNull();
        },
    );
    it.each(['source.ts', 'source.mts', 'source.cts'])(
        'still measures implementation file %s',
        (path) => {
            expect(
                analyzeCodeStructure(
                    path,
                    'export function example() { return true; }',
                ),
            ).toEqual({ functions: 1, functionsNeedingAttention: 0 });
        },
    );
    it('finds a deeply nested function without counting nested functions twice', () => {
        const result = analyzeCodeStructure(
            'src/service.ts',
            `function outer(a: boolean, b: boolean, c: boolean, d: boolean) {
                if (a) { if (b) { if (c) { if (d) { return true; } } } }
                const inner = () => 1;
                return inner();
            }`,
        );

        expect(result).toEqual({
            functions: 2,
            functionsNeedingAttention: 1,
        });
    });

    it('keeps unsupported and invalid files unknown', () => {
        expect(
            analyzeCodeStructure('src/service.py', 'def run(): pass'),
        ).toBeNull();
        expect(
            analyzeCodeStructure('src/service.ts', 'function broken('),
        ).toBeNull();
    });

    // TypeScript 7 exposes no JavaScript API; the analyzer parses with the
    // TypeScript 6.0 API from the official compatibility package. These cases
    // pin the outputs it produced on `typescript@6.0.3` before the upgrade.
    it('parses with the TypeScript 6 compiler API', () => {
        expect(version).toMatch(/^6\./);
    });

    it.each([
        [
            'src/view.tsx',
            'export const View = ({ a }: { a: boolean }) => <div>{a ? <b>yes</b> : <i>no</i>}</div>;',
            { functions: 1, functionsNeedingAttention: 0 },
        ],
        [
            'src/view.jsx',
            'export function View(p) { return <div>{p.a && <b/>}</div>; }',
            { functions: 1, functionsNeedingAttention: 0 },
        ],
        [
            'src/a.js',
            'class A { constructor() { this.x = 1; } get y() { return 2; } set y(v) {} m() { return function () { return 1; }; } }',
            { functions: 5, functionsNeedingAttention: 0 },
        ],
        [
            'src/o.ts',
            'function f(a: string): void;\nfunction f(a: any) { }\ndeclare function g(): void;',
            { functions: 1, functionsNeedingAttention: 0 },
        ],
        [
            'src/m.ts',
            'function f(x: any) { for (const a of x) { switch (a) { case 1: break; case 2: break; default: } } try { x(); } catch { } while (x) { do { x--; } while (x > 3); } for (const k in x) {} for (;;) { break; } return x ? 1 : 2; }',
            { functions: 1, functionsNeedingAttention: 0 },
        ],
        [
            'src/n.ts',
            'function f(a, b, c) { if (a) { if (b) { if (c) { return 1; } } } }',
            { functions: 1, functionsNeedingAttention: 0 },
        ],
    ])('measures %s', (path, content, expected) => {
        expect(analyzeCodeStructure(path, content)).toEqual(expected);
    });

    it('flags a function at 12 decisions, not at 11', () => {
        const body = (count: number) =>
            `function f(x: number) { let y = 0;\n${ifChain(count)}\nreturn y; }`;

        expect(analyzeCodeStructure('src/d.ts', body(11))).toEqual({
            functions: 1,
            functionsNeedingAttention: 0,
        });
        expect(analyzeCodeStructure('src/d.ts', body(12))).toEqual({
            functions: 1,
            functionsNeedingAttention: 1,
        });
    });

    it('flags a function at 80 lines, not at 79', () => {
        expect(analyzeCodeStructure('src/l.js', functionOfLines(79))).toEqual({
            functions: 1,
            functionsNeedingAttention: 0,
        });
        expect(analyzeCodeStructure('src/l.js', functionOfLines(80))).toEqual({
            functions: 1,
            functionsNeedingAttention: 1,
        });
    });

    it('keeps files the extension does not parse, and oversized files, unknown', () => {
        expect(
            analyzeCodeStructure('src/bad.ts', 'const a = <div/>;'),
        ).toBeNull();
        expect(
            analyzeCodeStructure('src/bad.js', 'const a: number = 1;'),
        ).toBeNull();
        expect(
            analyzeCodeStructure('src/big.ts', 'x'.repeat(150_001)),
        ).toBeNull();
    });
});
