const eslint = require('@eslint/js');
const tseslint = require('typescript-eslint');
const prettierConfig = require('eslint-config-prettier');
const importPlugin = require('eslint-plugin-import');
const unusedImports = require('eslint-plugin-unused-imports');
const noSilentCatch = require('./scripts/runtime/eslint-no-silent-catch.js');
const silentCatchBaseline = require('./scripts/runtime/silent-catch-baseline.json');

module.exports = tseslint.config(
    eslint.configs.recommended,
    ...tseslint.configs.recommended,
    prettierConfig,
    {
        languageOptions: {
            parserOptions: {
                project: './tsconfig.eslint.json',
                tsconfigRootDir: __dirname,
                sourceType: 'module',
            },
            globals: {
                node: true,
                jest: true,
            },
        },
        plugins: {
            'import': importPlugin,
            'unused-imports': unusedImports,
        },
        rules: {
            '@typescript-eslint/interface-name-prefix': 'off',
            '@typescript-eslint/explicit-function-return-type': 'off',
            '@typescript-eslint/explicit-module-boundary-types': 'off',
            '@typescript-eslint/no-explicit-any': 'off',
            '@typescript-eslint/no-empty-interface': 'off',
            '@typescript-eslint/no-empty-object-type': 'off',
            '@typescript-eslint/no-unused-vars': 'off', // turned off in favor of unused-imports
            '@typescript-eslint/no-require-imports': 'off',

            // Unused imports configuration
            'unused-imports/no-unused-imports': 'error',
            'unused-imports/no-unused-vars': [
                'warn',
                {
                    vars: 'all',
                    varsIgnorePattern: '^_',
                    args: 'after-used',
                    argsIgnorePattern: '^_',
                },
            ],
        },
    },
    {
        // Kody Runtime: a promise is awaited or handed off with its error
        // handled (`void p.catch(...)`), never dropped.
        files: [
            'apps/runtime/**/*.ts',
            'libs/runtime/**/*.ts',
            'libs/runtime-publish/**/*.ts',
            'apps/api/src/controllers/runtime/**/*.ts',
            'apps/worker/src/runtime-external-maintenance/**/*.ts',
        ],
        rules: {
            '@typescript-eslint/no-floating-promises': 'error',
            '@typescript-eslint/no-misused-promises': 'error',
        },
    },
    {
        // No new empty catch or no-op .catch in runtime code. The baseline is a rule
        // option, so editing it invalidates `eslint --cache`.
        files: ['apps/runtime/**/*.ts', 'libs/runtime/**/*.ts', 'libs/runtime-publish/**/*.ts'],
        ignores: ['**/*.spec.ts', '**/testing.ts', '**/e2e/**', '**/testing/**'],
        plugins: { kodusRuntime: { rules: { 'no-silent-catch': noSilentCatch } } },
        rules: { 'kodusRuntime/no-silent-catch': ['error', { baseline: silentCatchBaseline }] },
    },
    {
        ignores: [
            '**/node_modules/**',
            '**/dist/**',
            'apps/web/**',
            '.eslintrc.js',
            'eslint.config.js',
            'webpack.config.js',
            '**/tsconfig-paths-bootstrap.js',
            'ee/configs/environment/environment.ts',
            'ee/configs/environment/environment.dev.ts',
        ],
    },
);
