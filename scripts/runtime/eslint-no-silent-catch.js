'use strict';

const path = require('path');
const { findSites, inScope } = require('./silent-catch-sites');

// kodusRuntime/no-silent-catch. A failure of runtime code is handled, counted
// (degrade / settled / settledCleanup, apps/runtime/src/shared/observability/degrade.ts)
// or rethrown; it is never dropped. Bans an empty catch block (R1) and a
// .catch(() => undefined | null | void 0 | {}) (R2). Sites that exist today are
// listed in scripts/runtime/silent-catch-baseline.json (matched by fingerprint,
// not by line) and may only be removed from it, never added.
//
// Partial coverage, said plainly: a catch whose only statement is `return` or
// `continue` is NOT reported (89 and 6 today). A CI count gate keeps that list
// from growing (silent-catch-baseline.mjs --check-watch); it is not a guarantee.

module.exports = {
    meta: {
        type: 'problem',
        schema: [{ type: 'object', properties: { baseline: { type: 'object' } }, additionalProperties: false }],
        messages: {
            R1: 'Empty catch block in runtime code. Count the failure with degrade(feature, error) (or settled/settledCleanup), handle it, or rethrow. Return-only catches are only partially covered by this rule.',
            R2: 'No-op .catch(...) in runtime code. Use settled(p, feature) / settledCleanup(p, feature) or degrade(feature, error) so the failure is counted. Return-only catches are only partially covered by this rule.',
        },
    },
    create(context) {
        const rel = path.relative(context.cwd || process.cwd(), context.filename).split(path.sep).join('/');
        if (!inScope(rel)) return {};
        const opts = (context.options && context.options[0]) || {};
        const allowed = new Set(((opts.baseline && opts.baseline.entries) || []).map((e) => e.fingerprint));
        return {
            'Program:exit'(program) {
                const text = context.sourceCode.getText();
                for (const site of findSites(program, text, rel)) {
                    if (site.kind !== 'R1' && site.kind !== 'R2') continue;
                    if (allowed.has(site.fingerprint)) continue;
                    context.report({ node: site.node, messageId: site.kind });
                }
            },
        };
    },
};
