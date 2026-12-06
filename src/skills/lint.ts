import type { DiscoveredSkill } from "./frontmatter.js";
import { entropy, signature, similarity } from "./minhash.js";

export type LintSeverity = "error" | "warning";

export interface LintDiagnostic {
  skillSlug: string;
  filePath: string;
  severity: LintSeverity;
  code:
    | "missing_frontmatter"
    | "missing_name"
    | "invalid_name"
    | "name_slug_mismatch"
    | "missing_description"
    | "description_too_short"
    | "description_truncation_risk"
    | "missing_trigger_clarity"
    | "empty_body";
  message: string;
}

export interface SkillPairMatch {
  skillA: string;
  skillB: string;
  pathA: string;
  pathB: string;
  kind: "trigger_overlap" | "near_duplicate_body";
  similarity: number;
}

export interface LintReport {
  totalSkills: number;
  diagnostics: LintDiagnostic[];
  pairs: SkillPairMatch[];
  errorCount: number;
  warningCount: number;
  passed: boolean;
}

export interface LintOptions {
  /** Descriptions longer than this risk catalog truncation (default 200) */
  maxDescriptionChars?: number;
  /** MinHash Jaccard similarity threshold for trigger overlap (default 0.45) */
  triggerOverlapThreshold?: number;
  /** MinHash Jaccard similarity threshold for near-duplicate bodies (default 0.65) */
  duplicateBodyThreshold?: number;
}

const TRIGGER_CLARITY_RE =
  /\b(use when|use for|trigger|triggers on|when the user|when asked|when building|when working|when reviewing|when writing|when fixing|when you|activate when|for \/[a-z0-9-]+)\b/i;

const MIN_ENTROPY_BITS = 2.2;

export function lintSkills(
  skills: DiscoveredSkill[],
  options: LintOptions = {},
): LintReport {
  const maxDesc = options.maxDescriptionChars ?? 200;
  const triggerThreshold = options.triggerOverlapThreshold ?? 0.45;
  const bodyThreshold = options.duplicateBodyThreshold ?? 0.65;

  const diagnostics: LintDiagnostic[] = [];

  for (const s of skills) {
    if (!s.hasFrontmatter) {
      diagnostics.push({
        skillSlug: s.slug,
        filePath: s.filePath,
        severity: "error",
        code: "missing_frontmatter",
        message: "Missing YAML frontmatter (`---` block). Without frontmatter, harnesses cannot register the skill.",
      });
      continue;
    }

    const fmName = s.frontmatter.name?.trim() ?? "";
    if (!fmName) {
      diagnostics.push({
        skillSlug: s.slug,
        filePath: s.filePath,
        severity: "error",
        code: "missing_name",
        message: "Frontmatter is missing required `name` field.",
      });
    } else {
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(fmName)) {
        diagnostics.push({
          skillSlug: s.slug,
          filePath: s.filePath,
          severity: "warning",
          code: "invalid_name",
          message: `Skill name "${fmName}" should be lowercase kebab-case (a-z, 0-9, -, _).`,
        });
      }
      if (fmName !== s.slug) {
        diagnostics.push({
          skillSlug: s.slug,
          filePath: s.filePath,
          severity: "warning",
          code: "name_slug_mismatch",
          message: `Frontmatter name "${fmName}" differs from directory slug "${s.slug}".`,
        });
      }
    }

    const desc = s.description.trim();
    if (!desc) {
      diagnostics.push({
        skillSlug: s.slug,
        filePath: s.filePath,
        severity: "error",
        code: "missing_description",
        message: "Frontmatter is missing required `description` field.",
      });
    } else {
      if (desc.length < 24) {
        diagnostics.push({
          skillSlug: s.slug,
          filePath: s.filePath,
          severity: "warning",
          code: "description_too_short",
          message: `Description is very short (${desc.length} chars); add concrete trigger conditions.`,
        });
      }
      if (desc.length > maxDesc) {
        diagnostics.push({
          skillSlug: s.slug,
          filePath: s.filePath,
          severity: "warning",
          code: "description_truncation_risk",
          message: `Description is ${desc.length} chars (>${maxDesc}); agent catalogs may truncate trigger cues.`,
        });
      }
      if (!TRIGGER_CLARITY_RE.test(desc)) {
        diagnostics.push({
          skillSlug: s.slug,
          filePath: s.filePath,
          severity: "warning",
          code: "missing_trigger_clarity",
          message: 'Description lacks explicit trigger cues (e.g., "Use when…", "Triggers on…").',
        });
      }
    }

    if (s.body.trim().length < 20) {
      diagnostics.push({
        skillSlug: s.slug,
        filePath: s.filePath,
        severity: "warning",
        code: "empty_body",
        message: "SKILL.md body is empty or too brief to provide actionable instructions.",
      });
    }
  }

  // Pairwise MinHash overlap & near-duplicate detection
  const descSigs = skills.map((s) =>
    s.description.length >= 20 && entropy(s.description) >= MIN_ENTROPY_BITS
      ? signature(s.description)
      : null,
  );
  const bodySigs = skills.map((s) =>
    s.body.length >= 40 && entropy(s.body) >= MIN_ENTROPY_BITS
      ? signature(s.body)
      : null,
  );

  const pairs: SkillPairMatch[] = [];
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const a = skills[i]!;
      const b = skills[j]!;

      const da = descSigs[i];
      const db = descSigs[j];
      if (da && db) {
        const sim = similarity(da, db);
        if (sim >= triggerThreshold) {
          pairs.push({
            skillA: a.slug,
            skillB: b.slug,
            pathA: a.filePath,
            pathB: b.filePath,
            kind: "trigger_overlap",
            similarity: +sim.toFixed(3),
          });
        }
      }

      const ba = bodySigs[i];
      const bb = bodySigs[j];
      if (ba && bb) {
        const sim = similarity(ba, bb);
        if (sim >= bodyThreshold) {
          pairs.push({
            skillA: a.slug,
            skillB: b.slug,
            pathA: a.filePath,
            pathB: b.filePath,
            kind: "near_duplicate_body",
            similarity: +sim.toFixed(3),
          });
        }
      }
    }
  }

  pairs.sort((x, y) => y.similarity - x.similarity);

  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length + pairs.length;

  return {
    totalSkills: skills.length,
    diagnostics,
    pairs,
    errorCount,
    warningCount,
    passed: errorCount === 0,
  };
}
