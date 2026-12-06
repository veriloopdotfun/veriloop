/**
 * Proof engine types — the paired marginal-utility primitive.
 *
 * A proof answers ONE question with data: does installing this skill
 * make the agent measurably better on these tasks? Same tasks, two
 * arms (with / without the skill), delta + verdict.
 */

export interface ProofChecker {
  type: "contains" | "not_contains" | "regex";
  /** The needle / pattern to test against the model output */
  value: string;
  /** Case-insensitive matching (default true) */
  caseInsensitive?: boolean;
}

export interface ProofTask {
  id: string;
  /** The prompt handed to the agent (both arms receive it verbatim) */
  prompt: string;
  /** All checkers must pass for the task to count as passed */
  checkers: ProofChecker[];
}

export type ProofArmName = "baseline" | "with_skill";

export interface ProofTaskResult {
  taskId: string;
  /** Majority outcome: passRate >= 0.5. Single-sample runs → the sample. */
  passed: boolean;
  /** Fraction of samples that passed, in [0,1]. */
  passRate?: number;
  /** How many times this task ran in this arm (absent → 1). */
  samples?: number;
  /** First 500 chars of the model output, for the report drill-in */
  outputPreview: string;
  /** Total across samples */
  durationMs: number;
  /** Total across samples */
  costUsd: number;
  /** Set when at least one sample errored; text of the first failure */
  error?: string;
  /** How many samples errored */
  errorSamples?: number;
  /** Samples that produced a gradable output (samples − errorSamples). */
  scoredSamples?: number;
  /** Every sample errored: left out of pass rates and paired comparison. */
  unscored?: boolean;
  /** With-skill arm only: the agent invoked / read the skill (one sample) */
  skillActivated?: boolean;
  /** With-skill arm only: share of scored samples that activated the skill */
  activationRate?: number;
  /** How the run was executed */
  runInfo?: {
    isolation: "config-dir" | "setting-sources";
    model: string | null;
    agentVersion: string | null;
  };
}

export interface ProofArmResult {
  arm: ProofArmName;
  results: ProofTaskResult[];
  /** Sum of per-task pass fractions */
  passCount: number;
  passRate: number;
  /** With-skill arm: share of scored samples that activated the skill. */
  activationRate?: number | null;
  totalDurationMs: number;
  totalCostUsd: number;
}

export interface ProofConfidence {
  /** Samples per task per arm in this run */
  samples: number;
  /** Standard error of the mean paired per-task delta */
  deltaStdError: number | null;
  /** 95% half-width (t × SE) */
  marginOfError: number | null;
  method?: "paired-t";
  /** 95% interval of the mean paired delta */
  ciLow?: number | null;
  ciHigh?: number | null;
  /** Two-sided exact sign-flip (randomization) test across tasks */
  pSignFlip?: number | null;
  /** Tasks scored in both arms */
  scoredTasks?: number;
  /** Tasks left out because every sample errored in at least one arm */
  unscoredTaskIds?: string[];
  /** Share of samples that hit a runner error (timeout, CLI, rate limit) */
  infraErrorRate?: { baseline: number; withSkill: number };
  /** With-skill tasks that varied across samples */
  flakyTaskIds: string[];
  /** Baseline tasks that varied across samples */
  flakyBaselineTaskIds?: string[];
}

export type ProofVerdict = "effective" | "no_gain" | "harmful" | "inconclusive";

export interface ProofDeltas {
  /** with_skill passRate − baseline passRate, in [-1, 1] */
  passRate: number;
  /** Relative cost change: (with − base) / base; 0 when base is 0 */
  costRatio: number;
  durationMs: number;
}

export interface ProofReportData {
  skillId: string;
  skillVersion: number;
  taskCount: number;
  baseline: ProofArmResult;
  withSkill: ProofArmResult;
  deltas: ProofDeltas;
  verdict: ProofVerdict;
  confidence: ProofConfidence;
}
