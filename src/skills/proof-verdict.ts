/**
 * Verdict computation — pure functions, no I/O.
 *
 * Unit of evidence is the TASK. Each task contributes one paired difference
 * (with-skill pass fraction − baseline pass fraction); the 95% confidence
 * interval is a paired t-interval guarded by an exact two-sided sign-flip
 * randomization test.
 */

import type {
  ProofArmResult,
  ProofChecker,
  ProofConfidence,
  ProofDeltas,
  ProofTaskResult,
  ProofVerdict,
} from "./proof-types.js";

export const MIN_TASKS_FOR_VERDICT = 6;
export const MIN_SAMPLES_FOR_VERDICT = 2;
export const ALPHA = 0.05;
export const EFFECTIVE_DELTA = 0.15;
export const HARMFUL_DELTA = -0.1;
export const MAX_INFRA_ERROR_RATE = 0.5;

export function runCheckers(output: string, checkers: ProofChecker[]): boolean {
  if (checkers.length === 0) return false;
  return checkers.every((c) => {
    const haystack = c.caseInsensitive === false ? output : output.toLowerCase();
    const needle = c.caseInsensitive === false ? c.value : c.value.toLowerCase();
    switch (c.type) {
      case "contains":
        return haystack.includes(needle);
      case "not_contains":
        return !haystack.includes(needle);
      case "regex":
        try {
          return new RegExp(c.value, c.caseInsensitive === false ? "" : "i").test(output);
        } catch {
          return false;
        }
    }
  });
}

export function taskPassRate(result: ProofTaskResult): number {
  return result.passRate ?? (result.passed ? 1 : 0);
}

export function taskSamples(result: ProofTaskResult): number {
  return result.samples ?? 1;
}

export function taskErrorRate(result: ProofTaskResult): number {
  if (!result.error) return 0;
  const samples = taskSamples(result);
  return Math.min((result.errorSamples ?? samples) / samples, 1);
}

export function isUnscored(result: ProofTaskResult): boolean {
  return result.unscored ?? taskErrorRate(result) >= 1;
}

export function aggregateSamples(samples: ProofTaskResult[]): ProofTaskResult {
  if (samples.length === 0) {
    throw new Error("aggregateSamples requires at least one sample");
  }
  const errored = samples.filter((s) => s.error);
  const scored = samples.filter((s) => !s.error);
  const passes = scored.filter((s) => s.passed).length;
  const passRate = scored.length > 0 ? passes / scored.length : 0;
  const firstError = errored[0]?.error;
  const firstRunInfo = samples.find((x) => x.runInfo)?.runInfo;
  return {
    taskId: samples[0]!.taskId,
    passed: scored.length > 0 && passRate >= 0.5,
    passRate,
    samples: samples.length,
    scoredSamples: scored.length,
    ...(scored.length === 0 ? { unscored: true } : {}),
    outputPreview: scored[0]?.outputPreview ?? samples[0]!.outputPreview,
    ...(scored.some((x) => x.skillActivated !== undefined)
      ? { activationRate: scored.filter((x) => x.skillActivated).length / scored.length }
      : {}),
    ...(firstRunInfo ? { runInfo: firstRunInfo } : {}),
    durationMs: samples.reduce((sum, s) => sum + s.durationMs, 0),
    costUsd: samples.reduce((sum, s) => sum + s.costUsd, 0),
    ...(firstError
      ? {
          error:
            samples.length === 1
              ? firstError
              : `${errored.length}/${samples.length} samples errored: ${firstError}`,
          errorSamples: errored.length,
        }
      : {}),
  };
}

export function summarizeArm(
  arm: ProofArmResult["arm"],
  results: ProofTaskResult[],
): ProofArmResult {
  const scored = results.filter((r) => !isUnscored(r));
  const passCount = +scored.reduce((sum, r) => sum + taskPassRate(r), 0).toFixed(4);
  const withActivation = scored.filter((r) => r.activationRate !== undefined);
  return {
    arm,
    results,
    passCount,
    passRate: scored.length > 0 ? +(passCount / scored.length).toFixed(4) : 0,
    activationRate:
      withActivation.length > 0
        ? +(
            withActivation.reduce((sum, r) => sum + (r.activationRate ?? 0), 0) /
            withActivation.length
          ).toFixed(4)
        : null,
    totalDurationMs: results.reduce((s, r) => s + r.durationMs, 0),
    totalCostUsd: results.reduce((s, r) => s + r.costUsd, 0),
  };
}

export interface PairedDifferences {
  diffs: number[];
  taskIds: string[];
  unscoredTaskIds: string[];
}

export function pairedDifferences(
  baseline: ProofArmResult,
  withSkill: ProofArmResult,
): PairedDifferences {
  const base = new Map(baseline.results.map((r) => [r.taskId, r]));
  const withMap = new Map(withSkill.results.map((r) => [r.taskId, r]));
  const ids = [...new Set([...base.keys(), ...withMap.keys()])];
  const out: PairedDifferences = { diffs: [], taskIds: [], unscoredTaskIds: [] };
  for (const id of ids) {
    const b = base.get(id);
    const w = withMap.get(id);
    if (!b || !w || isUnscored(b) || isUnscored(w)) {
      out.unscoredTaskIds.push(id);
      continue;
    }
    out.diffs.push(taskPassRate(w) - taskPassRate(b));
    out.taskIds.push(id);
  }
  return out;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function computeDeltas(
  baseline: ProofArmResult,
  withSkill: ProofArmResult,
): ProofDeltas {
  const { diffs } = pairedDifferences(baseline, withSkill);
  const passRate = diffs.length > 0 ? mean(diffs) : withSkill.passRate - baseline.passRate;
  return {
    passRate: +passRate.toFixed(4),
    costRatio:
      baseline.totalCostUsd > 0
        ? +((withSkill.totalCostUsd - baseline.totalCostUsd) / baseline.totalCostUsd).toFixed(4)
        : 0,
    durationMs: withSkill.totalDurationMs - baseline.totalDurationMs,
  };
}

const T_975 = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
  2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086,
  2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];

export function tCritical975(df: number): number {
  if (df < 1) return Infinity;
  return df <= T_975.length ? T_975[df - 1]! : 1.96;
}

export function signFlipPValue(diffs: number[]): number | null {
  const n = diffs.length;
  if (n === 0) return null;
  const observed = Math.abs(diffs.reduce((a, b) => a + b, 0));
  if (observed === 0) return 1;
  if (n > 20) {
    const sd = Math.sqrt(diffs.reduce((a, d) => a + d * d, 0));
    if (sd === 0) return 1;
    const z = observed / sd;
    return Math.min(1, 2 * (1 - normalCdf(z)));
  }
  const eps = 1e-9;
  let extreme = 0;
  const total = 1 << n;
  for (let mask = 0; mask < total; mask++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += mask & (1 << i) ? -diffs[i]! : diffs[i]!;
    if (Math.abs(sum) >= observed - eps) extreme++;
  }
  return extreme / total;
}

function normalCdf(z: number): number {
  const t = 1 / (1 + (0.3275911 * Math.abs(z)) / Math.SQRT2);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t) *
      Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

export function computeConfidence(
  baseline: ProofArmResult,
  withSkill: ProofArmResult,
  samples: number,
): ProofConfidence {
  const varied = (r: ProofTaskResult) => {
    const rate = taskPassRate(r);
    return (r.scoredSamples ?? taskSamples(r)) > 1 && rate > 0 && rate < 1;
  };
  const flakyTaskIds = [...new Set(withSkill.results.filter(varied).map((r) => r.taskId))];
  const flakyBaselineTaskIds = [...new Set(baseline.results.filter(varied).map((r) => r.taskId))];

  const erroredShare = (arm: ProofArmResult) => {
    const total = arm.results.reduce((n, r) => n + taskSamples(r), 0);
    const errored = arm.results.reduce((n, r) => n + taskErrorRate(r) * taskSamples(r), 0);
    return total > 0 ? +(errored / total).toFixed(4) : 0;
  };

  const { diffs, unscoredTaskIds } = pairedDifferences(baseline, withSkill);
  const n = diffs.length;
  const base: ProofConfidence = {
    samples,
    deltaStdError: null,
    marginOfError: null,
    method: "paired-t",
    ciLow: null,
    ciHigh: null,
    pSignFlip: signFlipPValue(diffs),
    scoredTasks: n,
    unscoredTaskIds,
    infraErrorRate: { baseline: erroredShare(baseline), withSkill: erroredShare(withSkill) },
    flakyTaskIds,
    flakyBaselineTaskIds,
  };
  if (samples < MIN_SAMPLES_FOR_VERDICT || n < 2) return base;

  const m = mean(diffs);
  const variance = diffs.reduce((a, d) => a + (d - m) ** 2, 0) / (n - 1);
  const deltaStdError = +Math.sqrt(variance / n).toFixed(4);
  const marginOfError = +(tCritical975(n - 1) * deltaStdError).toFixed(4);
  return {
    ...base,
    deltaStdError,
    marginOfError,
    ciLow: +(m - marginOfError).toFixed(4),
    ciHigh: +(m + marginOfError).toFixed(4),
  };
}

export function computeVerdict(
  _taskCount: number,
  baseline: ProofArmResult,
  withSkill: ProofArmResult,
  confidence?: ProofConfidence,
): ProofVerdict {
  const c = confidence ?? computeConfidence(baseline, withSkill, 1);
  if (c.samples < MIN_SAMPLES_FOR_VERDICT) return "inconclusive";
  if ((c.scoredTasks ?? 0) < MIN_TASKS_FOR_VERDICT) return "inconclusive";
  const errors = c.infraErrorRate;
  if (errors && (errors.baseline > MAX_INFRA_ERROR_RATE || errors.withSkill > MAX_INFRA_ERROR_RATE)) {
    return "inconclusive";
  }
  if (c.ciLow == null || c.ciHigh == null) return "inconclusive";

  const delta = (c.ciLow + c.ciHigh) / 2;
  const significant = (c.pSignFlip ?? 1) < ALPHA;
  if (delta >= EFFECTIVE_DELTA && c.ciLow > 0 && significant) return "effective";
  if (delta <= HARMFUL_DELTA && c.ciHigh < 0 && significant) return "harmful";
  if (c.ciLow > HARMFUL_DELTA && c.ciHigh < EFFECTIVE_DELTA) return "no_gain";
  return "inconclusive";
}
