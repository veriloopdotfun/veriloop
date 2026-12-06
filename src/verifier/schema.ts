import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { z } from "zod";

export const checkTierSchema = z.enum(["static", "unit", "runtime"]);
export type CheckTier = z.infer<typeof checkTierSchema>;

export const doctorItemSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    command: z.string().min(1).optional(),
    exists: z.string().min(1).optional(),
    timeoutMs: z.number().int().positive().default(15_000),
    fixHint: z.string().optional(),
  })
  .refine((v) => Boolean(v.command || v.exists), {
    message: "Doctor item must define either `command` or `exists`",
  });

export type DoctorItem = z.infer<typeof doctorItemSchema>;

export const commandStepSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().default(60_000),
  cwd: z.string().optional(),
});

export type CommandStep = z.infer<typeof commandStepSchema>;

export const checkItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  tier: checkTierSchema.default("static"),
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().default(120_000),
  parallel: z.boolean().default(true),
  required: z.boolean().default(true),
  cwd: z.string().optional(),
});

export type CheckItem = z.infer<typeof checkItemSchema>;

export const stopGateConfigSchema = z.object({
  enabled: z.boolean().default(true),
  tiers: z.array(checkTierSchema).default(["static"]),
  maxBlocks: z.number().int().min(1).max(20).default(3),
  ignorePatterns: z.array(z.string()).default([]),
});

export const decisionConfigSchema = z.object({
  provider: z.enum(["local", "ollama", "jev"]).optional(),
  model: z.string().optional(),
  threshold: z.number().min(0).max(1).optional(),
  baseUrl: z.string().optional(),
});

export const verifierConfigSchema = z.object({
  version: z.literal("1").default("1"),
  name: z.string().min(1),
  surface: z.enum(["web", "cli", "api", "mobile", "library", "monorepo"]).optional(),
  portBase: z.number().int().min(1024).max(60000).default(4100),
  portSpan: z.number().int().min(10).max(20000).default(1000),
  doctor: z.array(doctorItemSchema).default([]),
  setup: z.array(commandStepSchema).default([]),
  checks: z.array(checkItemSchema).default([]),
  cleanup: z.array(commandStepSchema).default([]),
  stopGate: stopGateConfigSchema.default({}),
  decision: decisionConfigSchema.optional(),
});

export type VerifierConfig = z.infer<typeof verifierConfigSchema>;
export type VerifierConfigInput = z.input<typeof verifierConfigSchema>;

export interface LoadedVerifierConfig {
  config: VerifierConfig;
  configPath: string;
  isExternalConfig: boolean;
}

export async function loadVerifierConfig(
  repoPath: string,
  explicitConfigPath?: string,
): Promise<LoadedVerifierConfig> {
  const absRepo = resolve(repoPath);
  const localDefault = join(absRepo, "veriloop.json");
  const configPath = explicitConfigPath ? resolve(explicitConfigPath) : localDefault;

  if (!existsSync(configPath)) {
    throw new Error(
      `Verifier config not found at ${configPath}. Run \`veriloop init\` or pass \`--config <path>\`.`,
    );
  }

  const raw = await readFile(configPath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in verifier config ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const config = verifierConfigSchema.parse(parsedJson);
  const isExternalConfig = !configPath.startsWith(absRepo + "/") && configPath !== localDefault;
  return { config, configPath, isExternalConfig };
}

export function findLocalConfigPath(repoPath: string): string | null {
  const candidate = join(resolve(repoPath), "veriloop.json");
  return existsSync(candidate) ? candidate : null;
}

export function repoDisplayName(repoPath: string): string {
  return basename(resolve(repoPath)) || "workspace";
}
