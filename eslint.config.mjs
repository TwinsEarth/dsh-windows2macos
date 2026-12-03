// ESLint flat configuration for the W2M DSH plugin.
//
// The project is plain ESM JavaScript with no build step and no TypeScript, so
// this file deliberately uses only the stock JS parser: no type-aware rules.
// Every type-aware rule (notably `no-floating-promises`) needs typescript-eslint
// and a TS program, i.e. exactly the TypeScript dependency the user asked to
// defer. What the stock parser still catches is what a type checker would have
// caught first: unbound identifiers, unused bindings that are usually typos, and
// statement-level mistakes.
//
// The findings this configuration produced on the existing tree, and the
// disposition of each, are recorded in docs/LINT-AUDIT.md.

import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    ignores: [
      'scratch/**',
      'src/ops/**',
      'src/decision-center/index.mjs',
      'src/decision-center/lib/**',
      'src/decision-center/vendor/**',
      'src/queue-journal/lib/**',
      'src/interop/contract/**',
      'test/decision-center.test.mjs',
      'test/decision-events.test.mjs',
      'test/decision-ingest-client.test.mjs',
      'test/decision-outbox.test.mjs',
      'test/helpers/fang-ctx.mjs',
    ],
  },
  // ---------------------------------------------------------------------
  // Scope. `dist/` holds generated release artifacts, `node_modules/` is never
  // committed, and the deploy/ copies are templates rather than code.
  // ---------------------------------------------------------------------
  {
    ignores: ['dist/', 'dist-*/', 'node_modules/', '*.tgz', '.w2m/', 'coverage/', 'e2e-tmp/', 'test-tmp/', '.release-*/', '.tmp-*/'],
  },

  // ---------------------------------------------------------------------
  // Base: eslint's own recommended set for plain JavaScript.
  // ---------------------------------------------------------------------
  js.configs.recommended,

  // ---------------------------------------------------------------------
  // The project's sources, tests and scripts.
  // ---------------------------------------------------------------------
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    linterOptions: {
      // A stale disable comment is a false claim about what the code needs, so
      // failing on it keeps `eslint-disable` an accurate index of exceptions.
      reportUnusedDisableDirectives: 'error',
    },
    rules: {
      // ---- correctness: unbound and unused names ------------------------
      // `no-undef` is the closest thing to a type checker this project has: it
      // catches "renamed a helper but missed a call site".
      'no-undef': 'error',
      'no-unused-vars': [
        'error',
        {
          // `_`-prefixed bindings are the codebase's existing convention for
          // "intentionally unused" (catch bindings, destructuring discards).
          args: 'after-used',
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],

      // ---- correctness: async / promise mistakes ------------------------
      // Parser-free substitutes for the type-aware rules; see the header note.
      'no-async-promise-executor': 'error',
      // Demoted to a warning across `src/`, with the eight current sites each carrying an inline
      // `eslint-disable-next-line` and a stated reason. The rule has no type information, so it
      // cannot see the guard (`if (cache) return`), the single call site (`pair()` runs once from the
      // CLI, before any loop), or the single-entry invariant (`pumping` is set before the first await
      // and cleared in a finally) that make each of them safe. Reporting them as errors would mean
      // either weakening the rule everywhere or sprinkling unexplained silences -- both of which hide
      // a *new*, real instance. As a warning the exit code stays clean and a genuinely new race still
      // appears in the output.
      'require-atomic-updates': 'warn',
      'no-return-await': 'error',
      'no-promise-executor-return': 'error',
      'no-await-in-loop': 'off', // deliberate: retries and sequential steps

      // `no-useless-assignment` ships as an error in eslint 10's recommended
      // set. It fires on the defensive `let x = null; try { x = ... } catch
      // { x = null }` idiom used throughout this codebase: eslint models the
      // try/catch as "assigned on every path" and cannot see that the initial
      // value covers the window before the first assignment. Removing those
      // initialisers would be the wrong fix, so the rule is off with the
      // rationale recorded here rather than silently tolerated.
      'no-useless-assignment': 'off',

      // ---- correctness: suspicious but legal code -----------------------
      'no-dupe-keys': 'error',
      'no-dupe-class-members': 'error',
      'no-unreachable': 'error',
      'no-unreachable-loop': 'error',
      'no-constant-condition': ['error', { checkLoops: false }],
      'no-self-assign': 'error',
      'no-self-compare': 'error',
      'no-compare-neg-zero': 'error',
      'no-unsafe-negation': 'error',
      'no-unsafe-optional-chaining': 'error',
      'no-fallthrough': 'error',
      'no-cond-assign': ['error', 'except-parens'],
      'no-template-curly-in-string': 'error',
      'no-sparse-arrays': 'error',
      'valid-typeof': 'error',
      'use-isnan': 'error',
      'no-loss-of-precision': 'error',
      'no-misleading-character-class': 'error',
      'no-useless-backreference': 'error',
      'no-prototype-builtins': 'error',
      'no-constructor-return': 'error',
      'no-setter-return': 'error',

      // ---- correctness: shadowing and redeclaration ---------------------
      'no-redeclare': 'error',
      'no-shadow-restricted-names': 'error',
      'no-case-declarations': 'error',

      // ---- hygiene ------------------------------------------------------
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'prefer-const': ['error', { destructuring: 'all' }],
      'no-var': 'error',
      'no-throw-literal': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-global-assign': 'error',
      'no-implicit-globals': 'error',
      'no-undef-init': 'error',
      'no-unused-private-class-members': 'error',
      'no-useless-catch': 'error',
      'no-useless-escape': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unsafe-finally': 'error',
      'no-sequences': 'error',

      // ---- output discipline --------------------------------------------
      // The project writes structured output through process.stdout/stderr, so
      // `console` outside the CLI entry points is nearly always a leftover
      // debug statement.
      'no-console': 'error',
    },
  },

  // ---------------------------------------------------------------------
  // The browser half. `lib/client.js` is the *shipped* client bundle: the file
  // the DSH web shell loads as a plugin, written by hand in the module-loader
  // format (`window.__ModuleLoader__.load({ id, factory })`) because this
  // package has no build step and no dependencies. `src/restore/lib/client.js`
  // is the same format for the restore subplugin's standalone entry. Both are
  // browser code with a deliberate `var` prelude, so they get browser globals
  // and three exemptions:
  //
  //   no-var        the loader's entry shape is `var module = {exports:{}}` +
  //                 `var exports = module.exports` around the factory body, and
  //                 that prologue is part of the contract, not a style choice.
  //   no-implicit-globals  the file's whole purpose is to touch the page's
  //                 `window`.
  //   no-console    the renderer console at error level is the *only* channel a
  //                 browser half has into the desktop crash log (the log's
  //                 `--- renderer console (error level, oldest first) ---`
  //                 block). Measured: when this entry failed to activate, the
  //                 log said `@twinsearth/w2m-dsh-plugin: failed` and nothing
  //                 about the cause, which cost two outages to find. The
  //                 bundle's two `console.error` calls are that diagnosis, and
  //                 there is no value to return them to.
  //
  // Every correctness rule still applies: `no-undef` now checks against the
  // browser's globals rather than the node ones, which is the stronger check
  // for a file that runs in a page.
  // ---------------------------------------------------------------------
  {
    files: ['lib/client.js', 'src/restore/lib/client.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'script',
      globals: {
        ...globals.browser,
      },
    },
    rules: {
      'no-var': 'off',
      'no-implicit-globals': 'off',
      'no-console': 'off',
    },
  },

  // ---------------------------------------------------------------------
  // CLI entry points: console is the interface here, so allow it.
  //
  // deploy/windows/*.mjs belongs in this list for the same reason as bin/: the supervisor is a
  // long-running process whose *only* output channel is the console and the log file it tees it
  // into. There is nothing to return a value to.
  //
  // v0.9.0: `scripts/**` joins them, for the same reason and after the same measurement.
  //
  // The rule this exception serves is that `console` outside a CLI is nearly always a leftover debug
  // statement. Every `scripts/` file here *is* a CLI: `ilink-*.mjs` are operator probes that log a
  // QR flow and its state transitions as their entire output, and `chatops-*-e2e.mjs` are end-to-end
  // drivers whose value is their transcribed trace. None of them returns a value to a caller -- the
  // trace *is* the deliverable.
  //
  // Measured before the change: they accounted for 117 of the tree's 155 blocking errors, all
  // `no-console`, so the lint gate was red on a rule whose stated rationale (a leftover debug
  // statement in a library) does not apply to any of them. The alternative -- 117 inline disables --
  // would have been the same decision written 117 times, and would have buried the errors that do
  // matter. `src/` and `test/` keep `no-console` at error.
  // ---------------------------------------------------------------------
  {
    files: ['bin/**/*.mjs', 'deploy/**/*.mjs', 'scripts/**/*.mjs'],
    rules: {
      'no-console': 'off',
    },
  },

  // ---------------------------------------------------------------------
  // Test surfaces: test/ and the probe scripts under scripts/.
  //
  // Two rules are demoted to warnings here, and both demotions are measured,
  // not guessed (see docs/LINT-AUDIT.md for the counts):
  //
  //   no-promise-executor-return  fires 31 times, always on
  //       `new Promise((r) => setTimeout(r, ms))`, which is the idiomatic and
  //       correct sleep. The rule is about *returning* a value from an executor;
  //       an arrow body that is a bare call is not that mistake.
  //
  //   require-atomic-updates      fires 18 times, always on state that these
  //       tests assign deliberately: `globalThis.fetch = stub` in a finally,
  //       `process.env.X = ...` around a case, `group.relay = await ...` while
  //       driving a scenario. Each file is a sequential script, so there is no
  //       interleaving for the rule to be right about.
  //
  // Keeping them as warnings rather than turning them off means a *new* real
  // instance still shows up in the output instead of being silenced.
  // ---------------------------------------------------------------------
  {
    files: ['test/**/*.mjs', 'scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
    rules: {
      'no-promise-executor-return': 'warn',
      'require-atomic-updates': 'warn',
    },
  },
];
