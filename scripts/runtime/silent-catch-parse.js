'use strict';

const { parseSync } = require('oxc-parser');

// The TypeScript parse the silent-catch tools read: oxc's ESTree, with the
// `range` and `loc.start` silent-catch-sites.js uses. typescript-eslint left
// the repository with ESLint (it throws under TypeScript 7).

/** The ESTree program of a TypeScript source; throws on a syntax error. */
function parseTs(text, filename = 'file.ts') {
    const { program, errors } = parseSync(filename.endsWith('.ts') || filename.endsWith('.tsx') ? filename : `${filename}.ts`, text, { lang: 'ts', sourceType: 'module', range: true });
    if (errors && errors.length > 0) throw new SyntaxError(`${filename}: ${errors[0].message}`);
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
    const lineOf = (offset) => {
        let lo = 0;
        let hi = lineStarts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (lineStarts[mid] <= offset) lo = mid;
            else hi = mid - 1;
        }
        return { line: lo + 1, column: offset - lineStarts[lo] };
    };
    const seen = new Set();
    const walk = (node) => {
        if (!node || typeof node !== 'object' || seen.has(node)) return;
        seen.add(node);
        if (Array.isArray(node)) return node.forEach(walk);
        if (typeof node.type === 'string' && typeof node.start === 'number') {
            if (!node.range) node.range = [node.start, node.end];
            node.loc = { start: lineOf(node.start), end: lineOf(node.end) };
        }
        for (const key of Object.keys(node)) if (key !== 'parent' && key !== 'loc' && key !== 'range') walk(node[key]);
    };
    walk(program);
    return program;
}

module.exports = { parseTs };
