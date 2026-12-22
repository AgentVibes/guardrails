import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MAX_COMPONENT_FILES } from "./componentDirFanout.js";
import type { Baseline, GatedMetrics, ObservedMetrics } from "./metricsTypes.js";

// Ratchet mechanics. Direction for every gated metric is LOWER = BETTER.
// `--check` always RECOMPUTES the facts and compares against the committed
// baseline file — it never believes the file's own numbers. Tightening happens
// only through `--update-baseline`, and only when a metric improved by more
// than the hysteresis (~2%), so a noise-level fluctuation cannot latch an
// accidental ceiling; `--force` overrides in both directions (loosening a
// baseline is a reviewed decision visible in the diff, not something the tool
// does on its own).

export const HYSTERESIS = 0.02;
const EPS = 1e-9;

export const GATED_KEYS: (keyof GatedMetrics)[] = [
  "p90ComponentLoc",
  "useStateDensity",
  "inlineMapRowCount",
  "p90ContextCost",
  "runInActionCount",
  "asyncInStore",
  "newMapInStore",
  "reactionsTotal",
  "loadingBooleanShapes",
  "observerPlainPropsCount",
  "reactMultiComponent",
  "reactComponentTooLong",
  "mobxModelTooLarge",
  "maxComponentsPerDir",
];

/**
 * Values up to these are never a regression, whatever the baseline says. A folder
 * may hold as many component files as `component-dir-fanout` allows: splitting a
 * component into files next to it is what the other rules ask for.
 */
const ALLOWED_UP_TO: Partial<Record<keyof GatedMetrics, number>> = {
  maxComponentsPerDir: MAX_COMPONENT_FILES,
};

const ceilingOf = (key: keyof GatedMetrics, baseline: number): number =>
  Math.max(baseline, ALLOWED_UP_TO[key] ?? baseline);

export interface Regression {
  metric: keyof GatedMetrics;
  baseline: number;
  current: number;
}

/**
 * A gated value in a baseline file must be a finite number. A key may be
 * absent (the file predates the metric), but a present key holding anything
 * else is a broken file, not a metric to skip.
 */
function gatedShapeOk(gated: unknown): gated is Partial<GatedMetrics> {
  if (typeof gated !== "object" || gated === null || Array.isArray(gated)) return false;
  const g = gated as Record<string, unknown>;
  return GATED_KEYS.every((k) => g[k] === undefined || Number.isFinite(g[k]));
}

export function readBaseline(path: string): Baseline | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; gated?: unknown };
  if (parsed.version !== 1 || !gatedShapeOk(parsed.gated)) {
    throw new Error(
      `baseline at ${path} has an unrecognised shape — regenerate with --update-baseline --force`,
    );
  }
  return parsed as Baseline;
}

export interface CheckResult {
  regressions: Regression[];
  /**
   * Gated metrics the baseline has no entry for: the file was written by a
   * release that did not gate them yet. They are reported, not failed.
   * Reading a missing entry as 0 would turn every such repo red the day it
   * upgrades. `--update-baseline` adopts their current value.
   */
  notYetGated: (keyof GatedMetrics)[];
}

export function checkAgainstBaseline(
  current: GatedMetrics,
  baseline: Partial<GatedMetrics>,
): CheckResult {
  const regressions: Regression[] = [];
  const notYetGated: (keyof GatedMetrics)[] = [];
  for (const key of GATED_KEYS) {
    const base = baseline[key];
    if (base === undefined) {
      notYetGated.push(key);
      continue;
    }
    const cur = current[key];
    const ceiling = ceilingOf(key, base);
    if (cur > ceiling + EPS + Math.abs(ceiling) * EPS) {
      regressions.push({ metric: key, baseline: base, current: cur });
    }
  }
  return { regressions, notYetGated };
}

export interface UpdateResult {
  next: GatedMetrics;
  tightened: (keyof GatedMetrics)[];
  /** improved, but by less than the hysteresis — kept the old ceiling */
  withinHysteresis: (keyof GatedMetrics)[];
  /** currently worse than baseline — kept the old ceiling (no silent loosening) */
  worse: (keyof GatedMetrics)[];
  /** absent from the old baseline (gated since a later release) — set to the current value */
  adopted: (keyof GatedMetrics)[];
}

export function updateGated(
  old: Partial<GatedMetrics> | undefined,
  current: GatedMetrics,
  force: boolean,
): UpdateResult {
  if (old === undefined || force) {
    return {
      next: { ...current },
      tightened: force ? [] : GATED_KEYS,
      withinHysteresis: [],
      worse: [],
      adopted: [],
    };
  }
  const next: GatedMetrics = { ...current, ...old };
  const tightened: (keyof GatedMetrics)[] = [];
  const withinHysteresis: (keyof GatedMetrics)[] = [];
  const worse: (keyof GatedMetrics)[] = [];
  const adopted: (keyof GatedMetrics)[] = [];
  for (const key of GATED_KEYS) {
    const base = old[key];
    const cur = current[key];
    if (base === undefined) {
      next[key] = cur;
      adopted.push(key);
      continue;
    }
    if (cur < base * (1 - HYSTERESIS) - EPS) {
      next[key] = cur;
      tightened.push(key);
    } else if (cur > ceilingOf(key, base) + EPS) {
      worse.push(key);
    } else if (cur < base - EPS) {
      withinHysteresis.push(key);
    }
  }
  return { next, tightened, withinHysteresis, worse, adopted };
}

export function writeBaseline(
  path: string,
  gated: GatedMetrics,
  observed: ObservedMetrics,
  commit: string | null,
): void {
  const baseline: Baseline = {
    version: 1,
    updatedAt: new Date().toISOString(),
    commit,
    gated,
    observed,
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(baseline, null, 2)}\n`);
}

export function appendSnapshot(
  path: string,
  gated: GatedMetrics,
  observed: ObservedMetrics,
  commit: string | null,
): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(
    path,
    `${JSON.stringify({ timestamp: new Date().toISOString(), commit, gated, observed })}\n`,
  );
}
