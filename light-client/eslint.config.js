// ESLint flat config: type-aware TypeScript, React 19 hooks/compiler rules,
// Vite fast-refresh boundaries, and plain JS/MJS scripts.
import js from '@eslint/js';
import eslintReact from '@eslint-react/eslint-plugin';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const TS = ['**/*.{ts,tsx,mts,cts}'];
const JS = ['**/*.{js,mjs,cjs}'];
const REACT = ['src/**/*.tsx', 'src/ui/send/use*.ts', 'src/ui/transaction/use*.ts', 'tests/**/*.tsx', 'bench/**/*.tsx'];
// Node-run scripts, tooling and tests outside the browser bundle.
const NODE = [
  '*.config.{js,ts}',
  'bench/**',
  'examples/**',
  'tools/**',
  'tests/**',
  'packages/*/examples/**',
  '**/*.node.{ts,mjs}',
  '**/*.test.{ts,tsx}',
];

export default defineConfig([
  globalIgnores([
    '**/node_modules/',
    '**/dist/',
    'dist-bench/',
    'coverage/',
    'public/',
    'packages/bip352-wasm/',
    'bench/results/',
    'packages/sp-light-client/src/generated/',
  ]),

  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
  },

  { files: [...TS, ...JS], extends: [js.configs.recommended] },

  {
    files: TS,
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: {
        // Every linted TS file belongs to one of these projects (lint-only
        // leftovers live in tsconfig.eslint.json); typed rules then match tsc.
        project: [
          './tsconfig.app.json',
          './tsconfig.node.json',
          './tsconfig.bench.json',
          './tsconfig.browser.json',
          './tsconfig.eslint.json',
          './packages/common/tsconfig.json',
          './packages/common/tsconfig.test.json',
          './packages/bitcoin-headers/tsconfig.json',
          './packages/bitcoin-headers/tsconfig.test.json',
          './packages/sp-light-client-core/tsconfig.json',
          './packages/sp-light-client-core/tsconfig.test.json',
          './packages/sp-light-client/tsconfig.json',
          './packages/sp-light-client/tsconfig.test.json',
          './packages/wallet/tsconfig.json',
          './packages/wallet/tsconfig.test.json',
        ],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Numbers/booleans in messages are intentional; objects and nullish are not.
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true, allowBoolean: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      // Inline `import()` types are kept for vitest's importOriginal<typeof import(...)>.
      '@typescript-eslint/consistent-type-imports': ['error', { disallowTypeAnnotations: false }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      // Property-style signatures keep callbacks bindable (avoids unbound-method noise).
      '@typescript-eslint/method-signature-style': ['error', 'property'],
      // `onClick={() => setX(v)}` is idiomatic; block bodies are still checked.
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
      // `.catch(() => {})` / no-op callbacks are deliberate; named empty functions are not.
      '@typescript-eslint/no-empty-function': ['error', { allow: ['arrowFunctions'] }],
      // Codec/header code asserts invariants already checked by lengths/maps;
      // strict-type-checked's ban adds churn without catching real bugs here.
      '@typescript-eslint/no-non-null-assertion': 'off',
      // `while (true)` loops are intentional.
      '@typescript-eslint/no-unnecessary-condition': [
        'error',
        { allowConstantLoopConditions: 'only-allowed-literals' },
      ],
      // Abort reasons and caught errors are propagated as-is. `reject(error)` after
      // `error !== undefined` narrows `unknown` to `{}`, which this rule rejects.
      '@typescript-eslint/prefer-promise-reject-errors': 'off',
      '@typescript-eslint/only-throw-error': ['error', { allowThrowingAny: true, allowThrowingUnknown: true }],
      // `x || fallback` deliberately treats ""/0/false as missing (API key names,
      // trimmed text, PSBT field presence); nullish-only defaults use `??`.
      '@typescript-eslint/prefer-nullish-coalescing': [
        'error',
        { ignorePrimitives: { string: true, number: true, boolean: true, bigint: true } },
      ],
      // Wallet rows are plain JSON records keyed by txid.
      '@typescript-eslint/no-dynamic-delete': 'off',
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'suite'] },
          ],
        },
      ],
    },
  },

  // Compile-only API checks mark values used with `void [..]`.
  {
    files: ['**/*.types.ts'],
    rules: { '@typescript-eslint/no-meaningless-void-operator': 'off' },
  },

  // Tests, benches and fixtures: untyped JSON fixtures and async stubs are normal.
  {
    files: ['**/*.test.{ts,tsx}', '**/*.testFixtures.ts', 'tests/**', 'bench/**'],
    rules: {
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-this-alias': 'off',
      '@typescript-eslint/no-confusing-void-expression': 'off',
    },
  },

  {
    files: REACT,
    extends: [
      eslintReact.configs['recommended-type-checked'],
      // Official hooks/compiler rules own these checks; avoid duplicate reports.
      eslintReact.configs['disable-conflict-eslint-plugin-react-hooks'],
      reactHooks.configs.flat['recommended-latest'],
      reactRefresh.configs.vite,
    ],
    rules: {
      '@eslint-react/set-state-in-effect': 'off',
      '@eslint-react/exhaustive-deps': 'off',
      '@eslint-react/purity': 'off',
      // Ref naming (`fooRef`) is a style preference, not a correctness rule.
      '@eslint-react/naming-convention-ref-name': 'off',
      // Context module exports its provider together with its two hooks.
      'react-refresh/only-export-components': [
        'error',
        { allowExportNames: ['useLightClientState', 'useLightClientActions'] },
      ],
    },
  },

  // Test harnesses render synchronously and capture hook values in globals.
  {
    files: ['tests/**/*.tsx', 'bench/**/*.tsx', '**/*.test.tsx'],
    rules: {
      '@eslint-react/dom-no-flush-sync': 'off',
      'react-hooks/globals': 'off',
      'react-refresh/only-export-components': 'off',
    },
  },

  {
    files: JS,
    extends: [tseslint.configs.disableTypeChecked],
  },

  { files: NODE, languageOptions: { globals: { ...globals.node } } },
  {
    files: ['**/*.worker.ts', 'src/**/worker*.ts'],
    languageOptions: { globals: { ...globals.worker } },
  },
]);
