// Registers ts-node (transpile-only) so plain-node eval scripts can require the
// engine's TypeScript sources.
//
// ts-node reads tsconfig through the `typescript` package's JavaScript API, and
// TypeScript 7 (the native port) no longer ships one: `require('typescript')`
// exposes only the version, and ts-node crashes on `ts.sys`
// (TypeStrong/ts-node#2174). Point it at `@typescript/typescript6`, the official
// compatibility package that re-exports the TypeScript 6.0 API, the same way the
// package.json scripts do.
process.env.TS_NODE_COMPILER ??= '@typescript/typescript6';
require('ts-node/register/transpile-only');
