/**
 * Multimodal UI visual & spatial assertion engine powered by TypeSafe Jev
 * (`POST https://api.typesafe.ai/v1/systemone`, `TypeSafe-Danger-Zone-Images: true`).
 *
 * Supports four visual assertion primitives in ONE ~150ms round-trip:
 * - noul: boolean visual assertions ("Is the translate button visible above the post?")
 * - score: calibrated 0..1 visual quality rubrics
 * - box spatial relations: above / below / left-of / right-of using normalized 0..1 coordinates
 * - baseline comparison: embed both baseline and current screenshots in `assets`
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { readTypeSafeApiKeyFile } from "../decision/jev.js";

export type SpatialRelation = "above" | "below" | "left-of" | "right-of";

export interface SpatialAssertionSpec {
  relation: SpatialRelation;
  targetA: string;
  targetB: string;
}

export interface VisualCheckOptions {
  imagePath: string;
  baselineImagePath?: string;
  noulCriteria?: string[];
  scoreRubrics?: string[];
  spatialAssertions?: SpatialAssertionSpec[];
  threshold?: number;
  /** Minimum probability band below which a noul assertion is marked uncertain (for escalation). */
  uncertainLow?: number;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface BoundingBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface VisualAssertionResult {
  id: string;
  kind: "noul" | "score" | "spatial";
  prompt: string;
  passed: boolean;
  uncertain: boolean;
  value: number;
  threshold: number;
  detail: string;
  boxA?: BoundingBox;
  boxB?: BoundingBox;
}

export interface VisualCheckReport {
  ok: boolean;
  needsHumanReview: boolean;
  model: string;
  imagePath: string;
  baselineImagePath?: string;
  latencyMs: number;
  assertions: VisualAssertionResult[];
}

export function parseSpatialSpec(
  relation: SpatialRelation,
  raw: string,
): SpatialAssertionSpec {
  const parts = raw.split("::").map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 2) {
    throw new Error(
      `Invalid --${relation} value "${raw}". Expected "<element A>::<element B>".`,
    );
  }
  return { relation, targetA: parts[0]!, targetB: parts[1]! };
}

function detectImageFormat(filePath: string): "png" | "jpeg" {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "png";
  if (ext === ".jpg" || ext === ".jpeg") return "jpeg";
  throw new Error(`Unsupported image format "${ext}". TypeSafe Jev accepts .png, .jpg, or .jpeg.`);
}

/**
 * Prepare image base64 for TypeSafe Jev.
 * On macOS, if an image exceeds 1280px or extreme aspect ratio (>2.5:1), pad/resize
 * a temp copy with `sips` so TypeSafe does not reject it with "Invalid image dimensions".
 */
async function loadNormalizedImageAsset(
  imagePath: string,
): Promise<{ format: "png" | "jpeg"; data_base64: string }> {
  const abs = resolve(imagePath);
  if (!existsSync(abs)) {
    throw new Error(`Image file not found: ${abs}`);
  }
  let format = detectImageFormat(abs);
  let targetFile = abs;
  let scratchDir: string | null = null;

  try {
    if (process.platform === "darwin") {
      try {
        const info = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", abs], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        const w = Number(info.match(/pixelWidth:\s*(\d+)/)?.[1] ?? 0);
        const h = Number(info.match(/pixelHeight:\s*(\d+)/)?.[1] ?? 0);
        if (w > 0 && h > 0) {
          const aspect = Math.max(w / h, h / w);
          if (w > 1280 || h > 1280 || aspect > 2.4) {
            scratchDir = await mkdtemp(join(tmpdir(), "veriloop-img-"));
            const outFile = join(scratchDir, "normalized.jpg");
            execFileSync("sips", ["-s", "format", "jpeg", "-Z", "1024", abs, "--out", outFile], {
              stdio: "ignore",
            });
            const info2 = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", outFile], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
            });
            const w2 = Number(info2.match(/pixelWidth:\s*(\d+)/)?.[1] ?? 1024);
            const h2 = Number(info2.match(/pixelHeight:\s*(\d+)/)?.[1] ?? 512);
            if (w2 / h2 > 2.4) {
              const targetH = Math.ceil(w2 / 2);
              execFileSync(
                "sips",
                ["--padToHeightWidth", String(targetH), String(w2), "--padColor", "000000", outFile],
                { stdio: "ignore" },
              );
            } else if (h2 / w2 > 2.4) {
              const targetW = Math.ceil(h2 / 2);
              execFileSync(
                "sips",
                ["--padToHeightWidth", String(h2), String(targetW), "--padColor", "000000", outFile],
                { stdio: "ignore" },
              );
            }
            targetFile = outFile;
            format = "jpeg";
          }
        }
      } catch {
        // fallback to raw bytes if sips unavailable
      }
    }

    const bytes = await readFile(targetFile);
    return { format, data_base64: bytes.toString("base64") };
  } finally {
    if (scratchDir) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export function evaluateSpatialRelation(
  relation: SpatialRelation,
  a: BoundingBox,
  b: BoundingBox,
): { passed: boolean; detail: string } {
  const centerYA = (a.top + a.bottom) / 2;
  const centerYB = (b.top + b.bottom) / 2;
  const centerXA = (a.left + a.right) / 2;
  const centerXB = (b.left + b.right) / 2;

  if (relation === "above") {
    const passed = centerYA < centerYB && a.top <= b.top;
    return {
      passed,
      detail: `A(top=${a.top.toFixed(2)}, bottom=${a.bottom.toFixed(2)}) vs B(top=${b.top.toFixed(2)}, bottom=${b.bottom.toFixed(2)})`,
    };
  }
  if (relation === "below") {
    const passed = centerYA > centerYB && a.bottom >= b.bottom;
    return {
      passed,
      detail: `A(top=${a.top.toFixed(2)}, bottom=${a.bottom.toFixed(2)}) vs B(top=${b.top.toFixed(2)}, bottom=${b.bottom.toFixed(2)})`,
    };
  }
  if (relation === "left-of") {
    const passed = centerXA < centerXB && a.left <= b.left;
    return {
      passed,
      detail: `A(left=${a.left.toFixed(2)}, right=${a.right.toFixed(2)}) vs B(left=${b.left.toFixed(2)}, right=${b.right.toFixed(2)})`,
    };
  }
  // right-of
  const passed = centerXA > centerXB && a.right >= b.right;
  return {
    passed,
    detail: `A(left=${a.left.toFixed(2)}, right=${a.right.toFixed(2)}) vs B(left=${b.left.toFixed(2)}, right=${b.right.toFixed(2)})`,
  };
}

export async function runVisualCheck(options: VisualCheckOptions): Promise<VisualCheckReport> {
  const started = performance.now();
  const threshold = options.threshold ?? 0.7;
  const uncertainLow = options.uncertainLow ?? 0.35;
  const apiKey =
    options.apiKey ||
    process.env.TYPESAFE_API_KEY ||
    process.env.VERILOOP_JEV_API_KEY ||
    process.env.JEV_API_KEY ||
    readTypeSafeApiKeyFile();

  if (!apiKey) {
    throw new Error(
      "Missing TypeSafe API key for `veriloop visual` (set TYPESAFE_API_KEY or create ~/.config/typesafe/api_key).",
    );
  }

  const noulList = options.noulCriteria ?? [];
  const scoreList = options.scoreRubrics ?? [];
  const spatialList = options.spatialAssertions ?? [];

  if (noulList.length === 0 && scoreList.length === 0 && spatialList.length === 0) {
    throw new Error(
      "Provide at least one visual assertion (--noul, --score, --above, --below, --left-of, or --right-of).",
    );
  }

  const assets: Record<string, { format: "png" | "jpeg"; data_base64: string }> = {
    current_screen: await loadNormalizedImageAsset(options.imagePath),
  };
  const state: Record<string, string> = { screenshot: "current_screen" };
  if (options.baselineImagePath) {
    assets.baseline_screen = await loadNormalizedImageAsset(options.baselineImagePath);
    state.baseline = "baseline_screen";
  }

  const questions: Record<string, Record<string, unknown>> = {};
  noulList.forEach((criterion, idx) => {
    questions[`noul_${idx}`] = {
      type: "noul",
      instructions: `${criterion} (evaluate screenshot${options.baselineImagePath ? " compared against baseline" : ""})`,
    };
  });

  const scoreLevels = [
    "Broken or fails visual requirement",
    "Visible flaws or unclear hierarchy",
    "Good with minor polish opportunities",
    "Crisp, clean, and fully meets visual requirement",
  ];
  scoreList.forEach((rubric, idx) => {
    questions[`score_${idx}`] = {
      type: "score",
      instructions: `${rubric} (evaluate screenshot${options.baselineImagePath ? " compared against baseline" : ""})`,
      criteria: scoreLevels,
    };
  });

  spatialList.forEach((sp, idx) => {
    questions[`sp_${idx}_a`] = {
      type: "box",
      instructions: `${sp.targetA} in screenshot`,
    };
    questions[`sp_${idx}_b`] = {
      type: "box",
      instructions: `${sp.targetB} in screenshot`,
    };
  });

  const baseUrl = (
    options.baseUrl ||
    process.env.VERILOOP_JEV_URL ||
    process.env.TYPESAFE_API_URL ||
    "https://api.typesafe.ai"
  ).replace(/\/$/, "");
  const endpoint = baseUrl.endsWith("/v1/systemone") ? baseUrl : `${baseUrl}/v1/systemone`;
  const model = options.model || process.env.VERILOOP_JEV_MODEL || "jev-latest";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
  const fetchFn = options.fetchFn ?? fetch;

  let payload: { model?: string; answers?: Record<string, Record<string, unknown>> };
  try {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "TypeSafe-Danger-Zone-Images": "true",
        "Content-Type": "application/json",
        "User-Agent": "veriloop/0.2.0",
      },
      signal: controller.signal,
      body: JSON.stringify({ model, state, assets, questions }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`TypeSafe visual HTTP ${res.status}: ${errText.slice(0, 260)}`);
    }
    payload = (await res.json()) as { model?: string; answers?: Record<string, Record<string, unknown>> };
  } finally {
    clearTimeout(timer);
  }

  const answers = payload.answers ?? {};
  const assertions: VisualAssertionResult[] = [];

  noulList.forEach((criterion, idx) => {
    const ans = answers[`noul_${idx}`] ?? {};
    const prob = typeof ans.noul === "number" ? +Math.max(0, Math.min(1, ans.noul)).toFixed(4) : 0;
    const passed = prob >= threshold;
    const uncertain = !passed && prob >= uncertainLow;
    assertions.push({
      id: `noul_${idx}`,
      kind: "noul",
      prompt: criterion,
      passed,
      uncertain,
      value: prob,
      threshold,
      detail: `noul=${prob.toFixed(2)} (threshold=${threshold.toFixed(2)})`,
    });
  });

  scoreList.forEach((rubric, idx) => {
    const ans = answers[`score_${idx}`] ?? {};
    const raw = typeof ans.score === "number" ? ans.score : 0;
    const norm = +Math.max(0, Math.min(1, raw / (scoreLevels.length - 1))).toFixed(4);
    const passed = norm >= threshold;
    const uncertain = !passed && norm >= uncertainLow;
    assertions.push({
      id: `score_${idx}`,
      kind: "score",
      prompt: rubric,
      passed,
      uncertain,
      value: norm,
      threshold,
      detail: `score=${raw.toFixed(2)}/${scoreLevels.length - 1} (${(norm * 100).toFixed(0)}%)`,
    });
  });

  spatialList.forEach((sp, idx) => {
    const ansA = answers[`sp_${idx}_a`] ?? {};
    const ansB = answers[`sp_${idx}_b`] ?? {};
    const boxA = ansA.box as BoundingBox | undefined;
    const boxB = ansB.box as BoundingBox | undefined;
    const confA = typeof ansA.confidence === "number" ? ansA.confidence : 0;
    const confB = typeof ansB.confidence === "number" ? ansB.confidence : 0;
    const minConf = +Math.min(confA, confB).toFixed(4);

    if (!boxA || !boxB) {
      assertions.push({
        id: `spatial_${idx}`,
        kind: "spatial",
        prompt: `${sp.targetA} ${sp.relation} ${sp.targetB}`,
        passed: false,
        uncertain: true,
        value: minConf,
        threshold: 0.2,
        detail: "Missing bounding box from model response",
      });
      return;
    }

    const evalRes = evaluateSpatialRelation(sp.relation, boxA, boxB);
    assertions.push({
      id: `spatial_${idx}`,
      kind: "spatial",
      prompt: `${sp.targetA} ${sp.relation} ${sp.targetB}`,
      passed: evalRes.passed,
      uncertain: !evalRes.passed || minConf < 0.25,
      value: minConf,
      threshold: 0.25,
      detail: `${evalRes.detail} | boxConf=(${confA.toFixed(2)}, ${confB.toFixed(2)})`,
      boxA,
      boxB,
    });
  });

  const ok = assertions.every((a) => a.passed);
  const needsHumanReview = !ok && assertions.some((a) => a.uncertain);

  return {
    ok,
    needsHumanReview,
    model: payload.model ?? model,
    imagePath: resolve(options.imagePath),
    baselineImagePath: options.baselineImagePath ? resolve(options.baselineImagePath) : undefined,
    latencyMs: +(performance.now() - started).toFixed(2),
    assertions,
  };
}
