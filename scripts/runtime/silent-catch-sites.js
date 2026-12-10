'use strict';

// The one place that decides what a "silent catch" is, shared by the ESLint rule
// (eslint-no-silent-catch.js) and the baseline tool (silent-catch-baseline.mjs),
// so the lint and the ratchet can never disagree.
//
//   R1  an empty catch block (comments do not excuse it)
//   R2  .catch(<arrow that does nothing>): () => undefined | null | void 0 | {}
//       with an empty block body (async or not); `() => ({})` is a value, not a no-op
//
// Watch list (counted, not banned): a catch whose whole body is one `return` or
// one `continue`. Those are only partially covered: they are not reported by
// the rule, a CI count gate only stops them from growing.
//
// A site's fingerprint survives a move to another line:
//   file | enclosing function | kind | caught expression | occurrence index
// Renaming the file, the function or the caught expression changes it: the
// baseline is then regenerated (documented in docs/runtime/degrade.md).

const SCOPE = [
    /^apps\/runtime\/(?!.*\/(?:e2e|testing)\/)/,
    /^libs\/runtime\//,
    /^libs\/runtime-publish\//,
];
const IGNORED = [/\.spec\.ts$/, /(?:^|\/)testing\.ts$/, /\/e2e\//, /\/testing\//, /\.d\.ts$/];

/** Whether a repo-relative path is runtime code the rule applies to. */
function inScope(relPath) {
    return SCOPE.some((r) => r.test(relPath)) && !IGNORED.some((r) => r.test(relPath));
}

const norm = (text, max = 120) => text.replace(/\s+/g, ' ').trim().slice(0, max);

function nameOfFunction(node) {
    const parent = node.parent;
    if (node.type === 'FunctionDeclaration' && node.id) return node.id.name;
    if (parent && parent.type === 'MethodDefinition' && parent.key) {
        const cls = parent.parent && parent.parent.parent;
        const cname = cls && cls.id ? `${cls.id.name}.` : '';
        return `${cname}${parent.key.name || parent.key.value || '?'}`;
    }
    if (parent && parent.type === 'VariableDeclarator' && parent.id && parent.id.name) return parent.id.name;
    if (parent && parent.type === 'Property' && parent.key && (parent.key.name || parent.key.value)) return String(parent.key.name || parent.key.value);
    if (parent && parent.type === 'PropertyDefinition' && parent.key && parent.key.name) return parent.key.name;
    return null;
}

function enclosing(node) {
    const names = [];
    for (let n = node.parent; n; n = n.parent) {
        if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') {
            const name = nameOfFunction(n);
            if (name) names.unshift(name);
        }
    }
    return names.length ? names.join('>') : '<module>';
}

function isNoopBody(body) {
    if (body.type === 'BlockStatement') return body.body.length === 0;
    if (body.type === 'Identifier') return body.name === 'undefined';
    if (body.type === 'Literal') return body.value === null && body.raw === 'null';
    if (body.type === 'UnaryExpression') return body.operator === 'void' && body.argument.type === 'Literal';
    return false;
}

function walk(node, visit) {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') continue;
        const v = node[key];
        if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === 'string' && walk(c, visit));
        else if (v && typeof v.type === 'string') walk(v, visit);
    }
}

function setParents(ast) {
    walk(ast, (n) => {
        for (const key of Object.keys(n)) {
            if (key === 'parent') continue;
            const v = n[key];
            if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === 'string' && (c.parent = n));
            else if (v && typeof v.type === 'string') v.parent = n;
        }
    });
}

/**
 * Every R1/R2 site and watch-list site of a parsed file, in source order.
 * @returns {{kind:'R1'|'R2'|'watch-return'|'watch-continue', node:object, fingerprint:string, line:number}[]}
 */
function findSites(ast, text, relPath) {
    setParents(ast);
    const raw = [];
    walk(ast, (node) => {
        if (node.type === 'CatchClause') {
            const stmts = node.body.body;
            const param = node.param ? text.slice(node.param.range[0], node.param.range[1]) : '';
            const tried = node.parent && node.parent.block && node.parent.block.body[0];
            const expr = norm(`${tried ? text.slice(tried.range[0], tried.range[1]) : ''}`);
            if (stmts.length === 0) raw.push({ kind: 'R1', node, expr, fn: enclosing(node), param });
            else if (stmts.length === 1 && stmts[0].type === 'ReturnStatement') raw.push({ kind: 'watch-return', node, expr, fn: enclosing(node), param });
            else if (stmts.length === 1 && stmts[0].type === 'ContinueStatement') raw.push({ kind: 'watch-continue', node, expr, fn: enclosing(node), param });
        } else if (
            node.type === 'CallExpression' &&
            node.callee.type === 'MemberExpression' &&
            !node.callee.computed &&
            node.callee.property.name === 'catch' &&
            node.arguments.length === 1 &&
            (node.arguments[0].type === 'ArrowFunctionExpression' || node.arguments[0].type === 'FunctionExpression') &&
            isNoopBody(node.arguments[0].type === 'ArrowFunctionExpression' ? node.arguments[0].body : node.arguments[0].body)
        ) {
            const obj = node.callee.object;
            raw.push({ kind: 'R2', node, expr: norm(text.slice(obj.range[0], obj.range[1])), fn: enclosing(node), param: '' });
        }
    });
    const seen = new Map();
    return raw.map((s) => {
        const base = `${relPath} | ${s.fn} | ${s.kind} | ${s.expr}`;
        const n = seen.get(base) || 0;
        seen.set(base, n + 1);
        return { kind: s.kind, node: s.node, line: s.node.loc.start.line, fingerprint: `${base} | #${n}` };
    });
}

module.exports = { findSites, inScope, SCOPE, IGNORED };
