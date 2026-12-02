#!/usr/bin/env node
/**
 * Builds the Nest apps of nest-cli.json with webpack, the way `nest build
 * <app>` did with `"builder": "webpack"`, without the Nest CLI.
 *
 *   node scripts/build/nest-app.js api                 # one app
 *   node scripts/build/nest-app.js api worker webhooks # several, in parallel
 *   node scripts/build/nest-app.js api --watch         # rebuild on change
 *   node scripts/build/nest-app.js mcp-manager --watch --start --debug=0.0.0.0:9230
 *       # what `nest start <app> --watch --debug <host:port>` did: (re)start
 *       # `node --enable-source-maps --inspect=<host:port>` on each good build
 *
 * Why not the CLI: `nest build` (Nest CLI 12) reads tsconfig through the
 * TypeScript compiler API, which TypeScript 7 does not ship. It stops with
 * UNSUPPORTED_TYPESCRIPT_VERSION before webpack runs. Nothing the CLI added
 * to these builds needed that API:
 *   - webpack.config.js replaces the CLI's `module.rules` (ts-loader, where the
 *     @nestjs/swagger CLI plugin would run) with swc-loader, and its `resolve`
 *     and `externals`. The swagger plugin never reached these bundles.
 *   - The `assets` in nest-cli.json resolve under each app's sourceRoot
 *     (apps/<app>/src/libs/..., apps/mcp-manager/src/apps/...), where nothing
 *     exists, so they copied nothing; webpack.config.js copies the dictionaries
 *     and skills, and the mcp-manager JSON configs are bundled imports.
 * What is left of the CLI's defaults is reproduced below (Nest CLI 12.0.x,
 * lib/compiler/defaults/webpack-defaults.js and webpack-compiler.js), and the
 * project's webpack.config.js is applied over it exactly as the CLI did.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const JSON5 = require('json5');
const webpack = require('webpack');

const ROOT = path.resolve(__dirname, '../..');

// Optional imports Nest loads lazily: the CLI told webpack to skip each one
// that is not installed (lib/compiler/defaults/lazy-imports.js).
const LAZY_IMPORTS = [
    '@nestjs/microservices',
    '@nestjs/microservices/microservices-module',
    '@nestjs/microservices/microservices-module.js',
    '@nestjs/websockets/socket-module',
    '@nestjs/websockets/socket-module.js',
    'class-validator',
    'class-transformer',
    'class-transformer/storage',
];

function isMissingLazyImport(resource) {
    if (!LAZY_IMPORTS.includes(resource)) return false;
    try {
        require.resolve(resource, { paths: [ROOT] });
        return false;
    } catch {
        return true;
    }
}

function readJson(file) {
    return JSON5.parse(fs.readFileSync(file, 'utf8'));
}

/** The app's settings, resolved the way the CLI resolved them. */
function appSettings(appName) {
    const nestCli = readJson(path.join(ROOT, 'nest-cli.json'));
    const project = nestCli.projects?.[appName];
    if (!project) {
        const known = Object.keys(nestCli.projects ?? {}).join(', ');
        throw new Error(`Unknown app "${appName}". Known apps: ${known}`);
    }
    const compilerOptions = {
        ...nestCli.compilerOptions,
        ...project.compilerOptions,
    };
    const tsConfigPath = path.join(ROOT, compilerOptions.tsConfigPath);
    const outDir = readJson(tsConfigPath).compilerOptions?.outDir;
    return {
        sourceRoot: path.join(ROOT, project.sourceRoot),
        root: project.root,
        entryFile: project.entryFile ?? 'main',
        outDir: outDir
            ? path.resolve(path.dirname(tsConfigPath), outDir)
            : undefined,
        deleteOutDir: Boolean(compilerOptions.deleteOutDir),
        webpackConfigPath: path.join(
            ROOT,
            compilerOptions.webpackConfigPath ?? 'webpack.config.js',
        ),
    };
}

function webpackConfiguration(appName, watch) {
    const app = appSettings(appName);
    const defaults = {
        entry: path.join(app.sourceRoot, `${app.entryFile}.ts`),
        devtool: false,
        target: 'node',
        output: {
            filename: path
                .join(app.root, `${app.entryFile}.js`)
                .replace(/\\/g, '/'),
            library: { type: 'commonjs2' },
        },
        ignoreWarnings: [/^(?!CriticalDependenciesWarning$)/],
        externalsPresets: { node: true },
        mode: 'none',
        optimization: { nodeEnv: false },
        node: { __filename: false, __dirname: false },
        plugins: [
            new webpack.IgnorePlugin({ checkResource: isMissingLazyImport }),
        ],
    };
    const projectConfig = require(app.webpackConfigPath)(
        { ...defaults },
        webpack,
    );
    return {
        app,
        config: {
            ...defaults,
            mode: watch ? 'development' : defaults.mode,
            ...projectConfig,
        },
    };
}

function report(appName, err, stats) {
    if (err) {
        console.error(`[${appName}] ${err.stack || err}`);
        return false;
    }
    const output = stats.toString({ colors: process.stdout.isTTY });
    if (output.trim()) console.log(output);
    if (stats.hasErrors()) {
        console.error(`[${appName}] build failed`);
        return false;
    }
    console.log(`[${appName}] built`);
    return true;
}

/** Runs the built app, restarting it after every successful rebuild, the
 *  way `nest start` did (actions/start.action.js). */
function appRunner(bundlePath, debug) {
    let child;
    let shuttingDown = false;
    const start = () => {
        const nodeArgs = ['--enable-source-maps'];
        if (debug)
            nodeArgs.push(debug === true ? '--inspect' : `--inspect=${debug}`);
        child = spawn(process.execPath, [...nodeArgs, bundlePath], {
            stdio: 'inherit',
        });
        child.on('exit', (code) => {
            child = undefined;
            if (shuttingDown) process.exit(code ?? 0);
        });
    };
    const stop = (signal) => {
        shuttingDown = true;
        if (child) child.kill(signal);
        else process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return () => {
        if (shuttingDown) return;
        if (!child) return start();
        child.removeAllListeners('exit');
        child.on('exit', () => {
            child = undefined;
            if (shuttingDown) process.exit(0);
            else start();
        });
        child.kill('SIGTERM');
    };
}

function buildOne(appName, { watch, run, debug }) {
    // webpack.config.js runs the watched bundle itself unless something else
    // starts it (it read this from `nest start`); --start is that something.
    if (run) process.env.NEST_CLI_START = 'true';
    const { app, config } = webpackConfiguration(appName, watch);
    if (app.deleteOutDir && app.outDir) {
        fs.rmSync(app.outDir, { recursive: true, force: true });
    }
    const compiler = webpack(config);
    const restart = run
        ? appRunner(
              path.join(
                  config.output?.path ?? path.join(ROOT, 'dist'),
                  config.output.filename,
              ),
              debug,
          )
        : undefined;
    if (watch) {
        compiler.watch(config.watchOptions ?? {}, (err, stats) => {
            if (report(appName, err, stats) && restart) restart();
        });
        return;
    }
    compiler.run((err, stats) => {
        const ok = report(appName, err, stats);
        compiler.close(() => {
            if (ok && restart) return restart();
            process.exit(ok ? 0 : 1);
        });
    });
}

/** Several apps: one process each, as `nest build a & nest build b & wait`
 *  did, but a failed app fails the command. */
function buildMany(appNames, watch) {
    let failed = 0;
    let running = appNames.length;
    for (const appName of appNames) {
        const child = spawn(
            process.execPath,
            [__filename, appName, ...(watch ? ['--watch'] : [])],
            { stdio: 'inherit', cwd: ROOT },
        );
        child.on('exit', (code) => {
            if (code !== 0) failed += 1;
            running -= 1;
            if (running === 0) process.exit(failed ? 1 : 0);
        });
    }
}

const args = process.argv.slice(2);
const watch = args.includes('--watch');
const run = args.includes('--start');
const debugArg = args.find(
    (arg) => arg === '--debug' || arg.startsWith('--debug='),
);
const debug = debugArg ? debugArg.slice('--debug='.length) || true : undefined;
const appNames = args.filter((arg) => !arg.startsWith('--'));
if (appNames.length === 0 || (run && appNames.length > 1)) {
    console.error(
        'Usage: node scripts/build/nest-app.js <app...> [--watch]\n' +
            '       node scripts/build/nest-app.js <app> [--watch] --start [--debug[=host:port]]',
    );
    process.exit(2);
}
process.chdir(ROOT);
if (appNames.length === 1) buildOne(appNames[0], { watch, run, debug });
else buildMany(appNames, watch);
