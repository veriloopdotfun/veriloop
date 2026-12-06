import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

export interface ParsedSkillMarkdown {
  hasFrontmatter: boolean;
  frontmatter: Record<string, string>;
  name: string;
  description: string;
  body: string;
  raw: string;
}

export interface DiscoveredSkill {
  slug: string;
  name: string;
  description: string;
  dirPath: string;
  filePath: string;
  hasFrontmatter: boolean;
  frontmatter: Record<string, string>;
  body: string;
  raw: string;
}

/**
 * Lightweight zero-dependency YAML frontmatter parser tailored for SKILL.md files.
 * Handles quoted scalars, plain scalars, and folded/literal multiline blocks (`>`, `|`).
 */
export function parseSkillMarkdown(raw: string): ParsedSkillMarkdown {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/);
  if (!match) {
    return {
      hasFrontmatter: false,
      frontmatter: {},
      name: "",
      description: "",
      body: normalized.trim(),
      raw,
    };
  }

  const fmBlock = match[1] ?? "";
  const body = normalized.slice(match[0].length).trim();
  const frontmatter: Record<string, string> = {};
  const lines = fmBlock.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith("#")) continue;

    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;

    const key = kv[1]!.trim();
    let val = (kv[2] ?? "").trim();

    if (val === ">" || val === "|" || val === ">-" || val === "|-") {
      const folded = val.startsWith(">");
      const blockLines: string[] = [];
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (next.trim() === "" || /^\s+/.test(next)) {
          blockLines.push(next.trim());
          i++;
        } else {
          break;
        }
      }
      val = folded ? blockLines.filter(Boolean).join(" ") : blockLines.join("\n").trim();
    } else {
      val = unquote(val);
    }

    frontmatter[key] = val;
  }

  return {
    hasFrontmatter: true,
    frontmatter,
    name: frontmatter.name ?? "",
    description: frontmatter.description ?? "",
    body,
    raw,
  };
}

function unquote(s: string): string {
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    const inner = s.slice(1, -1);
    return s.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\n/g, "\n") : inner;
  }
  return s;
}

/**
 * Discover skills in a directory (supports both a skills collection folder
 * containing `<slug>/SKILL.md` and a single skill directory containing `SKILL.md`).
 */
export async function discoverSkillsInDir(rootDir: string): Promise<DiscoveredSkill[]> {
  const absRoot = resolve(rootDir);
  if (!existsSync(absRoot)) return [];

  const directSkillMd = join(absRoot, "SKILL.md");
  if (existsSync(directSkillMd)) {
    const skill = await readSkillFile(absRoot, directSkillMd);
    return skill ? [skill] : [];
  }

  const skills: DiscoveredSkill[] = [];
  const entries = await readdir(absRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const childDir = join(absRoot, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = (await stat(childDir)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    const skillMd = join(childDir, "SKILL.md");
    if (!existsSync(skillMd)) continue;
    const skill = await readSkillFile(childDir, skillMd);
    if (skill) skills.push(skill);
  }

  return skills.sort((a, b) => a.slug.localeCompare(b.slug));
}

async function readSkillFile(dirPath: string, filePath: string): Promise<DiscoveredSkill | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = parseSkillMarkdown(raw);
    const slug = basename(dirPath);
    return {
      slug,
      name: parsed.name || slug,
      description: parsed.description,
      dirPath,
      filePath,
      hasFrontmatter: parsed.hasFrontmatter,
      frontmatter: parsed.frontmatter,
      body: parsed.body,
      raw,
    };
  } catch {
    return null;
  }
}
