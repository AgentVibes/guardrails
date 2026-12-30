# @agentvibes/guardrails

Verification toolkit that makes agents write simple code. One package holds the
canonical ast-grep rule set (moved here from the agent-skills `defensive-errors`
skill — this repo is now the source of truth; the skill and hooks consume
builds of this package), the react structure check, an added-lines diff
ratchet, and the shared biome/tsconfig presets.

## Install

```sh
pnpm add -D @agentvibes/guardrails
```

Tools (ast-grep, biome) are not npm dependencies: the CLI resolves them from
PATH, falls back to `mise x <tool>@<pin>` using the pins in this package's
`mise.toml`, and prints a one-line install hint when neither works.

**Biome must be 2.5 or newer.** The preset writes
`linter.rules.preset: "recommended"`, a key biome 2.4 does not know, so an older
biome refuses the whole config rather than degrading — it lints nothing and says
`Found an unknown key 'preset'`. Biome v1 refuses it harder still, on
`includes`, `root` and `assist` as well. Measured across the fleet on
2026-09-07: of 18 repos with a readable biome, twelve were on 1.9.4.

Adopting the preset, and what a repo may keep in its own `biome.json`, is
[Presets](#presets) below. Drift fails `guardrails verify` (exit 2) and
`guardrails doctor` (exit 1) in every repo, so migrate before you upgrade.

Installing straight from git (`github:AgentVibes/guardrails#<sha>`) works —
the `prepare` script builds `dist/` at install time — but pnpm blocks
lifecycle scripts of git-hosted deps by default, and the unblock knob moved
between pnpm versions:

| pnpm | where to allow the build |
|---|---|
| 10.0–10.4 | `package.json` → `pnpm.onlyBuiltDependencies: ["@agentvibes/guardrails"]` |
| 10.5+ | `pnpm-workspace.yaml` → `onlyBuiltDependencies: ["@agentvibes/guardrails"]` |
| 11+ | `pnpm-workspace.yaml` → `allowBuilds` keyed by the exact resolved spec |

(or install from the registry once the package is published).

## Commands

All subcommands accept `--json`.

| command | what | exit |
|---|---|---|
| `guardrails verify [paths]` | full scan: rule canon + text-greps + structure (one component per file, 120-line error / 90-line warning; MobX model over 250 lines or 12 getters, folder with more than 25 component files, warnings); in a repo with Rust, also clippy and rustfmt ([Rust](#rust)). `--sarif FILE` also writes the run as [SARIF](#sarif) | 1 on any error-tier finding, else 2 when a check could not run |
| `guardrails verify-diff [--base R]` | ratchet: error-tier findings on lines your diff ADDED vs merge-base; falls back to whole-file, then whole-tree — never to silence; also judges every file the diff grew against the [per-file length ratchet](#per-file-length-ratchet) | 1 on new findings only, else 2 when a check could not run |
| `guardrails pack [names]` | checks built npm packages as another project gets them ([npm packages](#npm-packages)); `--release` also fails when the version is already published or a link is dead | 1 on any finding, 2 when a check could not run |
| `guardrails links [names]` | the README of each package has the documentation and preview links of `[npm]`, and every address opens ([npm packages](#npm-packages)); `--write` puts the links into the README | 1 on any finding, 2 when a site gives no answer |
| `guardrails doctor` | languages, tool versions + resolution route (cargo, clippy, rustfmt for Rust), ruleset SHA, config discovery, [wiring](#wiring) | 1 if a tool an enabled language needs is missing |
| `guardrails init` | writes `sgconfig.yml`, `biome.json` (extends the preset), and a detected-and-materialized `[stack]` in `.agentvibes/project.toml`; for Rust, the lint table, `rust-toolchain.toml`, `clippy.toml` and the hooks ([Rust](#rust)) | 0 |
| `guardrails metrics [paths]` | per-component (loc, hooks, props, observer, JSX depth, branching), per-file (sloc, context-cost) and per-project metrics; `--check` compares the GATED set against the committed `.guardrails/metrics.json` baseline (recomputes facts, never trusts the file); `--update-baseline` tightens it (2% hysteresis, never loosens without `--force`); a gated metric the baseline has no entry for (the file predates the release that gated it) is reported as not yet gated instead of failing, and `--update-baseline` adopts its current value; `--snapshot` appends a JSONL trend row. Both `--check` and `--update-baseline` also run the [per-file length ratchet](#per-file-length-ratchet) | 1 on ratchet regression, 2 when `--check` finds no baseline or the length threshold is invalid |
| `guardrails snapshot [path]` | records one checkout (default `.`) into the [recording database](#recording), whether or not that repo uses guardrails; writes nothing into it | 2 when the path is not a directory or the record cannot be written; never 1 |
| `guardrails time [--name N] -- CMD` | runs CMD with its output passed through; while [recording](#recording), stores its wall-clock time in ms as metric N (default `build_ms`) when it exits 0 | CMD's own exit code; 127 when CMD cannot start; 2 on a usage error |
| `guardrails build\|lint\|typecheck\|test\|format [-- args]` | runs the fastest detected provider for the verb ([Tasks](#tasks)) and records duration as `task:<verb>` | tool's own exit code; 2 if provider binary missing or config invalid |
| `guardrails run <file> [args]` | runs `<file>` with native Node type stripping (`>= 22.18/23.6`) else `bun`, recording as `task:run` | script's own exit code; 2 if binary missing |
| `guardrails providers` | lists all task verbs, available providers, which is active and why | 0 (2 on bad `[tasks]` config) |

### SARIF

`guardrails verify --sarif report.sarif` also writes the run as
[SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html);
`-` writes it to stdout in place of the text. The normal output, `--json` and
the exit codes do not change, except that a report that cannot be written exits 2.

- **Results** are exactly the findings `--json` lists, then the hidden ones, each with its place (line
  and column, start and end, when the tool reports columns), the code there, a few
  lines around it, and the hash of the file. Columns count Unicode code points.
- **`partialFingerprints["guardrailsFinding/v1"]`** recognises a finding after
  lines move: rule, file, the text of its line, and its number
  among identical ones.
- **`properties.guardrails.checkout`** says which code was scanned: the top of the
  working tree, commit, branch, and whether there were uncommitted changes. Results
  of two worktrees, or of one before and after a commit, are different results.
- **A check that could not run is not zero findings.** `checks` lists each language
  as `measured` or `unavailable` with the reasons, and `executionSuccessful` is
  `false`. A run that scanned nothing (a broken config, a missing path) still
  replaces the file and has no `results` at all.
- **Findings hidden in the source**, by a comment (`ast-grep-ignore`, also in its JSX
  form) or by Rust's `#[allow]` and `#[expect]`, have one entry in `suppressions`, with
  the place of the comment or attribute and its reason; the others have an empty list.
  The place can be in another file: `#![allow]` in `lib.rs` covers the crate. Leave the
  hidden ones out when you count problems. `suppressedFindings` says for which tools they
  were looked for, and why not for the others: `rustfmt` does not tell what
  `#[rustfmt::skip]` hides.

The report contains source code and the absolute path of the checkout. Credentials
in the remote's URL are left out. Add the file to `.gitignore`.

Gated (ratchet, lower = better): p90 component_loc, useState density,
inline-map-row count, p90 context-cost, runInAction count, async-in-store,
new-Map-in-store, reactions total, loading-boolean shapes, and the counts below.
Everything else is observe-only.

| gated count | what it counts |
|---|---|
| `observerPlainPropsCount` | `observer-plain-props` findings |
| `reactMultiComponent` | `react-multi-component` findings |
| `reactComponentTooLong` | `react-component-too-long` errors (over 120 lines), not its warnings |
| `mobxModelTooLarge` | `mobx-model-too-large` findings |
| `maxComponentsPerDir` | component files directly in the fullest folder; up to 25, the limit of `component-dir-fanout`, is never a regression |

The ratchet stops these counts from rising, and `--update-baseline` lowers the
ceiling as they fall. `verify-diff` cannot do that: it judges only error-tier
findings on new lines. A baseline from before these counts existed stays green
until `--update-baseline` adopts them.

Counter provenance: runInAction / async-in-store / new-Map-in-store /
inline-map-row are finding counts of the canon rules (`store-no-runinaction`,
`store-async-method`, `store-new-map`, `inline-map-row` + tsx twins) — the
metric counts exactly what `verify` gates. Note the rules' scoping:
"store" means a class calling `make(Auto)Observable` (not a name/path
heuristic), and `async_in_store` counts only async methods that mutate `this`
WITHOUT a `runInAction` patch — the patched ones are already in
`runInAction_count`, so the two counters partition the should-be-`flow()`
population without double counting. `reactions_total` is a direct AST
count (no rule yet). `loading_boolean_shapes` is deliberately NOT the
`state-loading-boolean-shape` rule: the rule fires only on type-level shapes
where the outcome is recorded twice (loading flag + second outcome/payload
field), while the metric also counts lone boolean progress-flag declarations
(`loading = false` class fields) — the wider Resource<T> migration target.

## npm packages

A package can pass every check in its own repository and still break after `npm install`: there, the
workspace provides what the package forgot to declare. `guardrails pack` checks the packed files instead.

```toml
# .agentvibes/project.toml
[npm]
visibility = "private"                          # private | public
registry = "https://npm.example.com/"           # every package's publishConfig.registry must be this
docs = "https://acme.example.com/docs"          # optional: for the packages that name no own docs or preview

[npm.packages."@acme/widgets"]                  # optional, per package
runtime = "react-native"                        # node (default) | browser | react-native
status = "stable"                               # experimental | stable | deprecated, for a catalog
use_when = "A screen needs our standard controls"
docs = "https://acme.example.com/docs/widgets"
preview = "https://acme.example.com/gallery"    # the page that shows the components live

[npm.packages."@acme/widgets".allow]
pack-exact-range = "The meta-package pins one matching set"
```

Build first, then run `guardrails pack`. Add `publint` and `@arethetypeswrong/cli` to devDependencies.

| rule | what is wrong |
|---|---|
| `pack-undeclared-dependency` | a packed file imports a package that is not declared; imports are read from the syntax tree, so example code in a string does not count |
| `pack-unused-dependency` | a dependency that no packed file imports |
| `pack-missing-file`, `pack-no-entry` | `exports`, `main`, `types` or `bin` names a file that is not packed, or there is no entry at all |
| `pack-ships-tests` | test files in the package |
| `pack-exact-range` | a sibling package or a peer pinned to one version (`workspace:*` is published as one) |
| `pack-singleton-dependency` | `react`, `react-dom`, `react-native` or `mobx` in `dependencies`, or `zod` there while the public types use it |
| `pack-local-range` | `workspace:`, `link:`, `file:` or `catalog:` left in the packed manifest |
| `pack-registry` | `publishConfig.registry` does not fit `[npm]` |
| `pack-publint`, `pack-attw` | [publint](https://publint.dev) `--strict`, [Are the Types Wrong](https://github.com/arethetypeswrong/arethetypeswrong.github.io) |
| `pack-install`, `pack-import`, `pack-types` | the tarball does not install, load in Node, or type-check in an empty project |
| `pack-version-taken` | with `--release`: this version is already in the registry |
| `pack-readme-links` | the README has no block with the `docs` and `preview` links of `[npm]`, or an old one |
| `pack-dead-link` | with `--release`: a `docs` or `preview` address answers with an error; for a public package also when it leads to another site, such as a sign-in |
| `leak:*` | public packages only: a [leak pattern](#leak-gate) in the packed files, `dist` included; cannot be allowed |

A `browser` or `react-native` package is not imported, because plain Node cannot load it. The command
prints that as «not run». An allowed rule is printed with its reason.

`verify-diff` and `hook-stop` apply `pack-exact-range`, `pack-singleton-dependency` and `pack-registry`
to the lines a diff adds to a `package.json`, in a repository that has an `[npm]` table. They report
`pack-readme-links` for every package, because the edit that breaks a README is in `project.toml`.

### Links in the README

Write the address of the documentation and of the live preview in `[npm]`, then run
`guardrails links --write`. It puts this block under the title of each README and changes nothing else:

```md
<!-- guardrails:links: from .agentvibes/project.toml, `guardrails links --write` -->
[Documentation](https://acme.example.com/docs/widgets) · [Live preview](https://acme.example.com/gallery)
<!-- /guardrails:links -->
```

When an address changes, change it in `[npm]` and run the command again; until then `verify-diff` fails.
A site can also go away without a commit, so run `guardrails links` on a schedule or before a release.
The registry shows the README of the last published version: publish to update it there.

## Per-file length ratchet

No production file may hold more than **500 SLOC** (lines minus imports,
blank lines and comment-only lines — the `file_sloc` that `metrics` reports).
Test files, stories, showcases and `.d.ts` files are excluded, as for every
metric. So is every file in a test directory (`tests/`, `test/`, `e2e/`,
`spec/`, `__tests__/`, `__e2e__/`, `__mocks__/`), such as a shared harness or an
end-to-end script; the recorded `files_over_sloc_limit` counts the same files.
Files that were already longer when a repo adopted the ratchet are
listed in a committed baseline, `.guardrails/file-sloc.json`, each with its own
ceiling:

```json
{ "version": 1, "threshold": 500, "files": { "src/legacy/bigStore.ts": 812 } }
```

- A listed file fails when it grows past its ceiling.
- Any other file fails when it crosses the threshold (exactly 500 passes).
- `guardrails metrics --update-baseline` lowers a ceiling as soon as its file
  shrinks (no hysteresis: SLOC is an exact count), and drops the entry once the
  file is back under the threshold or deleted. It never raises a ceiling and
  never lists a new file; only the first creation and `--force` do, and that
  diff is reviewed like any other loosening.
- A renamed listed file keeps its ceiling: renames since the merge base are
  followed by `verify-diff`, `metrics --check` and `--update-baseline`.

Where it runs: `guardrails metrics --check` judges every file in its targets;
`guardrails verify-diff` (and so `hook-stop`) judges only the files the diff
grew — untracked files and files with added lines on the added-lines rung,
every changed file on the whole-file rung, every file on the whole-tree rung.
A pure rename or a deletions-only edit is not judged. Without a baseline file
nothing is grandfathered: run `guardrails metrics --update-baseline` once and
commit `.guardrails/file-sloc.json` next to `metrics.json`.

The threshold is configurable; a value that is not a positive integer exits 2
instead of falling back to the default:

```toml
# .agentvibes/project.toml
[metrics]
max_file_sloc = 400
```

`GUARDRAILS_MAX_FILE_SLOC` in the environment overrides the file.

## CI gate (reusable workflow)

Add the whole gate as one job:

```yaml
jobs:
  guardrails:
    uses: AgentVibes/guardrails/.github/workflows/guardrails-gate.yml@v0
    # with:
    #   leaks: true        # recommended for public repos
    #   biome: true        # also run `biome ci .`; turn on once `biome check .` is clean
    #   base: origin/main  # override the merge-base ladder
```

It checks out with full history, installs the pinned toolchain via mise, runs
`pnpm install --frozen-lockfile`, then BLOCKING `guardrails verify-diff` and
`guardrails metrics --check` (skipped with a loud `::notice::` when the repo
has no `.guardrails/metrics.json` baseline — never silently).

Neither of those runs Biome. `biome: true` adds a BLOCKING `biome ci .` over the
whole repo; Biome comes from the repo's `@biomejs/biome` devDependency or from
a `biome <version>` line in `tool_versions`, and the step fails, saying so, when
there is neither. It is off by default, so that moving `@v0` does not turn a
repo with Biome debt red.

Workspaces that reach outside their repo (`link:../<repo>/...` overrides,
`../../<org>/<repo>` workspace globs) pass
`sibling_repos: "owner/repo owner2/repo2"`: the gate then checks the main
repo out at `repos/<org>/<repo>` depth and shallow-clones each sibling at its
own `repos/<owner>/<name>`, reproducing a `gits/<org>/<repo>` disk layout so
the relative escapes resolve. **Each sibling path is removed and re-cloned on
every run.** A self-hosted runner keeps its `_work` directory between jobs and
`actions/checkout` cleans only its own path, so the leftovers used to make the
step exit 128 on every run after the first — before install, so the ratchet
showed as `skipped` rather than as not-run. Re-cloning also keeps
the sibling current: gating against last week's sibling is a wrong answer, not
a cheap one. Listing the repo under test in `sibling_repos` is refused — that
path holds the run's own checkout. Private siblings additionally need
`secrets: { sibling_token: <PAT with read on them> }` — the default job token
cannot reach other repos. `@v0` is a
moving tag that follows validated releases, actions-style; pin `@<commit-sha>`
if your repo wants immutable supply-chain refs.

**Mandatory adoption step — prove the gate can fail.** After wiring the job,
open a throwaway PR containing an error-tier violation and watch it go red:

```sh
git checkout -b gate-red-team
printf 'export const boom = (x: unknown) => x as any;\n' > gateRedTeam.ts
git add gateRedTeam.ts && git commit -m "red-team the guardrails gate" && git push -u origin gate-red-team
# open the PR → the guardrails job MUST fail on as-any-escape.
# Then close the PR and delete the branch.
```

A gate that has never been seen red proves nothing — do not skip this.

## Agent hooks

guardrails has two Claude Code hooks: `hook-postedit` after every edit and
`hook-stop` when the agent wants to stop (both below). They live in the
repo's `.claude/settings.json`, so they also run in a checkout where nobody
ran `pnpm install` yet, such as a fresh worktree. A bare
`pnpm exec guardrails hook-postedit` fails there with "command not found",
and the agent sees that error after every edit.

So each command first checks that the package is installed, and exits 0
without output when it is not. This is the form `guardrails init` writes in
a pnpm repo:

```json
{ "hooks": {
  "PostToolUse": [ { "matcher": "Edit|Write|MultiEdit", "hooks": [{ "type": "command", "timeout": 120,
    "command": "sh -c '[ -x \"${CLAUDE_PROJECT_DIR:-.}/node_modules/.bin/guardrails\" ] || exit 0; exec pnpm exec guardrails hook-postedit'" }] } ],
  "Stop": [ { "hooks": [{ "type": "command", "timeout": 360,
    "command": "sh -c '[ -x \"${CLAUDE_PROJECT_DIR:-.}/node_modules/.bin/guardrails\" ] || exit 0; exec pnpm exec guardrails hook-stop'" }] } ] } }
```

The check reads `$CLAUDE_PROJECT_DIR` (Claude Code sets it to the project
root), or the current directory when it is not set. With a
`package-lock.json` the command runs `npx --no-install guardrails`; with a
`yarn.lock` it runs `yarn guardrails`, and an install state in
`.yarn/install-state.gz` (Plug'n'Play) also counts as installed. In a repo
without a lockfile it runs a `guardrails` found on `PATH`, and does nothing
when there is none.

**Upgrade.** `guardrails init` rewrites a hook in the old form
(`pnpm exec guardrails hook-…`, `yarn guardrails hook-…`,
`npx [--no-install] guardrails hook-…`, nothing else in the command) to the
form above, in any repo. It keeps the matcher, timeout and all other
settings, and leaves any other command alone, including one behind a wrapper.
`doctor` still passes the old form, with an `upgrade:` line under the check.
In a Rust repo `init` also adds a hook that is missing; in a TypeScript-only
repo it adds none.

## Stop hook

`guardrails hook-stop` is the "cannot say done over red findings" echelon: on
Claude Code's Stop event it runs the verify-diff ratchet over the session's
changed files and blocks the stop while NEW error-tier findings remain. Loop
breaker built in: after 3 blocks in one session (env
`GUARDRAILS_STOP_MAX_BLOCKS`) it stops blocking and prints a loud warning
instead — a wedged agent is worse than undercleaned code, and CI holds the
same line anyway. Like hook-postedit, it never fails the session on its own
defects.

Wire it with the command from [Agent hooks](#agent-hooks).

For a USER-level install (synced settings.json, per-machine tools), route
both hooks through an opt-hook.sh-style wrapper that no-ops when the tool is
absent on a host — a bare command errors on every event on machines without
the package.

## Iterate harness

`guardrails iterate --task <file|text> --cmd '<runner>'` is the
iterate-until-pass loop for cheap-model campaigns: run the agent command, run
the gate ITSELF (never trusting the agent's report), feed the findings back as
the next prompt's compact feedback, repeat to green or `--max` (default 6;
`--gate` overrides the default `verify-diff`). The runner gets the prompt on
stdin and via `$GUARDRAILS_PROMPT_FILE`, plus `$GUARDRAILS_ATTEMPT`:

```sh
guardrails iterate --task task.md \
  --cmd 'claude -p "$(cat "$GUARDRAILS_PROMPT_FILE")" --model sonnet' \
  --gate 'pnpm exec guardrails verify-diff && pnpm exec guardrails metrics --check'
```

Every attempt's tuple (agent exit, gate exit, gate tail, duration) is recorded
and printed (`--json` for harness pipelines).

## Post-edit hook

`guardrails hook-postedit` is the Claude Code PostToolUse hook: it reads the
hook JSON on stdin, and for an Edit/Write of a .ts/.tsx file scans just that
file, gating the lines the edit actually changed (merge-base ladder; Write,
untracked files, and unresolvable bases degrade to whole-file — never to
silence). Error-tier findings emit a blocking decision, warnings attach as
context. Wire it in settings.json with the command from
[Agent hooks](#agent-hooks).

## Leak gate

`guardrails leaks [paths]` is the public/private boundary gate: it scans every
text file for credential patterns, runs gitleaks when available, and exits 1
on any hit. The package ships only generic credential shapes; house marker
lists ship via private plugins/config — `.guardrails/leaks.txt`, a
`[leaks] patterns_file =` manifest entry, or the plugin contract's
`leakPatterns()` hook (see `@agentvibes/guardrails/plugin`). Pattern files are
one regex per line (`<id> <regex>`, `#` comments) and are themselves exempt
from the scan. This repo runs the gate against itself in `pnpm check` and CI.

## Deploy plugins

`guardrails deploy [args…]` is an extension point, not a deployer: the public
CLI resolves a plugin — `plugin = "<npm name>"` under `[deploy]` in
`.agentvibes/project.toml`, or a single `guardrails-plugin-*` dependency — and
hands it the args plus the `[deploy]` table. A plugin exports (default or
named `plugin`) an object `{ name, deploy(args, context) }`; the contract type
ships as `@agentvibes/guardrails/plugin`. All topology facts (hosts, orgs,
registries, SSO) live in private plugin packages; `guardrails leaks` enforces
that this package contains none.

## Presets

```jsonc
// biome.json
{ "extends": ["@agentvibes/guardrails/biome"] }
// tsconfig.json
{ "extends": "@agentvibes/guardrails/tsconfig" }
```

### One biome config per repo, and it is the preset

The biome preset is a preset, not a starting point. `guardrails verify` and
`guardrails doctor` check the repo for drift and name the offending keys in one
line. Three things count as drift:

| | what | why |
|---|---|---|
| a | `biome.json` does not list `@agentvibes/guardrails/biome` in `extends` | it is not using the preset at all |
| b | it extends the preset and then carries its own `formatter`, `javascript.formatter`, `json.formatter`, `linter` or `assist` | those are the preset's decisions, restated locally so they can drift |
| c | a second `biome.json` / `biome.jsonc` exists in the tree anywhere outside `node_modules` — build output (`dist`, `.next`, `coverage`) and dot-directories (`.claude`, `.git`, `.turbo`) included. An agent worktree kept inside the repo (`.claude/worktrees/<name>/`) carries its own `biome.json` and is reported when you run `verify` locally; CI checkouts have none | two configs means two answers |

Everything else stays legal, because it scopes or configures a parser rather
than restyling: `$schema`, `files` (a repo decides which of ITS paths are
linted), a language block such as `css.parser.tailwindDirectives`, and an
`overrides` entry that only turns `suspicious.noConsole` off for some paths (a
CLI has to print) or `suspicious.noEmptyBlockStatements` off for TEST paths.
A key is allowed exactly
when this check allows it, so this list and the code are one rulebook.

**Drift gates everywhere.** `verify` exits 2 and `doctor` exits 1, with the
offending keys named. Up to 0.2.4 this was opt-in through
`[biome] preset = "enforced"` in `.agentvibes/project.toml`; that line is now
inert and can be deleted. Valid and invalid example trees are in
`test/preset-drift/`.

The reusable gate workflow runs `verify-diff`, not `verify`, so a repo should
add a `guardrails doctor` (or `verify`) step to its own CI to gate drift there.

A rule the list above does not allow becomes legal when the repo declares it
with a reason (see "Overrides" below): an `[[override]]` with
`kind = "biome-rule"`, the same `<group>/<rule>`, the override entry's
`includes` exactly as `paths` (none for a repo-wide `linter.rules`), and a
non-empty `reason`. A top-level `linter` is then allowed only when it holds
nothing but declared `rules`. A declaration with other paths or no reason does
not count, and `extends`, the formatter keys, `assist` and a second config are
never escapable: they fork the preset.

## Overrides

An override is any place a repo deviates from the canon. `guardrails verify`
and `guardrails doctor` list every one with its reason. Each override is a
warning finding, `canon-overridden`, even when it has a reason: the reason makes
the deviation legitimate, not invisible. A reason-less one is a second warning,
`override-without-reason`. Warnings do not change an exit code. A repo that is
wired but overrides anything counts as partially wired, not fully wired.
`verify --json` and `doctor --json` carry the list as `overrides`; from
code, `collectOverrides(root)` from `@agentvibes/guardrails/overrides` returns it.

| kind | what | where the reason goes |
|---|---|---|
| `ast-grep-ignore` | `// ast-grep-ignore: <id>[, <id>]`, `/* … */`, the JSX form `{/* … */}`, and the bare `// ast-grep-ignore` (every rule, listed as `*`) | in the comment: `-- <why>` after the ids |
| `biome-ignore` | `// biome-ignore[-all\|-start] lint/<group>/<rule>` | in the comment: `: <why>`; biome's placeholder `<explanation>` is not a reason |
| `verify-scope` | `[verify] screens`, `kit_source`, `exclude` | `[[override]]`, `rule` = the key |
| `biome-rule` | a rule in a `biome.json` `overrides` entry or in `linter.rules`, `noConsole` included | `[[override]]`, `rule` = `<group>/<rule>`, `paths` = the entry's `includes` |
| `repo-rule-shadow` | a rule in a repo `ruleDir` that reuses a canon rule id | `[[override]]`, `rule` = the id |
| `metrics-limit` | `[metrics] max_file_sloc` above the default 500 | `[[override]]`, `rule = "max_file_sloc"` |

```toml
# .agentvibes/project.toml
[[override]]
kind   = "biome-rule"
rule   = "suspicious/noUndeclaredEnvVars"
paths  = ["**/scripts/**"]
reason = "deploy scripts read env set by the CI runner"
```

Not overrides: a `[severity]` raise and a lower `max_file_sloc` make the gate
stricter, and a severity lowering is refused outright. A declaration that
matches nothing in the repo is a warning, `override-declared-unused`. An
`[[override]]` table that does not parse, or names an unknown kind or key, is
drift: `verify` exits 2 and `doctor` exits 1 with the entry named.

Inline directives are read only where they start a line. A directive after code
on the same line is not listed. Text that looks like a directive at the start of
a line inside a template string is listed, because the scan does not parse
strings.

## Wiring

`guardrails doctor` reports whether guardrails actually runs in the repo, as
separate checks, each with its evidence (`doctor --json` → `wiring`; from
code, `detectWiring(root)` from `@agentvibes/guardrails/wiring`):

| check | passes when |
|---|---|
| `installed` | the root `package.json` lists `@agentvibes/guardrails` in `dependencies` or `devDependencies` |
| `sgconfig-canon` | `sgconfig.yml` `ruleDirs` lists `node_modules/@agentvibes/guardrails/rules`, so editors and bare `ast-grep` runs see the canon |
| `lint-script` | the `lint` or `check` script runs `guardrails verify\|verify-diff\|doctor\|metrics\|leaks`, directly, through one other package script, or through one file it runs (`scripts/lint/gate.sh`) |
| `ci` | a file in `.github/workflows`, `.gitea/workflows` or `.gitlab-ci.yml` uses the reusable gate, runs guardrails, or runs the lint script that passed above |
| `biome-runs` | Biome's checks run somewhere: a script in any tracked `package.json` (one level into the scripts and files it calls), an agent hook in `.claude/settings.json`, a git hook (`.husky/`, `.githooks/`, `lefthook.yml`, `.pre-commit-config.yaml`) or a CI file runs `biome check`, `biome lint`, `biome ci` or `guardrails lint` with Biome as its linter, or calls the reusable gate with `biome: true`. `guardrails verify` and `verify-diff` do not run Biome, so a `lint` of `guardrails verify-diff` passes `lint-script` and fails here. A run that rewrites files (`--write`, `--fix`) and a comment line do not count |
| `hook-postedit` | `.claude/settings.json` has a `PostToolUse` hook whose command runs `guardrails hook-postedit`, through any wrapper; the old form without the install check passes with an `upgrade:` hint ([Agent hooks](#agent-hooks)) |
| `hook-stop` | the same for a `Stop` hook and `guardrails hook-stop` |
| `preset` | no undeclared biome preset drift |

The state is `on` when every check passes AND the repo has no override of the
canon (see "Overrides"); `off` when nothing but the preset and `biome-runs` checks pass;
`partial` otherwise, which includes "fully wired, but overrides something".
Wiring is a report: it never changes `doctor`'s exit code, which stays the
tools-and-drift verdict.

The TypeScript checks (`installed`, `sgconfig-canon`, `lint-script`, `ci`,
`biome-runs`, `preset`) run only when TypeScript is enabled, the `rust.*` checks only when
Rust is (see [Languages](#languages)); the two hook checks are shared. A
Rust-only repo is `on` with the hook checks and the four Rust checks.

## Languages

guardrails runs one adapter per language. A repo's languages are detected:

| language | detected by |
|---|---|
| `typescript` | `package.json` or `tsconfig.json` in the repo root |
| `rust` | a `Cargo.toml` anywhere in the checkout, except under `node_modules`, `target`, `.git` and fixture directories (`fixtures`, `testdata`, `test-fixtures`) |

Both found means a mixed repo, and both adapters run. Neither found means
`typescript`, which is what guardrails did before it knew other languages.
`doctor` prints the languages and the evidence. To set the list yourself:

```toml
# .agentvibes/project.toml
[languages]
enabled = ["rust"]   # or ["typescript"], or both
```

An unknown language, an empty list or an unknown key is a config error:
`verify` exits 2 and `doctor` exits 1, with the problem named.

## Rust

For Rust, guardrails does not bring its own rules: the rules are Clippy's,
and guardrails checks that a repo runs Clippy strictly, lists every place it
switches a lint off, and gates new findings on the lines a diff added.

**Commands.**

- `verify` runs `cargo clippy --workspace --all-targets
  --message-format=json --keep-going -- --cap-lints warn` and `cargo fmt
  --all --check` in every Cargo root (a workspace root, or a crate that is in
  no workspace). The lint cap makes cargo check every crate even when one
  crate has a deny-level finding; each finding keeps its original level in
  the message, and every finding is error tier, because CI runs Clippy with
  `-D warnings`. `snapshot` observes rather than gates, so it records each
  finding at Clippy's own level: a `warn` lint is a warning there, a
  `deny` lint an error.
- `verify-diff` runs the same checks only in Cargo roots where a `.rs` file
  changed, and fails only on findings on added lines (the same rungs as
  TypeScript: added lines vs merge-base, else whole changed files, else the
  whole tree).
- `hook-postedit` on a `.rs` file runs `cargo clippy -p <package>` for the
  package that owns the file, and reports findings in that file on the
  lines the edit changed. For a whole-file write of a tracked file, findings
  on lines that are already in `HEAD` are warnings.
- `hook-stop` runs the `verify-diff` check for the session.
- `snapshot` runs the full check with `--locked` and, unless
  `CARGO_TARGET_DIR` is set, a target directory under
  `$XDG_CACHE_HOME/agentvibes/guardrails/cargo-target/`, so it writes nothing
  into the repo.

**Vendored crates and how clippy runs.** `[verify] exclude` (the regex of
[Scopes](#scopes--the-repo-states-a-fact-the-canon-says-which-rules-stand-down))
also applies to Rust: a `Cargo.toml` whose repo-relative path matches is not
a Cargo root, so `doctor`, `verify`, `verify-diff`, `snapshot` and the
hooks skip it; a workspace member there is passed to clippy as `--exclude`;
and findings in matching paths are dropped (cargo still compiles such a
crate when another one depends on it).

By default each Cargo root gets one host run of `cargo clippy --workspace`.
`[[rust.cargo]]` in `.agentvibes/project.toml` replaces that for one root
with one run per entry:

```toml
[[rust.cargo]]
root = "."                          # the Cargo root, repo-relative ("." = repo root)
exclude_packages = ["web"]          # --workspace --exclude web

[[rust.cargo]]
root = "."
target = "wasm32-unknown-unknown"   # --target …; "host" (the default) = no --target
packages = ["web"]                  # -p web instead of --workspace
```

| key | default | meaning |
|---|---|---|
| `root` | `"."` | the directory of the Cargo root the entry is for; it must be one `doctor` lists |
| `target` | `"host"` | a target triple passed as `--target` |
| `packages` | `[]` | run `-p` for these packages only |
| `exclude_packages` | `[]` | run `--workspace --exclude` for these packages |

`packages` and `exclude_packages` cannot both be set in one entry. A root
or package name that does not exist is a config error (exit 2 with the
reason), never a run that checks less than it says. `verify`,
`verify-diff`, `snapshot` and `hook-postedit` use the same runs; rustfmt
still runs once per root. A crate that two runs both check (a host run and a
wasm32 run) reports a lint once: identical findings (same rule, file, line,
column and message) from several runs are merged. **A member that no run checks is not checked at
all**: `verify-diff` does not run cargo for a change only there, its
findings are dropped, and the [override inventory](#overrides) lists it as a
`verify-scope` override (`rule = "rust.cargo"`) that needs a reason:
`[[override]] kind = "verify-scope", rule = "rust.cargo", reason = "…"`.

A crate whose path dependency is generated at build time cannot be left out
this way: cargo loads the whole workspace, every member's path dependencies
included, before it selects packages, so `--exclude` does not help. Generate
the dependency before the check, or move the crate out of the workspace
(Cargo's own `[workspace] exclude`) and into `[verify] exclude`.

cargo runs with your environment: `RUSTC_WRAPPER` (sccache) and
`CARGO_TARGET_DIR` are used as set. `GUARDRAILS_CLIPPY_TIMEOUT_S` limits each
cargo call; without it, `verify` and `verify-diff` have no limit,
`hook-postedit` has 90 s, `hook-stop` 300 s and `snapshot` 900 s.

**A check that cannot run is never a pass.** A build that does not compile,
a manifest cargo cannot load, a missing toolchain or a timeout makes that
check `unavailable` with the reason. `verify` and `verify-diff` print the
reason and exit 2 (exit 1 still wins when there are error findings), and a
recorded run stores the findings part as `unavailable`, not as zero. In a
mixed repo, the TypeScript findings are still recorded and
`projects_latest.findings_unavailable` names the language that could not be
measured. The hooks never fail an edit or a stop because of a tooling
problem: they print the reason on stderr and exit 0.

**Wiring checks** (`doctor`; each with its evidence):

| check | passes when |
|---|---|
| `rust.clippy-strict` | the lint table that governs each Cargo root (`[workspace.lints]` in a workspace root, `[lints]` in a single crate) has every canon entry at the canon level or stricter, and `pedantic` and `nursery` at `warn` or above with priority -1 or lower; in a workspace, also when every crate clippy checks has its own `[lints]` that meets the canon (members under `[verify] exclude` or left out of every `[[rust.cargo]]` run do not count) |
| `rust.lints-inherited` | every workspace member has `[lints] workspace = true` (a member with its own `[lints]` table fails, and its table is compared with the canon as an override); a workspace with no `[workspace.lints]` whose checked crates each carry the canon passes, as there is nothing to inherit |
| `rust.toolchain` | `rust-toolchain.toml` (or `rust-toolchain`) is in the Cargo root or the repo root |
| `rust.ci` | a CI workflow, or a script it runs, runs `cargo clippy` with `-D warnings` (on the command line or in `RUSTFLAGS`) and `cargo fmt --check`, or runs `guardrails verify`, `verify-diff` or the reusable gate |

**`init`** in a repo with Rust appends the canon to each Cargo root that has
no lint table, adds `[lints] workspace = true` to each member without
`[lints]`, writes `rust-toolchain.toml` (the installed stable version, with
`clippy` and `rustfmt`) and `clippy.toml` when they are missing, and adds the
`PostToolUse` and `Stop` hooks to `.claude/settings.json`. It only adds: an
existing table or file is left as it is and reported as skipped. In a repo
without TypeScript it writes none of the TypeScript files.

### The Clippy canon

The canon is `configs/rust-lints.toml` in this package. It follows common
Clippy practice for code that agents write: the strict groups as warnings
that CI turns into errors, plus the restriction lints that stop the usual
shortcuts.

| entry | level | why |
|---|---|---|
| `clippy::pedantic` | warn, priority -1 | the stricter default lints (casts that lose data, missing `#[must_use]`, needless pass-by-value). Priority -1 puts the group under single lints, so one lint can still be raised or, with a reason, lowered. |
| `clippy::nursery` | warn, priority -1 | newer lints that catch real mistakes (`missing_const_for_fn`, `significant_drop_tightening`). They are still maturing, so a false positive is an `#[expect]` with a reason, not a reason to drop the group. |
| `clippy::unwrap_used` | deny | an `unwrap()` turns a recoverable error into a panic and hides the error path. Return the error with `?`, or handle the `None`. |
| `clippy::expect_used` | deny | the same as `unwrap()` with a message. Where a panic is really right, say why with `#[expect(clippy::expect_used, reason = "…")]`. |
| `clippy::panic` | deny | an explicit `panic!` in library code is an error path nobody can handle. |
| `clippy::todo` | deny | `todo!()` compiles and then panics at run time: unfinished code that looks finished. |
| `clippy::unimplemented` | deny | the same, for `unimplemented!()`. |
| `clippy::dbg_macro` | deny | `dbg!` is debugging output left in the code. |
| `clippy::allow_attributes` | deny | `#[allow]` stays silent when the lint no longer fires, so it outlives its cause. `#[expect]` warns when it is no longer needed. |
| `clippy::allow_attributes_without_reason` | deny | every switched-off lint says why, with `reason = "…"`, the Rust form of `ast-grep-ignore: <rule> -- <why>`. |
| `clippy::undocumented_unsafe_blocks` | deny | every `unsafe` block has a `// SAFETY:` comment that says why it is sound. |
| `rust::unsafe_code` | deny | no `unsafe` unless a crate opts in, with a reason, where it really needs it. |

A repo may be stricter (`warn` → `deny`, `deny` → `forbid`). A canon lint set
lower, and any lint set to `allow`, is an override (below).

**Test code.** The shipped `clippy.toml` sets `allow-unwrap-in-tests`,
`allow-expect-in-tests` and `allow-panic-in-tests`: a failing test should
panic, and the error path it would otherwise need is noise. Nothing else is
relaxed for tests by Clippy. In the override list, an `#[allow]` or
`#[expect]` that has a `reason` and is in test code (a `#[cfg(test)]` or
`#[test]` item, a `cfg_attr(test, …)`, or a file under `tests/`, `benches/`
or `examples/`) is not listed; one without a reason is listed as usual. A
file-level `#![allow(…)]` or `#![expect(…)]` (at the top of a file, so it
covers the whole file, or the whole test crate for `tests/*.rs`) is always
listed, with its reason. A reason that is only a placeholder,
`reason = "<explanation>"` or `"<why>"`, counts as no reason.

**Overrides.** Two kinds are added to the [override inventory](#overrides):

| kind | what | where the reason goes |
|---|---|---|
| `rust-allow` | each lint named in `#[allow(…)]`, `#![allow(…)]` or `#[expect(…)]`, also inside `#[cfg_attr(…, …)]`; text in comments and strings is not read | `reason = "…"` in the same attribute |
| `cargo-lint` | a canon lint set lower than the canon, or any lint set to `allow`, in the lint table that governs a crate | `[[override]]`, `kind = "cargo-lint"`, `rule` = `clippy::<name>` (or `rust::<name>`), `paths` = the `Cargo.toml` |

To fix a finding or switch it off: fix it, or put
`#[expect(<lint>, reason = "<why this is legitimate>")]` on the item.

## Recording

guardrails can write what each run saw into a SQLite database, one row per
run, for dashboards and terminal views that compare many repos. Recording is
off unless you turn it on.

| `GUARDRAILS_RECORD` | effect |
|---|---|
| unset, empty or `0` | nothing is recorded |
| `1` | record to the configured database, else the default one |
| a path (`~/` is expanded) | record to that database |

- Configured database: `[record] db = "<path>"` in
  `$XDG_CONFIG_HOME/agentvibes/guardrails.toml` (`~/.config/…` when
  `XDG_CONFIG_HOME` is unset). Any other key under `[record]` is an error.
- Default database: `$XDG_STATE_HOME/agentvibes/guardrails.sqlite`
  (`~/.local/state/…` when unset). The directory is created on first write.

`verify`, `verify-diff`, `metrics`, `hook-stop` and `time` record. `hook-postedit`,
`doctor`, `init`, `leaks`, `deploy` and `iterate` do not. A database that
cannot be written prints one line on stderr and never changes the exit code:
a state database is not a gate.

`guardrails snapshot [path]` always records: with `GUARDRAILS_RECORD`
unset it uses the configured or default database. It measures every part
over the whole checkout, each on its own: a part that fails (preset drift, a
repo `sgconfig.yml` pointing at a canon that is not installed, a bad
`[[override]]` table) is recorded `unavailable` with the reason, and the
rest is still recorded. So a repo that does not use guardrails gets wiring
`off` and its metrics. It writes nothing into the repo, and a relative
`GUARDRAILS_RECORD` path is resolved where the command was typed. To record
many repos: `for r in ~/src/*/; do guardrails snapshot "$r"; done`. Node 22.13 or later is needed
(`node:sqlite`); it is loaded only when a run records.

Readers import `SCHEMA_VERSION`, the table and column maps and row types from
`@agentvibes/guardrails/record`. The database is in WAL mode, so a reader can
read while a run writes; writers wait up to 5 s for each other.

### What a run measures

A run records four parts. Each is `measured` (over the `full` checkout, a
`diff`, or given `paths`), `unavailable` (attempted, failed; with the
reason), or `skipped` (this command does not measure it).

| command | findings | overrides | wiring | metrics |
|---|---|---|---|---|
| `verify` | all tiers, `full` or `paths` | same scope | `full` | skipped |
| `verify-diff` | error tier only, `diff` | `full` | `full` | skipped |
| `hook-stop` | error tier only, `diff` | skipped | skipped | skipped |
| `metrics` | skipped | skipped | skipped | `full` or `paths` |
| `snapshot` | all tiers, `full` | `full` | `full` | `full` |
| `time` | skipped | skipped | skipped | `full` (one metric), or `unavailable` when CMD did not exit 0 |

### Schema (version 2)

Times are ISO-8601 UTC text. Booleans are `0`/`1`. `NULL` means "not
measured", never zero. The schema version is `PRAGMA user_version`; a newer
version than this guardrails knows is refused, never written.

**History tables** (appended, never rewritten):

| table | one row per | columns |
|---|---|---|
| `repos` | repo | `key` (unique), `host`, `owner`, `name` |
| `runs` | run | `repo_id`, `at`, `command`, `root`, `sha`, `branch`, `duration_ms`, `exit_code`, `guardrails_version`, `node_version`, `ast_grep_version`, `biome_version`, `wiring`, `errors`, `warnings`, `overrides`, `overrides_without_reason`, `languages` (v2: the enabled languages, comma-separated, `typescript,rust`; `NULL` for a v1 run) |
| `run_parts` | run × part, and run × language for findings | `run_id`, `part` (`findings`/`overrides`/`wiring`/`metrics`), `status` (`measured`/`unavailable`/`skipped`), `scope` (`full`/`diff`/`paths`), `reason`, `language` (v2: `NULL` for the part of the whole run; a `findings` row per language checked, `typescript` or `rust`) |
| `run_wiring` | run × wiring check | `run_id`, `check_id`, `pass`, `detail`, `adapter` (v2: `shared` for the hook checks, `typescript`, or `rust` for `rust.*`). Every check is here, also `biome-runs`, which has no `projects_latest` column yet |
| `run_rule_counts` | run × rule × tier × source | `run_id`, `rule`, `tier`, `source`, `count`, `tool` (v2: `ast-grep`, `guardrails`, `clippy`, `rustc`, `rustfmt`) |
| `run_findings` | finding, at most 200 per run, errors first | `run_id`, `rule`, `tier`, `source`, `file`, `line`, `message`, `tool` (v2) |
| `run_overrides` | override | `run_id`, `kind`, `rule`, `where`, `file`, `line`, `reason`, `has_reason` |

The repo key is `host/owner/name` from the `origin` remote: lowercase,
without `.git`, without `user:token@`, without a port. The scp form
(`git@host:owner/name`) and `ssh://` are read too. A GitLab subgroup stays in
the owner (`group/sub`). A checkout with no usable origin is
`local/<directory>`.

`runs.errors` and `runs.warnings` count code findings only: the
`canon-overridden` and `override-without-reason` warnings restate
`runs.overrides`, so they are counted there, and kept by source in
`run_rule_counts`. `runs.warnings` is `NULL` for an error-tier-only run.

**Latest tables**, for faceted browsers: one row per entity, refreshed for a
repo inside the same transaction as each run. Every one is `STRICT`, has a
single `id INTEGER PRIMARY KEY`, and only `INTEGER`, `REAL` and `TEXT`
columns. A part refreshes them only when measured over the `full` checkout,
so a diff run or a metrics run never blanks what a full `verify` measured;
the `*_run_id` columns say which run each group of columns came from.

| table | one row per | columns |
|---|---|---|
| `projects_latest` | repo | `key`, `host`, `owner`, `name`; `wiring` (`off`/`partial`/`on`); `wiring_installed`, `wiring_sgconfig_canon`, `wiring_lint_script`, `wiring_ci`, `wiring_hook_postedit`, `wiring_hook_stop`, `wiring_preset`, and (v2) `wiring_rust_clippy_strict`, `wiring_rust_lints_inherited`, `wiring_rust_toolchain`, `wiring_rust_ci`; `languages` (v2), `findings_unavailable` (v2: one `<language>: <reason>` line per language whose findings could not be measured, `NULL` when all were); `errors`, `warnings`, `overrides`, `overrides_without_reason`; `sloc`, `files`, `avg_file_sloc` (REAL), `files_over_sloc_limit`, `run_in_action`, `worktrees`, `local_branches`, `build_ms`; `last_run_at`, `last_sha`, `last_branch`, `last_command`; `wiring_run_id`, `findings_run_id`, `overrides_run_id` |
| `findings_latest` | code finding of the latest full `verify` | `repo`, `rule`, `tier`, `file`, `line`, `message`, `tool` (v2) |
| `overrides_latest` | override of the latest full measurement | `repo`, `kind`, `rule`, `where`, `reason`, `has_reason`, `file`, `line` |
| `metric_history` | run × metric | `run_id`, `repo`, `at`, `metric`, `value` (REAL) |

`metric_history` holds, for each full-scope `metrics` or `snapshot` run:

- every `metrics --json` number under its key (`p90ComponentLoc`,
  `runInActionCount`, `fileCount`, `hooksTotal.useState`, …);
- `sloc` (the production TS/TSX SLOC that `metrics` measures per file),
  `avg_file_sloc`, `files_over_sloc_limit` (files over `max_file_sloc`);
- `loc` (non-blank lines of the project's code files: tracked plus
  untracked-but-not-ignored, files over 2 MB skipped), `loc_files`, and
  `loc.<language>` (`loc.typescript`, `loc.tsx`, `loc.css`, `loc.rust`, …;
  `LANGUAGES` in `@agentvibes/guardrails/record` is the extension map);
- `git_worktrees` (open worktrees, the main one included) and
  `git_local_branches`;
- `errors`, `warnings`, `overrides` and `overrides_without_reason` from a
  full `verify` or `snapshot`.

`guardrails time -- pnpm build` adds `build_ms` (or the `--name` metric,
matching `[a-z][a-z0-9_.]*`). Everything after the first `--` is the
command's, so its flags never reach guardrails. A run that does not exit 0
is still recorded, with its exit code, but stores no time: a build that
failed halfway is not a build time. A time run changes only its own metric
in `projects_latest`; the other columns keep their values.

`projects_latest` reads `files` from `fileCount`, `run_in_action` from
`runInActionCount`, `worktrees` and `local_branches` from the `git_*`
metrics, and the other metric columns by their own names.

**v1 → v2.** The migration runs on the first write by a 0.4 guardrails, in
one transaction, and only adds columns: every v1 row is kept. It backfills
`tool` from `source` (`ast-grep` stays `ast-grep`, the other sources become
`guardrails`), `findings_latest.tool` from the rule name (guardrails' own
rules are `guardrails`, the rest `ast-grep`), and `run_wiring.adapter`
(`shared` for `hook-postedit` and `hook-stop`, else `typescript`). The
`languages` columns stay `NULL` for v1 runs. A guardrails 0.3 refuses a v2
database, so upgrade every writer and reader of one database together.

"Wired but overridden" is `wiring = 'partial' AND overrides > 0`:

```sh
sqlite3 ~/.local/state/agentvibes/guardrails.sqlite \
  "SELECT key, overrides, overrides_without_reason FROM projects_latest WHERE wiring = 'partial' AND overrides > 0"
```

## Rules and fixtures

- `rules/` — the canon. Stable ids, each message is a mini-manual (why + fix).
  Suppress a genuine false positive with
  `// ast-grep-ignore: <rule-id> -- <why>` on the line above.
- `rules/__fixtures__/` — bad/good fixture pairs; `pnpm test:rules` asserts
  exact hit counts in both directions (a rule that fails to load fails the
  test — silence is not a pass).
- `structure/` — marker rules for what ast-grep can find but not count. The CLI
  turns `component-decl` into `react-multi-component` /
  `react-component-too-long` / `react-component-needs-folder` findings, and
  `mobx-model-decl` (+ its tsx twin) into `mobx-model-too-large`: a class that
  calls `make(Auto)Observable` with more than 250 lines or more than 12 getters.
  More than 25 files with a `component-decl` directly in one folder become
  `component-dir-fanout`, reported once on the first of them. These two are always
  warnings: they never fail `verify` or `verify-diff`, and `[severity]` cannot
  raise them. `component-dir-fanout` has no suppression comment, because it is
  about a folder and not a line, and a run over single files does not report it.
- `candidates/` — triaged in wave 2. Three source-app R-rules were promoted into
  `rules/`; the eight that remain are repo-local by decision, with the reason
  for each recorded in `candidates/README.md`. Still loaded nowhere.

### Scopes — the repo states a fact, the canon says which rules stand down

Some rules cannot be scoped by a glob inside the rule file, because the layout
they need to know about is the repo's, not the canon's. Those facts go in
`.agentvibes/project.toml` under `[verify]`:

```toml
[verify]
screens    = "^src/screens/"   # these paths ARE screens
kit_source = "^src/"           # this tree IS @agentvibes/kit
```

Each key states a fact about the repo — not a suppression. Which rules stop
applying is the canon's business, declared in the rule itself:

```yaml
metadata:
  appliesTo: not-screens      # direct-store-import
  appliesTo: not-kit-source   # no-local-kit-clone, + its tsx twin
```

`screens` exists because a screen owns its page store and must import the class
`direct-store-import` bans in a component; `kit_source` because
`no-local-kit-clone` is error-tier and fires on the six canonical declarations
inside `@agentvibes/kit` itself — the definitions it tells everyone else to
import.

Absent key = absent behaviour: a repo that says nothing is scanned exactly as it
was. A pattern that is not a valid regular expression exits 2 with the reason
rather than being dropped — a scope the gate cannot honour must fail loudly. The
scope registry is closed (`SCOPES` in `src/screenScope.ts`); a free-form
per-rule path map in user config would be the growing allowlist this refuses.
`pnpm test:screens` asserts both directions of each scope AND that every
registered scope has at least one rule carrying its marker — a scope nothing
declares filters nothing while looking like it works.

`exclude = "<regex>"` is the vendored-tree carve-out, tested against the
repo-relative path: a verbatim copy of another package is not this repo's
code. Its findings (every rule, every language) and its inline suppressions
are left out of `verify`, `verify-diff`, `snapshot`, the hooks and the
[override inventory](#overrides); the Rust side is under
[Rust](#rust) ("Vendored crates").

Per-repo severity RAISE: a repo that held a rule stricter than the canon keeps
its gate via `[severity]` in `.agentvibes/project.toml`
(`zod-optional-nullable = "error"`) — applied through ast-grep's native
`--error=<rule-id>` in verify, verify-diff and the post-edit hook, so no
same-id rule fork is ever needed. Raise-only: downgrades and unknown rule ids
are refused (exit 2); weakening has its own sanctioned homes (warn-tier biome
deviation, `[verify] exclude` for vendored trees, justified per-line
`ast-grep-ignore`).

## Rule twins — one rule, two ids

ast-grep's `typescript` and `tsx` languages are **disjoint, not nested**: a rule
declared `language: typescript` reads `.ts` and never `.tsx`, and vice versa.
There is no way to say "both" — `language: [typescript, tsx]` fails to parse,
`languageGlobs` reassigns `.ts` to the tsx language and blinds every remaining
`typescript` rule (measured corpus-wide: 5 rules dark, 6,094 findings lost
against 334 gained), and two files sharing an id are refused outright.

So a rule that must run on both is **two files with two ids**: `catch-empty.yml`
and `catch-empty-tsx.yml`. The trailing `-tsx` is what you suppress with in a
`.tsx` file, and the finding prints the id, so copying from the output is always
right. A handful of pairs are spelled the other way round — the tsx arm came
first and the `.ts` half is the `-ts` suffix (`demo-mode-by-default` +
`demo-mode-by-default-ts`). Both spellings are one family.

The two arms are one rule wearing two ids, so their `severity`, `files`,
`ignores`, `utils` and `rule` blocks must stay byte-identical; only `id`,
`language` and the message differ (the twin names its own suppression id).

**This is enforced, not documented-and-hoped:** `pnpm test:twins`
(`src/twinCoverageTest.ts`, part of `pnpm check`) fails when a rule family has
only one arm and no entry in its `EXCEPTIONS` table, and when two arms that do
exist have drifted apart. Each exception says *why* — either the missing arm is
impossible (the rule matches JSX nodes, or its `files:` globs name only one
extension) or it is a real gap, and then the entry carries the measurement and
the issue that owns it. The failure this prevents is specific and has happened:
a rule pointed at a language it cannot match reports zero, which is exactly what
a correct rule with nothing to find reports. `test:rules` catches that for every
rule it asserts; `test:twins` catches the arm that was never written.

## Repo-local extra rules

A rule that encodes ONE repo's convention does not belong in the canon — but it
should still run. `guardrails init` already writes the second `ruleDir`
commented out; uncomment it and drop the rule in:

```yaml
# sgconfig.yml
ruleDirs:
  - node_modules/@agentvibes/guardrails/rules
  - .ast-grep/rules          # repo-local extras
```

`guardrails verify` and `verify-diff` scan with **both** configs — the bundled
canon and, when the working directory has one, the repo's own `sgconfig.yml` —
and merge the findings, deduped by rule + file + line (the repo config almost
always lists the canon `ruleDir` too, so every canon finding otherwise arrives
twice). Two directions matter and both are pinned by `pnpm test:repo-rules`:

- Repo-local rules run under `verify`, gate on error tier, and print their own
  rule id, so a local rule suppresses under its own name. In 0.1.0 they did
  not run at all — `verify` read only the package's config, and the intranet and
  DataSpool each added a bare `ast-grep scan -c sgconfig.yml` as a second gate
  stage to work around it.
- A repo whose `sgconfig.yml` forgets the canon `ruleDir` does **not** lose the
  canon. The canon is always scanned; the repo's config is additive.

The repo's own `sgconfig.yml` runs in **every language**, not only in TypeScript
repositories. In a repository with no TypeScript (a Rust-only one, say) the canon
is not scanned — it is a set of TypeScript rules — but the repo's own rules are:
a `language: rust` rule at `severity: error` gates `verify`, `verify-diff`,
`hook-stop` and `hook-postedit` on an edited `.rs` file, and a warning-severity
one reports without gating. Dedupe, `[verify] exclude`, scopes and the exit codes
are the same as for TypeScript. In the run record the findings of those rules are
counted under `rust` together with clippy's; in a mixed repository they stay
under `typescript`, as before. `pnpm test:repo-rules-any-language` pins this on a
real Cargo crate. Before this change such a repository exited 0 on code its own
error-severity rules flagged, while `guardrails doctor` listed the rules as if
they ran.

A repo `sgconfig.yml` that ast-grep cannot load (unreadable `ruleDir`, unparsable
YAML) exits 2 with ast-grep's own reason. It never reads as "no findings" — a
rule set that failed to load reports exactly what a rule set with nothing to find
reports, and that silence is the failure this package exists to remove.
`guardrails doctor` lists the `ruleDirs` the repo config declares, so a repo that
believes it has local rules can see whether the config actually names them.

Keep local ids distinct from canon ids — ast-grep refuses to load two rules with
the same id, and a repo-local override of a canon rule is a silent fork rather
than a fix. If a local rule turns out to be generally useful, promote it here
with fixtures instead of copying it into a second repo.

## Tasks

Point `package.json` scripts at `guardrails` instead of wiring slow JS tools by
hand: `"build": "guardrails build"`, `"lint": "guardrails lint"`,
`"typecheck": "guardrails typecheck"`, `"test": "guardrails test"`,
`"format": "guardrails format"`. Each verb detects the fastest applicable
native/Rust/Go tool in the repo, passes extra arguments after `--` (or after
`<file>` for `guardrails run`), records its duration under `task:<verb>` when
`GUARDRAILS_RECORD` is on, and fails loudly (exit 2) with the install hint and
config key if the active binary is missing.

| verb | default detection order | alternatives |
|---|---|---|
| `build` | `next build --turbopack`, `vite build`, `tsdown` (when `exports`/`main` present), `cargo build` (Rust) | `[build] command` / `[tasks.build]` |
| `lint` | `biome check .` + `guardrails verify-diff` + `guardrails doctor` | `oxlint` (when `.oxlintrc.json` without `biome.json`, or configured) |
| `typecheck` | `tsc --noEmit` (`typescript >= 7`, plain or through the split; recommended: `typescript ^7.1.2`), `tsgo --noEmit` (`@typescript/native-preview`), `tsc --noEmit` (`typescript < 7`, prints upgrade warning), `cargo check` (Rust) | `tsc`, `tsgo`, `cargo` |
| `test` | `vitest run`, `bun test`, `node --test`, `cargo nextest run` then `cargo test --doc` (nextest skips doctests) / `cargo test` (Rust) | `vitest`, `bun`, `node`, `cargo-nextest`, `cargo-test` |
| `format` | `biome format --write .` | `dprint` (`dprint fmt`) |
| `run` | `node` (native type stripping on `>= 22.18` / `>= 23.6`), else `bun` | `node`, `bun` |

Run `guardrails providers [--json]` to inspect every verb, which provider is
active, and why. Override any verb in `.agentvibes/project.toml`:

```toml
# .agentvibes/project.toml
[tasks.lint]
provider = "oxlint"

[tasks.build]
command = "pnpm --filter web build"

# `[build] command` is also accepted and always wins over detection:
[build]
command = "tsc -p tsconfig.build.json"
```

## TypeScript 7.1

Use plain `typescript: ^7.1.2`. TypeScript 7.1 has no classic JS API, so a repo
with a tool that needs it keeps the split
(`typescript: npm:@typescript/typescript6@^6.0.2` plus
`@typescript/native: npm:typescript@^7.0.2`). `typecheck` accepts both.
`doctor` notes the split and what has to be true before it can go:

| tool | lowest version that works on 7.1 |
|---|---|
| `tsdown` | 0.23.2 |
| `next` | 16.3.0 |
| `expo` | 56 |
| `dependency-cruiser` | 18.8.0 |
| `typescript-eslint`, `openapi-typescript` | none yet |

Your own code that imports `typescript` needs the split too.

`doctor` also reports an **error** (exit 1) when `typescript` resolves to 7 or
later next to `dependency-cruiser` below 18.8.0: that check exits 0 without
checking anything. `[toolchain]` settings do not silence it.

## Toolchain speed

`guardrails doctor` (and `doctor --json`) scans every tracked `package.json`
(root and workspaces, skipping `node_modules`) and `.github/workflows/*.yml|yaml`
`run:` lines for slowdowns and for the wrong package manager:

1. **Task script bypasses:** a `build`, `lint`, `typecheck`, `test`, or
   `format` script in `package.json` that does not call `guardrails <verb>`.
   A `lint` script that already does what `guardrails lint` does, running
   Biome's checks, `guardrails verify-diff` and `guardrails doctor` (one
   level into the scripts and files it calls), is not a bypass.
2. **Slow JS tools** defined in `configs/toolchain.json`:

| tool / package | replacement |
|---|---|
| `eslint`, `@typescript-eslint/*` | `oxlint` or `biome` |
| `prettier` | `biome` |
| `typescript` (`< 7`, without `@typescript/native-preview` or the split) | `typescript ^7.1.2` |
| `webpack` | `rspack` or `rolldown` |
| `@babel/core`, `babel-loader`, `babel-jest` | `swc` or `oxc` |
| `terser` | `oxc` or `swc` |
| `ts-node` | `guardrails run` |
| `jest` | `vitest` |

3. **Package manager:** every repository uses pnpm, at least the major version in
   `packageManager.minMajor` of `configs/toolchain.json` (12).

| `tool` | what is found |
|---|---|
| `npm` | a tracked `package-lock.json`; `packageManager: "npm@…"`; a script or a workflow `run:` line that calls `npm install`, `ci`, `run`, `test`, `exec` or a similar command |
| `yarn` | a tracked `yarn.lock`; `packageManager: "yarn@…"`; a script or a `run:` line that calls `yarn` |
| `pnpm` | `packageManager` or a mise file (`mise.toml`, `.mise.toml`, `.tool-versions` and mise's other config paths) pins a lower major |

   Not found on purpose: `npm publish`, `npm view` and other registry commands,
   `npm install -g`, `npx`, a pin of `latest`, and a repository that pins no
   version at all. A pnpm version written elsewhere (a workflow input, a
   Dockerfile) is not read.

Configure `[toolchain]` in `.agentvibes/project.toml`:

```toml
[toolchain]
severity = "warning"   # "warning" (default) | "error" | "off"

[[toolchain.allow]]
tool = "webpack"
reason = "custom loader plugin not yet migrated to rspack"

[[toolchain.allow]]
tool = "npm"           # only npm: an old pnpm needs its own entry, tool = "pnpm"
reason = "the hosting service installs with npm"
```

- With `severity = "warning"` (default), `doctor`'s exit code is unchanged and
  `wiring` becomes `partial` while findings remain.
- With `severity = "error"`, `doctor` exits 1 and names every finding.
- A `[[toolchain.allow]]` entry with an empty or placeholder (`<...>`) reason
  counts as an override without a reason and does not suppress the finding.

## Development

`pnpm check` = build (tsc) + biome + fixture harness + twin coverage +
gate-can-go-red test + metrics/init/severity/screens/hooks/iterate/leaks.
CI runs exactly that, blocking.

### Releasing

1. Merge the version bump in `package.json` and its `CHANGELOG.md` entry.
2. Tag that commit `vX.Y.Z` and push the tag. The `publish` workflow runs
   `pnpm check` and publishes the version to npm.
3. When the run is green and the version is on npm, move `v0` to the same
   commit, so that repositories using `guardrails-gate.yml@v0` get the gate of
   this release:

   ```sh
   git fetch origin "+refs/tags/v0:refs/tags/v0"
   git push "--force-with-lease=refs/tags/v0:$(git rev-parse v0)" \
     origin "vX.Y.Z^{commit}:refs/tags/v0"
   ```

   A breaking change to the gate's inputs does not go to `v0`: it needs a new
   major tag.
