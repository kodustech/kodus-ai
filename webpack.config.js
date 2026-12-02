const fs = require('fs');
const path = require('path');
const nodeExternals = require('webpack-node-externals');
const TsconfigPathsPlugin = require('tsconfig-paths-webpack-plugin');
const { RunScriptWebpackPlugin } = require('run-script-webpack-plugin');
const { sourceMapsEnabled } = require('process');

const copyDir = (sourceDir, targetDir, options = {}) => {
    const { skip } = options;
    if (!fs.existsSync(sourceDir)) {
        return;
    }

    fs.mkdirSync(targetDir, { recursive: true });

    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
        const sourcePath = path.join(sourceDir, entry.name);
        const targetPath = path.join(targetDir, entry.name);

        if (entry.isDirectory()) {
            copyDir(sourcePath, targetPath, options);
        } else {
            if (skip && skip(entry.name)) continue;
            fs.copyFileSync(sourcePath, targetPath);
        }
    }
};

class CopyDictionariesPlugin {
    apply(compiler) {
        compiler.hooks.afterEmit.tap('CopyDictionariesPlugin', () => {
            const sourceDir = path.resolve(
                __dirname,
                'libs/common/utils/translations/dictionaries',
            );
            const targetDir = path.resolve(__dirname, 'dist', 'dictionaries');

            copyDir(sourceDir, targetDir);
        });
    }
}

// SkillLoaderService reads SKILL.md (and reference files alongside it)
// from `libs/agents/skills/<slug>/`. In runtime, `__dirname` resolves to
// `dist/libs/agents/skills/`, so the .md assets need to live there too.
// Webpack only emits .js for TS sources, so without this plugin every
// non-TS asset (SKILL.md, references/, etc.) is missing in the runtime
// image and the loader fails with `could not resolve file 'SKILL.md'`.
// The `assets` in nest-cli.json never copied these (their paths resolve
// under each app's sourceRoot), which is why the dictionaries (above) and
// skills both go through afterEmit.
class CopySkillsPlugin {
    apply(compiler) {
        compiler.hooks.afterEmit.tap('CopySkillsPlugin', () => {
            const sourceDir = path.resolve(__dirname, 'libs/agents/skills');
            const targetDir = path.resolve(
                __dirname,
                'dist',
                'libs/agents/skills',
            );

            // Skip TypeScript sources — webpack already compiled the
            // ones we need into the bundle. Anything else (.md, .json,
            // references/) is a runtime asset and must be copied.
            copyDir(sourceDir, targetDir, {
                skip: (name) => name.endsWith('.ts') || name.endsWith('.tsx'),
            });
        });
    }
}

module.exports = function (options, webpack) {
    // Apps build through scripts/build/nest-app.js (the Nest CLI needs the
    // TypeScript compiler API, which TypeScript 7 does not ship). Watch mode
    // is its `--watch` argument; options.watch is kept for any caller that
    // sets it.
    const isWatchMode =
        Boolean(options.watch) || process.argv.includes('--watch');
    // Set when the driver runs the app itself (`--start`, what `nest start`
    // did), so the bundle is not started twice.
    const isNestCliStart = process.env.NEST_CLI_START === 'true';
    const isProduction = process.env.NODE_ENV === 'production';
    const debugPort = process.env.DEBUG_PORT || 9229;
    const debugBreak = process.env.DEBUG_BREAK === 'true';
    const inspectArg = debugBreak ? '--inspect-brk' : '--inspect';
    const devtool = isWatchMode
        ? 'eval-source-map'
        : isProduction
          ? 'hidden-source-map'
          : 'source-map';

    const plugins = [...options.plugins];
    plugins.push(new CopyDictionariesPlugin());
    plugins.push(new CopySkillsPlugin());

    // Only run the compiled output (and enable HMR) in watch mode.
    // In CI/Docker builds we only want to compile, not start the app.
    if (isWatchMode) {
        plugins.push(
            new webpack.HotModuleReplacementPlugin(),
            new webpack.WatchIgnorePlugin({
                paths: [/\.js$/, /\.d\.ts$/],
            }),
        );

        if (!isNestCliStart) {
            // `name` is the emitted asset: the path-prefixed output
            // filename (e.g. "apps/api/main.js") the build driver sets,
            // the same per project, which makes this work for
            // api/webhooks/worker uniformly.
            plugins.push(
                new RunScriptWebpackPlugin({
                    name: options.output.filename,
                    autoRestart: false,
                    nodeArgs: [`${inspectArg}=0.0.0.0:${debugPort}`],
                }),
            );
        }
    }

    return {
        ...options,
        stats: 'errors-warnings',
        devtool,
        optimization: {
            ...options.optimization,
            moduleIds: 'named',
        },
        cache: {
            type: 'filesystem',
            version: '1',
            buildDependencies: {
                config: [__filename],
            },
        },
        externals: [
            nodeExternals({
                allowlist: [],
            }),
        ],
        output: {
            ...options.output,
            devtoolModuleFilenameTemplate: (info) => {
                return info.absoluteResourcePath.replace(/\\/g, '/');
            },
        },
        resolve: {
            plugins: [
                new TsconfigPathsPlugin({ configFile: './tsconfig.json' }),
            ],
            extensions: ['.ts', '.tsx', '.js', '.json'],
        },
        plugins,
        watchOptions: {
            aggregateTimeout: 300,
            poll: process.env.CHOKIDAR_USEPOLLING === 'true' ? 3000 : false,
            ignored: /node_modules/,
        },
        module: {
            rules: [
                {
                    test: /\.tsx?$/,
                    use: [
                        {
                            loader: 'swc-loader',
                            options: {
                                jsc: {
                                    target: 'es2022',
                                    parser: {
                                        syntax: 'typescript',
                                        decorators: true,
                                        dynamicImport: true,
                                    },
                                    transform: {
                                        legacyDecorator: true,
                                        decoratorMetadata: true,
                                    },
                                    keepClassNames: true,
                                },
                            },
                        },
                    ],
                    exclude: /node_modules/,
                },
            ],
        },
    };
};
