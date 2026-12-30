/**
 * Map stack traces to TypeScript in dev only. A production bundle carries a
 * hidden source map (no sourceMappingURL, webpack.config.js), so
 * source-map-support finds no map there and only caches the bundle's text:
 * ~45 MB live in every process (measured on the worker, 2026-12-21).
 */
if (process.env.NODE_ENV !== 'production') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('source-map-support').install();
}
