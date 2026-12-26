# libs/runtime/planner/import-graph

Reverse reachability over a static JS/TS/Vue import graph (docs §9.8): a changed file with no route of its own maps to the routes of the files that import it, directly or through others. Part of the test planner's core ([`../AGENTS.md`](../AGENTS.md)); `planTests` calls it for the diff's unmapped files before its first prompt (`ReachedBy`).

## Owns
- The walk: `reach.ts` `routesReaching`, nearest files first, to `IMPORT_GRAPH_LIMITS` reads, reader calls (`calls`, 300), bytes scanned (`scanBytes`, 32 MiB) and time; `ImportGraphCache` keeps what was read per commit for the next round and the next Run (process-wide, the caller's key names the organization); a caller's `FileTexts` (the Run's texts, `../run-file-texts.ts`) answers a file with no reader call, and only what goes to the reader counts against the reads and calls; `importGraphReadsOf` and `importGraphCallsOf` take a budget.
- Git platform calls: a reader with `readMany` gets each batch of files to read in one call (a cold plan over 900 files: 26 reader calls instead of 904; the production reader turns each into one batched Git API read, a GraphQL query per 50 files, so the Git API sees about 20 requests instead of 900); a reader of one file a call stops at the call bound, since the installation's rate limit is shared with Kody's code review.
- NestJS injection: `nest-di.ts` `nestDiOf` reads a file's bindings (`provide` with `useClass`, `useExisting`, or a factory's `inject`) and the tokens it injects (`@Inject(T)`, constructor parameter types); `reverseEdges` makes a file that injects a token an importer of the classes bound to it, and a `@Module` file an importer of nothing (it wires, it runs nothing), and `followNames` carries the changed members across that edge as an injected instance's.
- Specifier resolution: `resolve.ts` `resolveSpecifier` (relative paths, tsconfig/jsconfig `paths` and `baseUrl` via `aliasesOf` and `parseJsonc`, workspace packages via `packageOf`).
- Vue: `vue.ts` `scriptOf` (a `.vue` file's imports are its `<script>` blocks') and `vueRouterRoutes` (a vue-router table's routes by the component each record renders, lazy or imported by name, `children` joined to their parent). The walk takes from a table only the route of the page it came from (`GraphNode.routesVia`), and the pages a table renders are read before the files merely near the change.
- Workspace manifests: those of the packages the changed files sit in are read first, so a monorepo with more workspaces than the bound still resolves imports of the changed package by name.
- Routes a file declares by convention: `routes.ts` `routesOf` (Next.js app and pages routers, Remix, Nest controllers and GraphQL resolvers, Express/Koa/Hono, Fastify, a router-named receiver as fallback), within `ROUTE_LIMITS`.

- The entry finder: `entry-finder.ts` `findEntries` (called by `reach.ts` `entriesReaching`), which ranks the routes reaching a changed file by whether the route's handler calls the changed function (`changedNamesOf` names the top-level function the changed lines sit in; `followNames` follows those names through the imports, re-exports and calls of each file on the chain; `yes`, `no`, `unknown`), then by hops. It adds the mount prefixes between a router and its app and, for a Firebase `onRequest` export, the emulator path `/<project>/<region>/<export names joined by "-">/<route>` (the project from `.firebaserc`, the group from `export * as <group> from`). Bounded by `ENTRY_FINDER_LIMITS` and by `IMPORT_GRAPH_LIMITS.entryReads` extra reads above the routes found. A parse that fails, a CommonJS export or a name it cannot follow answers `unknown`, never a made-up route. Within that order, a route whose handler calls the changed member on the `this.<property>` that holds the class's instance (a constructor parameter property or a typed class property, by type or `@Inject` token) comes first: a controller with ten use cases that all expose `execute()` otherwise answers `yes` for every handler and the cut can drop the one that matters. That match only orders the candidates; `calls` stays the broad answer (any `.<changed member>` call on an instance), so a form it misses ranks as it did before, never as `no`.

## Does not own
- Routes a changed file declares itself: `libs/runtime/entry-points/extract.ts` (`routes.ts` uses its `extractEntryPoints`).
- Reading files: the planner's `RepoReader`.

## Rules and limits
- The scan yields to the event loop every `yieldBytes` (256 KiB) of text, so a large read never holds the API's event loop.
- Nothing of the repository runs: imports are listed by TypeScript's pre-processor, config files are read as data, a specifier that names no file of the tree resolves to nothing.
- File content is untrusted: cut and normalized (`normalizedSource`) before any pattern runs, and every pattern is bounded.
- A `ReachedRoute` is the route as its file declares it, before any mount prefix, with the import `hops` from the changed file; the planner still has to read the prefix.

## Where new code goes
- A new framework convention: `routes.ts`, with a case in `routes.spec.ts` and, if the diff's own file should map too, in `entry-points/extract.ts`.
- A new resolution rule: `resolve.ts` and `resolve.spec.ts`.

## Tests
- `node node_modules/jest/bin/jest.js --runInBand libs/runtime/planner/import-graph` (pure, in-memory readers).

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (6, tests apart): `entry-finder.ts`, `nest-di.ts`, `reach.ts`, `resolve.ts`, `routes.ts`, `vue.ts`

Imports these Runtime modules:

- [`libs/runtime/entry-points`](../../entry-points/AGENTS.md)
- [`libs/runtime/planner`](../AGENTS.md)

Imported by:

- [`libs/runtime/planner`](../AGENTS.md)

<!-- module-map:end -->
