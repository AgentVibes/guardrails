import { scan } from "./astGrep.js";
import { fixturesDir, rulesConfig } from "./packagePaths.js";

// Fixture harness for the bundled ast-grep rules — port of defensive-errors
// test-rules.sh. The iron rule from ast-grep's own maintainers: never trust an
// unexecuted rule. A rule that silently failed to load, or whose `files:` glob
// excluded the fixture, produces exactly the same output as a rule that
// correctly found nothing — so "no unexpected matches" is not a passing test.
//
// Hence every asserted rule runs in BOTH directions, and the positive
// assertion is an exact count that hard-fails at zero. Scanning goes through
// sgconfig.yml rather than per-rule invocation, so a passing run also proves
// each rule is WIRED — a rule `ruleDirs` never picked up reports zero and
// fails its positive assertion.

interface Expectation {
  rule: string;
  badSuffix: string;
  hits: number;
  goodSuffix: string;
}

const EXPECTATIONS: Expectation[] = [
  {
    rule: "missing-observer",
    badSuffix: "missing-observer/bad.tsx",
    hits: 9,
    goodSuffix: "missing-observer/good.tsx",
  },
  {
    rule: "inline-map-row",
    badSuffix: "inline-map-row/bad.tsx",
    hits: 6,
    goodSuffix: "inline-map-row/good.tsx",
  },
  {
    rule: "direct-store-import",
    badSuffix: "direct-store-import/bad.tsx",
    hits: 6,
    goodSuffix: "direct-store-import/good.tsx",
  },
  {
    rule: "view-imports-store",
    badSuffix: "view-imports-store/bad.view.tsx",
    hits: 5,
    goodSuffix: "view-imports-store/good.view.tsx",
  },
  {
    rule: "ui-imports-app-store",
    badSuffix: "ui-imports-app-store/src/ui/bad.tsx",
    hits: 5,
    goodSuffix: "ui-imports-app-store/src/ui/good.tsx",
  },
  {
    rule: "ui-imports-app-store-ts",
    badSuffix: "ui-imports-app-store/src/ui/bad.ts",
    hits: 5,
    goodSuffix: "ui-imports-app-store/src/ui/good.ts",
  },
  // wave 1: store rules. `typescript` and `tsx` are disjoint languages in
  // ast-grep, so each twin is its own rule id and needs its own executed
  // assertion — an unasserted twin is exactly the unexecuted rule the iron
  // rule forbids.
  {
    rule: "store-no-runinaction",
    badSuffix: "store-no-runinaction/bad.ts",
    hits: 5,
    goodSuffix: "store-no-runinaction/good.ts",
  },
  {
    rule: "store-async-method",
    badSuffix: "store-async-method/bad.ts",
    hits: 4,
    goodSuffix: "store-async-method/good.ts",
  },
  {
    rule: "store-new-map",
    badSuffix: "store-new-map/bad.ts",
    hits: 4,
    goodSuffix: "store-new-map/good.ts",
  },
  {
    rule: "state-loading-boolean-shape",
    badSuffix: "state-loading-boolean-shape/bad.ts",
    hits: 5,
    goodSuffix: "state-loading-boolean-shape/good.ts",
  },
  {
    rule: "store-delegation-getter",
    badSuffix: "store-delegation-getter/bad.ts",
    hits: 4,
    goodSuffix: "store-delegation-getter/good.ts",
  },
  {
    rule: "no-local-kit-clone",
    badSuffix: "no-local-kit-clone/bad.ts",
    hits: 6,
    goodSuffix: "no-local-kit-clone/good.ts",
  },
  {
    rule: "store-no-setinterval-poll",
    badSuffix: "store-no-setinterval-poll/bad.ts",
    hits: 2,
    goodSuffix: "store-no-setinterval-poll/good.ts",
  },
  {
    rule: "store-no-runinaction-tsx",
    badSuffix: "store-no-runinaction/bad.tsx",
    hits: 5,
    goodSuffix: "store-no-runinaction/good.tsx",
  },
  {
    rule: "store-async-method-tsx",
    badSuffix: "store-async-method/bad.tsx",
    hits: 4,
    goodSuffix: "store-async-method/good.tsx",
  },
  {
    rule: "store-new-map-tsx",
    badSuffix: "store-new-map/bad.tsx",
    hits: 4,
    goodSuffix: "store-new-map/good.tsx",
  },
  {
    rule: "state-loading-boolean-shape-tsx",
    badSuffix: "state-loading-boolean-shape/bad.tsx",
    hits: 5,
    goodSuffix: "state-loading-boolean-shape/good.tsx",
  },
  {
    rule: "store-delegation-getter-tsx",
    badSuffix: "store-delegation-getter/bad.tsx",
    hits: 4,
    goodSuffix: "store-delegation-getter/good.tsx",
  },
  {
    rule: "no-local-kit-clone-tsx",
    badSuffix: "no-local-kit-clone/bad.tsx",
    hits: 6,
    goodSuffix: "no-local-kit-clone/good.tsx",
  },
  {
    rule: "store-no-setinterval-poll-tsx",
    badSuffix: "store-no-setinterval-poll/bad.tsx",
    hits: 2,
    goodSuffix: "store-no-setinterval-poll/good.tsx",
  },
  // ── wave 2: rule-triage ───────────────────────────────────────────────
  // Promoted from the two local collections.
  {
    rule: "ts-pattern-dangling-match",
    badSuffix: "ts-pattern-dangling-match/bad.ts",
    hits: 2,
    goodSuffix: "ts-pattern-dangling-match/good.ts",
  },
  {
    rule: "discriminator-ternary",
    badSuffix: "discriminator-ternary/bad.tsx",
    hits: 6,
    goodSuffix: "discriminator-ternary/good.tsx",
  },
  {
    rule: "discriminator-ternary-ts",
    badSuffix: "discriminator-ternary/bad.ts",
    hits: 6,
    goodSuffix: "discriminator-ternary/good.ts",
  },
  {
    rule: "match-bool-to-null",
    badSuffix: "match-bool-to-null/bad.tsx",
    hits: 1,
    goodSuffix: "match-bool-to-null/good.tsx",
  },
  {
    rule: "match-bool-to-null-ts",
    badSuffix: "match-bool-to-null/bad.ts",
    hits: 2,
    goodSuffix: "match-bool-to-null/good.ts",
  },
  {
    rule: "literal-union-in-component",
    badSuffix: "literal-union-in-component/components/bad.ts",
    hits: 4,
    goodSuffix: "literal-union-in-component/components/good.ts",
  },
  {
    rule: "hardcoded-url-in-component",
    badSuffix: "hardcoded-url-in-component/components/bad.tsx",
    hits: 4,
    goodSuffix: "hardcoded-url-in-component/components/good.tsx",
  },
  {
    rule: "hardcoded-url-in-component-ts",
    badSuffix: "hardcoded-url-in-component/components/bad.ts",
    hits: 4,
    goodSuffix: "hardcoded-url-in-component/components/good.ts",
  },
  // Five canon rules whose bodies were replaced by the (strictly better)
  // consumer implementations. These fixtures exist to pin the coverage the
  // upgrade ADDED — every bad.ts here carries the edge cases the old body
  // missed, so a revert cannot pass silently.
  {
    rule: "as-any-escape",
    badSuffix: "as-any-escape/bad.ts",
    hits: 4,
    goodSuffix: "as-any-escape/good.ts",
  },
  {
    rule: "catch-empty",
    badSuffix: "catch-empty/bad.ts",
    hits: 4,
    goodSuffix: "catch-empty/good.ts",
  },
  {
    rule: "instanceof-map-set",
    badSuffix: "instanceof-map-set/bad.ts",
    hits: 4,
    goodSuffix: "instanceof-map-set/good.ts",
  },
  {
    rule: "zod-optional-nullable",
    badSuffix: "zod-optional-nullable/bad.ts",
    hits: 6,
    goodSuffix: "zod-optional-nullable/good.ts",
  },
  {
    rule: "zod-optional-nullable-tsx",
    badSuffix: "zod-optional-nullable/bad.tsx",
    hits: 6,
    goodSuffix: "zod-optional-nullable/good.tsx",
  },
  {
    rule: "non-exhaustive-match",
    badSuffix: "non-exhaustive-match/bad.ts",
    hits: 2,
    goodSuffix: "non-exhaustive-match/good.ts",
  },
  {
    rule: "store-context-provider",
    badSuffix: "store-context-provider/bad.ts",
    hits: 4,
    goodSuffix: "store-context-provider/good.ts",
  },
  {
    rule: "store-context-provider-tsx",
    badSuffix: "store-context-provider/bad.tsx",
    hits: 5,
    goodSuffix: "store-context-provider/good.tsx",
  },
  {
    rule: "page-store-bare-usememo",
    badSuffix: "page-store-bare-usememo/bad.ts",
    hits: 2,
    goodSuffix: "page-store-bare-usememo/good.ts",
  },
  {
    rule: "page-store-bare-usememo-tsx",
    badSuffix: "page-store-bare-usememo/bad.tsx",
    hits: 2,
    goodSuffix: "page-store-bare-usememo/good.tsx",
  },
  {
    rule: "view-file-logic",
    badSuffix: "view-file-logic/bad.view.tsx",
    hits: 3,
    goodSuffix: "view-file-logic/good.view.tsx",
  },
  {
    rule: "screen-file-styling",
    badSuffix: "screen-file-styling/bad.screen.tsx",
    hits: 3,
    goodSuffix: "screen-file-styling/good.screen.tsx",
  },
  // ── wave 3: closing the .tsx language gap ───────────────
  // Five rules were `language: typescript` with no `-tsx` twin, so every
  // React component file was invisible to them. Each now has both arms, and
  // both arms are asserted here — an unexecuted twin is the unexecuted rule
  // the iron rule at the top of this file forbids. `src/twinCoverageTest.ts`
  // is what stops the sixth such rule from being written without a twin.
  //
  // Three of these five (`json-roundtrip`, `kind-if-without-match`,
  // `silent-default-return`) had no fixture at all before this wave — they
  // were canon rules nothing executed. Their .ts arms are asserted here for
  // the first time.
  {
    rule: "non-exhaustive-match-tsx",
    badSuffix: "non-exhaustive-match/bad.tsx",
    hits: 2,
    goodSuffix: "non-exhaustive-match/good.tsx",
  },
  {
    rule: "json-roundtrip",
    badSuffix: "json-roundtrip/bad.ts",
    hits: 2,
    goodSuffix: "json-roundtrip/good.ts",
  },
  {
    rule: "json-roundtrip-tsx",
    badSuffix: "json-roundtrip/bad.tsx",
    hits: 2,
    goodSuffix: "json-roundtrip/good.tsx",
  },
  {
    rule: "kind-if-without-match",
    badSuffix: "kind-if-without-match/bad.ts",
    hits: 4,
    goodSuffix: "kind-if-without-match/good.ts",
  },
  {
    rule: "kind-if-without-match-tsx",
    badSuffix: "kind-if-without-match/bad.tsx",
    hits: 4,
    goodSuffix: "kind-if-without-match/good.tsx",
  },
  {
    rule: "literal-union-in-component-tsx",
    badSuffix: "literal-union-in-component/components/bad.tsx",
    hits: 4,
    goodSuffix: "literal-union-in-component/components/good.tsx",
  },
  {
    rule: "silent-default-return",
    badSuffix: "silent-default-return/bad.ts",
    hits: 8,
    goodSuffix: "silent-default-return/good.ts",
  },
  {
    rule: "silent-default-return-tsx",
    badSuffix: "silent-default-return/bad.tsx",
    hits: 8,
    goodSuffix: "silent-default-return/good.tsx",
  },
  // ── the `as const` widening ─────────────────────────────
  // `demo-mode-by-default` guards the rule in fake-data.md and had no fixture
  // at all — nothing executed it. Both arms are asserted now, and the bad
  // fixture carries the four forms: the annotated one the rule always caught,
  // plus `as const`, `as <Type>` and `satisfies <Type>`, which it did not.
  // 4 of the 5 hits per file are the wrapped forms.
  {
    rule: "demo-mode-by-default-ts",
    badSuffix: "demo-mode-by-default/bad.ts",
    hits: 5,
    goodSuffix: "demo-mode-by-default/good.ts",
  },
  {
    rule: "demo-mode-by-default",
    badSuffix: "demo-mode-by-default/bad.tsx",
    hits: 5,
    goodSuffix: "demo-mode-by-default/good.tsx",
  },
  {
    rule: "retired-ui-scope",
    badSuffix: "retired-ui-scope/bad.ts",
    hits: 14,
    goodSuffix: "retired-ui-scope/good.ts",
  },
  {
    rule: "retired-ui-scope-tsx",
    badSuffix: "retired-ui-scope/bad.tsx",
    hits: 14,
    goodSuffix: "retired-ui-scope/good.tsx",
  },
  // ── React re-renders driven by hand instead of by an observable ──────────
  {
    rule: "view-timer-sets-state-ts",
    badSuffix: "view-timer-sets-state/bad.ts",
    hits: 9,
    goodSuffix: "view-timer-sets-state/good.ts",
  },
  {
    rule: "view-timer-sets-state",
    badSuffix: "view-timer-sets-state/bad.tsx",
    hits: 10,
    goodSuffix: "view-timer-sets-state/good.tsx",
  },
  {
    rule: "force-render-state-ts",
    badSuffix: "force-render-state/bad.ts",
    hits: 5,
    goodSuffix: "force-render-state/good.ts",
  },
  {
    rule: "force-render-state",
    badSuffix: "force-render-state/bad.tsx",
    hits: 6,
    goodSuffix: "force-render-state/good.tsx",
  },
  {
    rule: "observer-plain-props",
    badSuffix: "observer-plain-props/bad.tsx",
    hits: 6,
    goodSuffix: "observer-plain-props/good.tsx",
  },
  {
    rule: "observer-early-deref",
    badSuffix: "observer-early-deref/bad.tsx",
    hits: 7,
    goodSuffix: "observer-early-deref/good.tsx",
  },
];

// A file that is deliberately out of scope — same offending code as the bad
// fixture, sitting where an `ignores:` glob excludes it. Pins the glob: drop
// the ignore and this starts reporting.
const EXPECT_ZERO: { rule: string; suffix: string; why: string }[] = [
  {
    rule: "direct-store-import",
    suffix: "direct-store-import/showcase/ignored.tsx",
    why: "showcase/ is an ignores: glob",
  },
];

function main(): number {
  const rows = scan(rulesConfig, [fixturesDir]);
  const count = (rule: string, suffix: string): number =>
    rows.filter((r) => r.ruleId === rule && r.file.endsWith(suffix)).length;

  let fail = false;
  console.log("== ast-grep rule fixtures ==");

  for (const e of EXPECTATIONS) {
    const gotBad = count(e.rule, e.badSuffix);
    const gotGood = count(e.rule, e.goodSuffix);
    if (gotBad === 0) {
      // The failure this harness exists to make loud: silence is NOT a pass.
      console.log(
        `FAIL ${e.rule}: 0 hits on ${e.badSuffix} — rule did not load, its files: glob excluded the fixture, or it matches nothing`,
      );
      fail = true;
    } else if (gotBad !== e.hits) {
      console.log(`FAIL ${e.rule}: ${e.badSuffix} expected ${e.hits} hits, got ${gotBad}`);
      fail = true;
    } else {
      console.log(`  ok  ${e.rule}: ${e.badSuffix} → ${gotBad} hits (expected ${e.hits})`);
    }
    if (gotGood !== 0) {
      console.log(
        `FAIL ${e.rule}: ${e.goodSuffix} expected 0 hits, got ${gotGood} (false positives)`,
      );
      for (const r of rows.filter((x) => x.ruleId === e.rule && x.file.endsWith(e.goodSuffix))) {
        console.log(`        ${r.file}:${r.startLine}`);
      }
      fail = true;
    } else {
      console.log(`  ok  ${e.rule}: ${e.goodSuffix} → 0 hits`);
    }
  }

  for (const z of EXPECT_ZERO) {
    const got = count(z.rule, z.suffix);
    if (got !== 0) {
      console.log(`FAIL ${z.rule}: ${z.suffix} expected 0 hits (${z.why}), got ${got}`);
      fail = true;
    } else {
      console.log(`  ok  ${z.rule}: ${z.suffix} → 0 hits (${z.why})`);
    }
  }

  console.log("");
  if (fail) {
    console.error("fixture assertions FAILED");
    return 1;
  }
  console.log("all fixture assertions passed");
  return 0;
}

process.exit(main());
