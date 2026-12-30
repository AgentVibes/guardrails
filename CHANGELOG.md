# Changelog

## 0.9.1 (2026-12-30)

`guardrails test` runs Rust doctests again when it picks cargo-nextest.

- **Before:** with cargo-nextest installed, `guardrails test` ran only `cargo nextest run`, which
  does not run doctests, so a failing doctest passed unseen. Plain `cargo test` runs them.
- **Now:** after nextest passes, `cargo test --doc` runs for the selected packages that have a
  library target, with the package, feature and lockfile flags of the call (`-p`, `--workspace`,
  `--exclude`, `--features`, `--all-features`, `--no-default-features`, `--locked`, `--offline`,
  `--frozen`, `--manifest-path`). It is skipped, with one line on stderr, when no selected
  package has a library target or when none of their doc comments holds a code block (or a
  `#[doc = include_str!(...)]`).
- `TaskProvider.after` now also gets the task's arguments.

## 0.9.0 (2026-12-30)

`guardrails doctor` checks the package manager: pnpm, version 12 or later.

- **New findings of the kind `package-manager`** in the toolchain scan. `npm` and `yarn`: a
  tracked `package-lock.json` or `yarn.lock`, `packageManager`, and calls in `package.json`
  scripts and workflow `run:` lines. `pnpm`: `packageManager` or a mise file pins a version
  below 12. The lowest version is `packageManager.minMajor` in `configs/toolchain.json`.
- **Exceptions** work as for the other tools: `[[toolchain.allow]]` with `tool = "npm"`,
  `"yarn"` or `"pnpm"` and a reason.
- **The reusable gate installs pnpm 12.31.0 by default** (before: 10.12.1). A repository that
  pins `packageManager` still gets its own version. One that pins nothing and keeps settings
  in `package.json#pnpm` must pin a version or move them to `pnpm-workspace.yaml`: pnpm 12
  does not read them there.
- **On upgrade:** the severity stays `warning`, so `doctor` exits as before, but its wiring can
  go from `on` to `partial`. With `severity = "error"` the new findings make it exit 1.

## 0.8.0 (2026-12-25)

`guardrails doctor` says when Biome runs nowhere. Before, a repository whose `lint` was
`guardrails verify-diff` passed every wiring check, while Biome never ran and its errors
piled up unseen.

- **New wiring check `biome-runs`:** passes when a script in any tracked `package.json`,
  an agent hook, a git hook (`.husky`, `.githooks`, lefthook, pre-commit) or a CI file runs `biome check`, `biome lint`, `biome ci` or `guardrails lint` with Biome
  as its linter, or calls the reusable gate with `biome: true`. `guardrails verify` and
  `verify-diff` do not count: they never run Biome. A run that rewrites files
  (`--write`, `--fix`) and a comment line do not count either. The check alone does not lift a repository
  out of `off`. It is recorded in `run_wiring`; `projects_latest` gets no column for it,
  so the schema stays v2.
- **No `lint` bypass warning for a `lint` that already does what `guardrails lint` does:**
  Biome's checks, `guardrails verify-diff` and `guardrails doctor`, as this repository's own
  `lint` does. The warning stays for a `lint` that misses any of the three.
- **The reusable gate has a new input `biome`** (default `false`): it runs `biome ci .`. Off
  by default, so moving `@v0` turns nobody red; turn it on once `biome check .` is clean.
  The gate's self-test runs it.
- **On upgrade:** repositories where Biome runs nowhere go from `on` to `partial` in
  `doctor`. Exit codes do not change.

## 0.7.1 (2026-12-23)

`guardrails doctor` is faster in large repositories. What it says is the same.

- **The tool versions are asked at the same time**, while the tree is read. In a Rust
  project the three `cargo` questions no longer add up. A Rust tool that fails is asked
  once more, alone.
- **The tree is read once per run:** one walk for the TypeScript and the Rust override
  scan, one listing of the Cargo manifests and of the `package.json` files, one search
  for Biome configs.
- **Ignored folders cost less, in `verify`, `verify-diff` and `metrics` too:** a folder
  that git ignores as a whole (a vendored tree) is no longer checked file by file, and the
  file walks no longer ask the file system about each name.
- New test: `pnpm test:doctor`.

## 0.7.0 (2026-12-23)

The README of a package links to its documentation and live preview, and the links stay right.

- **New fields `docs` and `preview`** in `[npm]` and `[npm.packages."<name>"]`. A package without
  its own takes the repository's.
- **New command `guardrails links`:** checks that each README has these links and that every
  address opens. `--write` puts them into the README, in a block of its own.
- **New rule `pack-readme-links`** in `pack`, `verify-diff` and `hook-stop`: the block is missing or
  old. **New rule `pack-dead-link`** in `pack --release`: an address answers with an error.
- **On upgrade:** nothing fails until a repository sets `docs` or `preview`.

## 0.6.0 (2026-12-23)

What Rust's `#[allow]` and `#[expect]` hide is in the SARIF report. Small MobX
models, passed whole to small components.

- **New warning `observer-plain-props`:** an `observer(…)` component whose props type,
  written in place, has fields of plain values and no model. Its parent reads the fields,
  so the parent re-renders and the `observer` has nothing to observe.
- **New warning `observer-early-deref`:** `<Title text={model.title} />` inside an
  observer. Pass the model and read the field in the child. Actions (`onX`), small models
  passed as `…Model`, and components imported from a package are not reported.
- **New warning `component-dir-fanout`:** more than 25 component files directly in one
  folder. Part of the structure check. New test: `pnpm test:component-dir`.
- **`metrics --check` gates five more counts:** `observerPlainPropsCount`,
  `reactMultiComponent`, `reactComponentTooLong` (errors only), `mobxModelTooLarge` and
  `maxComponentsPerDir` (a folder may always grow to 25 files).
- **`verify --sarif` reports what `#[allow]` and `#[expect]` hide**, with the
  attribute's place and reason in `suppressions`. clippy runs a second time and is told
  to report the lints these attributes name. A lint that would be off without the
  attribute too is left out, and so is what a macro allows in the code it writes, code
  from a build script, and code that only `#[allow(dead_code)]` code calls. The
  attribute can be in another file (`#![allow]` in `lib.rs`). If the second run fails or an answer cannot be explained,
  `suppressedFindings` says `unavailable` and why, with two exceptions: `dead_code` and
  `unfulfilled_lint_expectations` that no attribute explains are left out without a
  word. `#[rustfmt::skip]` stays not measured. Only a SARIF report of a project with such attributes takes longer. New
  test: `pnpm test:rust-hidden`.
- **Fix:** in a Rust file with the character literal `'\''`, the attributes after it were
  not read, so `#[allow]` and `#[expect]` there were missing from the overrides.
- **Fix:** the findings of `verify` were in another order on every run. They are sorted by
  file and place now, so two reports of the same code are the same.
- **On upgrade:** nothing fails. The three rules are warnings, and so are overrides that
  only the fix above finds. A baseline without the new counts gets a notice until
  `guardrails metrics --update-baseline` adopts them.

## 0.5.2 (2026-12-22)

- **`verify --sarif` also reports the findings a comment hides.** They come after the
  others, with `suppressions`: the comment's line and its reason. They are found by a
  second scan of a temporary copy in which the comments do not work, so only the files
  that have such a comment are scanned twice, and only for a SARIF report. What Rust's
  `#[allow]` and `#[expect]` hide is reported as not measured. Text output, `--json`
  and exit codes are unchanged. New test: `pnpm test:sarif-hidden`.
- **Fix:** a rule directory with a comment after it in `sgconfig.yml`
  (`- .ast-grep/rules # ours`) was taken for a missing one, so a checkout without
  `node_modules` could not be scanned with the running package's rules.

## 0.5.1 (2026-12-22)

- **New option `guardrails verify --sarif FILE`:** also writes the run as SARIF
  2.1.0 (`-` = stdout). Each finding has its exact place, the code there, the file's
  hash and a fingerprint that survives moved lines; the report names the worktree,
  commit, branch and uncommitted changes it was made from. A check that could not run
  is reported as not measured, and a run that scanned nothing replaces the old file.
  Text output, `--json` and exit codes are unchanged. Findings hidden by a suppression
  comment are not in the report yet. See README "SARIF". New test: `pnpm test:sarif`.
- **Fix:** in a terminal, Rust code that is not formatted was reported as "rustfmt
  could not be checked" (exit 2) instead of as findings: rustfmt colours its diff
  whenever `TERM` is set, and the colour codes hid the changed lines.
- **Fix:** the repository key in the recording database no longer contains the query
  of a remote URL (`https://host/owner/name.git?token=…`).

## 0.5.0 (2026-12-22)

npm packages are checked the way another project gets them.

- **New command `guardrails pack [names…]`.** It packs every publishable package of
  the workspace (or the named ones), reads the tarball, runs publint and Are the
  Types Wrong, then installs the tarball into an empty project, imports every
  export in Node and type-checks it. It reports undeclared and unused
  dependencies, missing files, shipped tests, exact versions of the repository's own
  packages and of peers, `react`/`mobx`/public `zod` outside `peerDependencies`,
  and a wrong registry. A public package's tarball also goes through the leak scan,
  `dist` included. `--release` fails when the version is already published. The
  consumer project needs `publint` and `@arethetypeswrong/cli` in its
  devDependencies; without them the command exits 2.
- **New table `[npm]` in `.agentvibes/project.toml`:** `visibility`, `registry`, and per
  package `runtime`, `status`, `use_when` and `allow` (rule → reason).
- **`verify-diff` and `hook-stop` judge new `package.json` lines** by the rules that need
  no build: exact ranges, singletons and the registry.
- **On upgrade:** nothing changes in a repository without an `[npm]` table.
- New test: `pnpm test:pack`. It needs the npm registry.

## 0.4.10 (2026-12-22)

Three rules against re-renders that MobX should decide, not React.

- **New error `view-timer-sets-state` (+ `view-timer-sets-state-ts`):** a
  `setTimeout`, `setInterval` or `requestAnimationFrame` callback that sets React
  state. The setter is recognised by its `useState` declaration in the same
  component or hook, not by its name, so `store.setX()` is not reported; a callback
  passed by name is followed to its declaration. Time belongs in a store or model as
  an observable. A one-off flag of a single leaf keeps its timer with
  `// ast-grep-ignore: view-timer-sets-state -- <why>`.
- **New error `force-render-state` (+ `force-render-state-ts`):**
  `const [, x] = useState(…)` or `const [, x] = useReducer(…)`, state whose value is
  thrown away to force a re-render.
- **New warning `mobx-model-too-large`:** a class that calls `make(Auto)Observable`
  with more than 250 lines or more than 12 getters. Part of the structure check;
  it never fails a run. New test: `pnpm test:mobx-model-size`.
- **On upgrade:** `verify` fails in a repo that already has either error;
  `verify-diff` and the hooks look only at changed lines, as for every rule.

## 0.4.9 (2026-12-21)

- **TypeScript 7.1: plain `typescript ^7.1.2` is now the recommendation.**
  `guardrails typecheck` recommends it and still accepts the split without a warning.
  `doctor` says the split can go once the repo's tools support 7.1 and names the
  lowest versions (tsdown 0.23.2, next 16.3.0, expo 56, dependency-cruiser 18.8.0;
  none for typescript-eslint and openapi-typescript). guardrails itself uses plain 7.1.2.
- **New `doctor` error:** `typescript` >= 7 with `dependency-cruiser` < 18.8.0 exits 1,
  because that check passes without checking anything.
  New test: `pnpm test:typescript-checks`.

## 0.4.8 (2026-12-15)

- **Repo-local `sgconfig.yml` rules now run in every language, not only TypeScript.**
  `guardrails verify` and `verify-diff` skipped the repo's own ast-grep rules in a
  repository with no TypeScript (a Rust-only one), so a `language: rust` rule at error
  severity reported nothing and the run exited 0, while `doctor` listed the rule as
  active. Such a repository is now scanned with its own `sgconfig.yml` alone (the
  canon is TypeScript, so it is not added); `verify-diff` looks at every changed file,
  not only `.ts`/`.tsx`; `hook-postedit` applies the repo rules to an edited `.rs`
  file together with clippy. Their findings count under `rust` in the run record.
  TypeScript and mixed repositories behave as before: the canon is never dropped.
  New test: `pnpm test:repo-rules-any-language`.

## 0.4.7 (2026-12-09)

- **`guardrails typecheck`, `doctor` and the toolchain scan understand the TypeScript 7
  split** (`typescript: npm:@typescript/typescript6@^6.0.2` next to
  `@typescript/native: npm:typescript@^7.0.2`). With `@typescript/native` at major >= 7,
  `tsc` is treated as native (priority 20, no legacy warning, no slow-tool finding for the
  6.x `typescript`). The legacy warning now recommends the split, and `doctor` prints a
  note that it is temporary until TypeScript 7.1 is stable and the API users work on it.
  guardrails itself uses the split.

## 0.4.6 (2026-12-01)

- **Toolchain speed report in `guardrails doctor` (`src/toolchain.ts`,
  `configs/toolchain.json`).** Scans tracked `package.json` files (root and
  workspaces, skipping `node_modules`) and `.github/workflows/*.yml|yaml` `run:`
  lines for `build|lint|typecheck|test|format` scripts that do not call
  `guardrails <verb>` and for slow JS tools (`eslint`/`@typescript-eslint`,
  `prettier`, `typescript < 7` without `@typescript/native-preview`, `webpack`,
  `@babel/core`/`babel-loader`/`babel-jest`, `terser`, `ts-node`, `jest`).
  Configurable under `[toolchain]` in `.agentvibes/project.toml`
  (`severity = "warning" | "error" | "off"` and `[[toolchain.allow]]` with
  non-placeholder reasons).
- **Task runner subcommands (`build`, `lint`, `typecheck`, `test`, `format`,
  `run`) and `guardrails providers`.** Each verb auto-detects the fastest
  provider in the checkout (`biome`, `oxlint`, `dprint`, `tsc` >= 7 / `tsgo` /
  legacy `tsc` with upgrade warning, `next --turbopack`, `vite`, `tsdown`,
  `vitest`, `bun`, `node --test`, `cargo`, `node` native type stripping >=
  22.18/23.6), forwards extra args after `--`, records durations via `time` as
  `task:<verb>`, and fails loudly with the install hint and `[tasks.<verb>]`
  config key when a binary is missing. Override in `.agentvibes/project.toml`
  with `[tasks.<verb>] provider = "..."` / `command = "..."` (or
  `[build] command = "..."`). `guardrails providers [--json]` lists every
  verb, provider, active selection, and reason.
- **`retired-ui-scope` and `retired-ui-scope-tsx` ban imports from retired UI
  package scopes.** Error-tier ast-grep rule pair covering `import`
  declarations, `export … from`, dynamic `import()` and `require()`, for both
  bare package specifiers and subpaths. Flags the public UI packages retired
  from `@byoklab/*` (`ui-tokens`, `ui-theme`, `ui-icons`, `ui-primitives`,
  `ui-components`, `ui-markdown`, `ui`, `editor-core`) and `@agentvibes/*`
  (`ui-*`, `editor-core`) with `@byok-ui/<same name>` as the replacement, and
  the private UI packages retired from `@byoklab/*` (`photo-core`, `ui-photo`,
  `ui-elements`, `ui-wiredrill`) with `@byok-ui-private/<same name>`. Other
  `@byoklab/*` packages (`site`, `house`, `site-config`, `site-doctor`,
  `agent-ui-*`, …) and non-UI `@agentvibes/*` packages are untouched.

## 0.4.5 (2026-11-25)

- **`[verify] exclude` applies to the full scan.** `verify` (without a
  diff) and `snapshot` now leave out TypeScript findings in excluded paths,
  and the override inventory leaves out inline suppressions there
  (`ast-grep-ignore`, `biome-ignore`, Rust `#[allow]`/`#[expect]`), as
  `verify-diff` and the Rust checks already did. `doctor` and the wiring
  report read the same inventory.
- **One finding per lint when two `[[rust.cargo]]` runs check a crate.** A
  crate checked by a host run and a wasm32 run reported each lint twice.
  Identical findings from several runs (same rule, file, line, column and
  message) are now merged. Inside one run the column is now part of the key
  too, so the same lint at two places on one line is two findings.

## 0.4.4 (2026-11-25)

Rust fixes found while rolling guardrails out to Rust repos.

- **`[verify] exclude` applies to Cargo roots.** A `Cargo.toml` whose
  repo-relative path matches is no Cargo root: `doctor` no longer counts
  vendored crates, and `verify`, `verify-diff` and `snapshot` no longer
  run clippy in them. A workspace member under the exclude is passed to
  clippy as `--exclude`, and findings in excluded paths are dropped. An
  exclude that is not a regular expression is now a config error (exit 2)
  instead of a crash. `hook-postedit` no longer runs clippy for an edit in
  an excluded `.rs` file, and `snapshot` records a Rust config error as
  Rust `unavailable` with the reason instead of failing.
- **`[[rust.cargo]]` sets how clippy runs per Cargo root:** `root`,
  `target` (`--target`), `packages` (`-p`) or `exclude_packages`
  (`--workspace --exclude`); several entries are several runs. Used by
  `verify`, `verify-diff`, `snapshot` and `hook-postedit`. A workspace with
  a wasm-only crate can now leave it out of the host run, or check it for its
  own target. A member no run checks is listed as a `verify-scope`
  override (`rule = "rust.cargo"`) that needs a reason, and `verify-diff`
  does not run cargo for a change only there. A crate whose path dependency
  is generated at build time cannot be left out this way, because cargo
  loads every member's path dependencies first (README, Rust).
- **`snapshot` records clippy warnings as warnings.** It used Clippy's
  `-D warnings` gate tier for every finding; it now uses the level Clippy
  gave the lint. `verify`, `verify-diff` and the hooks keep error tier.
- **`doctor` accepts the canon in each member's own `[lints]`** when there
  is no `[workspace.lints]` and every checked member's table meets the
  canon (`rust.clippy-strict` and `rust.lints-inherited` pass).
- **A placeholder reason is no reason.** `reason = "<explanation>"` (or
  `"<why>"`, the text our hints use) counts as missing and gets
  `override-without-reason`, in Rust attributes, inline suppressions and
  `[[override]]` declarations.
- **File-level `#![allow]` / `#![expect]` in test files are listed.** The
  test relaxation (a reasoned allow in test code is not an override) no
  longer covers an attribute at the top of a file, which switches the lint
  off for the whole file or test crate.

## 0.4.3 (2026-11-24)

- **`verify` and `snapshot` of this package's own checkout skip
  `rules/__fixtures__/`.** Those files are the examples each rule's test runs
  on, and `bad.ts` violates on purpose. `verify-diff` already skipped them;
  the full scan counted them, so a snapshot of this repo recorded 162 errors
  that were all fixtures. The checkout is recognised by its package name, as
  `doctor` does. In any other repo, `rules/__fixtures__/` is scanned as before.

- **A gated metric missing from an older `.guardrails/metrics.json` no
  longer fails `metrics --check`.** It was read as 0, so a release that adds
  a gated metric would turn every repo with an older baseline red. Now
  `--check` prints a notice that the metric is not yet gated (and lists it in
  `notYetGated` in `--json`), and `--update-baseline` adopts its current
  value (`adopted`). A present gated value that is not a number is now an
  unrecognised baseline shape. The per-file length baseline
  (`.guardrails/file-sloc.json`) is keyed by file, not by metric, so a release
  does not add keys to it; it is unchanged.

## 0.4.2 (2026-11-24)

- **A checkout without `node_modules` is scanned with the running
  package's rules.** A wired repo's `sgconfig.yml` lists
  `node_modules/@agentvibes/guardrails/rules`. In a checkout where
  dependencies are not installed (a fresh worktree), that dir is missing and
  ast-grep exited 6, so the findings were `unavailable`. Now `verify`,
  `verify-diff`, `snapshot` and the hooks scan with a temporary copy of the
  config that points that dir at the rules of the guardrails install that is
  running. The repo's file is not changed. `snapshot` prints a note (and a
  `notes` array in `--json`) that names the dir and the running version;
  `verify` and `verify-diff` print the same note on stderr. The version is
  `runs.guardrails_version`, as for every run. When another listed dir is
  missing too (not under `node_modules/@agentvibes/guardrails/`), nothing is
  replaced and the scan fails as before, naming the repo's `sgconfig.yml`.
- **`snapshot` records the languages when the findings are unavailable.**
  `runs.languages` and `projects_latest.languages` were NULL when the
  TypeScript findings could not be measured. `verify` now records them too
  when it stops before the TypeScript scan (preset drift, a config ast-grep
  cannot load, a bad `[severity]` or screen scope table).
- **A TypeScript findings failure is recorded per language**, like a Rust
  one: a `run_parts` row with `language = 'typescript'`, status
  `unavailable` and the reason. `projects_latest.findings_unavailable` now
  shows it (`typescript: <reason>`) for a run over the whole checkout; the
  error and warning counts keep the last measured run. The whole-run row
  (`language IS NULL`) is unchanged: still `unavailable` with the TypeScript
  reason.

## 0.4.1 (2026-11-24)

- **The agent hooks do nothing in a checkout without an install.** The hook
  command `guardrails init` writes now checks that the package is installed
  (`node_modules/.bin/guardrails` under `$CLAUDE_PROJECT_DIR`) and exits 0
  without output when it is not, so a fresh worktree no longer shows the
  agent a "command not found" error after every edit. README "Agent hooks".
- `init` rewrites a hook in the old form (`pnpm exec guardrails hook-…` and
  the yarn and npx variants) to the new one, in any repo, and keeps the rest
  of `.claude/settings.json`. A wrapped command is left as it is.
- `doctor` passes both forms. For the old form it prints an `upgrade:` line
  under the `hook-postedit` or `hook-stop` check, and `doctor --json` has a
  `hint` field on that check.

## 0.4.0 (2026-11-22)

- Languages. guardrails runs one adapter per language: `typescript`
  (`package.json` or `tsconfig.json`) and, new, `rust` (a `Cargo.toml`).
  Both found is a mixed repo; neither is `typescript`, as before. Set the
  list with `[languages] enabled = [...]` in `.agentvibes/project.toml`.
  README "Languages".
- Rust adapter (README "Rust"):
  - `verify`, `verify-diff`, `hook-stop` and `snapshot` run `cargo clippy
    --message-format=json --all-targets` and `cargo fmt --check`;
    `verify-diff` and `hook-stop` fail only on findings on added lines.
  - `hook-postedit` on a `.rs` file runs clippy for the package that owns it,
    with a time limit (`GUARDRAILS_CLIPPY_TIMEOUT_S`).
  - `doctor` has four wiring checks: `rust.clippy-strict` (the lint table
    against the shipped canon, `configs/rust-lints.toml`),
    `rust.lints-inherited`, `rust.toolchain` and `rust.ci`.
  - The override inventory lists every `#[allow]`, `#![allow]` and
    `#[expect]` (`rust-allow`) and every canon lint lowered in `Cargo.toml`
    (`cargo-lint`).
  - `init` writes the canon lint table, `[lints] workspace = true`,
    `rust-toolchain.toml`, `clippy.toml` and the Claude Code hooks.
- **A check that could not run is exit 2.** `verify` and `verify-diff` exit 2
  (when there is no error finding) if a check could not run: a Rust build
  that does not compile, or cargo missing or timing out. Before, a TypeScript
  repo had no such case.
- **Behaviour change for TypeScript repos that contain a `Cargo.toml`** (a
  Tauri app, a native module): they are now detected as mixed, so `verify`,
  `verify-diff` and `hook-stop` also run clippy and rustfmt, `doctor` reports
  the Rust tools and wiring checks, and a machine without cargo gets exit 2
  from `verify`. To keep the old behaviour, set
  `[languages] enabled = ["typescript"]`.
- Recording schema v2. The migration only adds columns and keeps every v1
  row (tested on a copy of a real database: every table's row count is the
  same before and after):
  - `runs.languages`;
  - `run_parts.language`. A run now has its usual findings row with
    `language` NULL, plus one findings row per language checked, so readers
    that select one findings row per run add `AND language IS NULL`;
  - `run_wiring.adapter`;
  - `tool` in `run_rule_counts`, `run_findings` and `findings_latest`;
  - in `projects_latest`: `languages`, `findings_unavailable` and the
    `wiring_rust_*` columns.

  **guardrails 0.3 refuses a v2 database** ("the database is schema v2; this
  guardrails writes v1"). A database shared by several writers and readers
  must have all of them upgraded together.

## 0.3.1 (2026-11-22)

- doctor, snapshot and verify recognise a checkout of this package by its
  package.json name (`@agentvibes/guardrails`), not only when it is the
  install that is running. Before, an installed copy run against a separate
  checkout of this repo reported `installed`, `sgconfig-canon` and `preset` as
  missing and counted every canon rule in `rules/` as a repo rule shadowing
  the canon (61 extra overrides without a reason).
- In this package's own source, the overrides inventory and `verify-diff`
  skip `rules/__fixtures__/`: those files are rule-test inputs that violate,
  or suppress, on purpose. Consumer repos are scanned as before (tested both
  ways in `test:overrides`).
- This repo is wired to itself: `pnpm lint` runs `guardrails verify-diff` and
  `guardrails doctor` through a `guardrails` script (`node dist/cli.js`, since
  pnpm does not link a package's own bin), and `.claude/settings.json` runs
  the post-edit and Stop hooks the same way.

## 0.3.0 (2026-11-22)

- Per-file length ratchet: files in test directories (`tests/`, `test/`,
  `e2e/`, `spec/`, `__tests__/`, `__e2e__/`, `__mocks__/`) are test code and no
  longer gated, and `files_over_sloc_limit` counts the same files as the gate.
  An existing baseline that lists such files is not checked for them, and the
  next `--update-baseline` drops their entries.
- Comments, rule notes and docs no longer name private issue ids, private
  consumer repositories or internal notes; they describe the case in plain
  words. `.guardrails/leaks.txt` makes `pnpm leaks` fail on an issue id, so
  ids cannot return.
- Recording: the first runs that race on a new database no longer lose a
  write. Switching the file to WAL opens a read transaction and upgrades it
  to a write, and SQLite does not apply busy_timeout to that upgrade, so a
  losing run got "database is locked" at once. The switch now retries for up
  to 5 s.
- `time`: `--name` is read only for `time`, so `guardrails deploy --name x`
  passes `--name x` to the deploy plugin again. `guardrails --json time -- CMD`
  also leaves the flags after `--` to CMD.
- `guardrails time [--name N] -- CMD` runs a command, passes its output and
  exit code through, and, while recording, stores its wall-clock time as
  metric `build_ms` (or N; `projects_latest.build_ms`). A run that does not
  exit 0 is recorded without a time. 127 when the command cannot start.
- `guardrails snapshot [path]` records one checkout into the recording
  database, whether or not it uses guardrails, and writes nothing into it.
  Each part is measured on its own; one that fails is recorded `unavailable`
  with its reason, so a repo without guardrails is wiring `off` with its
  metrics. Exit 2 only when the path is not a directory or the record fails.
- Recorded metrics (from `metrics` while recording, and `snapshot`): `sloc`,
  `avg_file_sloc`, `files_over_sloc_limit`, `loc` and `loc.<language>`,
  `git_worktrees`, `git_local_branches`; the matching `projects_latest`
  columns are filled.
- The overrides inventory skips gitignored files: a suppression in generated
  code is not the project's override.
- Recording: with `GUARDRAILS_RECORD=1` (or a database path), `verify`,
  `verify-diff`, `metrics` and `hook-stop` append what they measured to a
  SQLite database: one `runs` row per run with its sha, branch, command,
  duration, exit code and tool versions; findings counted by rule and tier
  plus the top 200; overrides with their reasons; wiring checks; metrics.
  Flat `projects_latest` / `findings_latest` / `overrides_latest` /
  `metric_history` tables (STRICT, one integer `id`) are refreshed for
  faceted browsers, so "wired but overridden" is one filter. Only a
  full-checkout measurement refreshes them. Database: `[record] db` in
  `$XDG_CONFIG_HOME/agentvibes/guardrails.toml`, else
  `$XDG_STATE_HOME/agentvibes/guardrails.sqlite`. Schema v1 is documented in
  README "Recording"; readers import `@agentvibes/guardrails/record`.
  Recording never changes an exit code.
- `engines.node` is now `>=22.13.0`, the first 22.x with `node:sqlite`.
  It is loaded only when a run records.
- `doctor` reports wiring: seven checks (installed, sgconfig lists the canon
  rule dir, lint script runs guardrails, CI runs it, the post-edit and stop
  hooks are registered, no preset drift), each with its evidence, and a state
  `off` / `partial` / `on`. `on` needs every check AND zero overrides.
  `detectWiring(root)` is exported as `@agentvibes/guardrails/wiring`. The
  exit code is unchanged. The text output lists at most 20 override findings;
  `--json` lists all.
- Overrides inventory: `verify` and `doctor` list every deviation from the
  canon (inline `ast-grep-ignore` / `biome-ignore`, `[verify]` scopes,
  biome rule overrides, repo rules reusing a canon id, a raised
  `max_file_sloc`) with its reason, under `overrides` in `--json`. Every
  override is a warning, `canon-overridden`, reason or not; a reason-less one
  is also `override-without-reason`; a declaration that
  matches nothing is `override-declared-unused`. Configured overrides take
  their reason from `[[override]]` in `.agentvibes/project.toml`.
  `collectOverrides(root)` is exported as `@agentvibes/guardrails/overrides`.
- Biome preset: a rule override beyond `noConsole` / test-scoped
  `noEmptyBlockStatements` is no longer drift when declared in
  `[[override]]` with the same rule, the entry's exact `includes` and a
  reason. Undeclared ones still gate. An unreadable `[[override]]` table is
  drift (`override-config`).
- New dependencies: `smol-toml` (parses `[[override]]`), `zod` (validates it).
- CLI: `<command> --help` prints usage; an unknown option is a usage error
  (exit 2); a path target that does not exist is exit 2. Before, an unknown
  flag fell through to ast-grep as a scan target: `guardrails metrics --help`
  made ast-grep print its own help with exit 0, and the JSON parse crashed
  with "ast-grep produced unparsable JSON (exit 0)". Targets now follow `--`
  in the ast-grep call, and that error shows the start of stdout.
