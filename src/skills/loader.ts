import fs from "node:fs/promises";
import path from "node:path";

import { pathExists } from "../cli/fs-helpers.js";
import { getGlobalHomeDir } from "../cli/paths.js";
import { tokenizeWords } from "../memory/store.js";
import { normalizeRepoRelativePath } from "../repository/changes.js";

export type SkillAudience = "worker" | "conductor";
export type SkillRole = "conductor" | "planner" | "implementer" | "reviewer";

const VALID_SKILL_ROLES = new Set<SkillRole>([
  "conductor",
  "planner",
  "implementer",
  "reviewer",
]);

const CONDUCTOR_META_SKILLS = new Set([
  "co-conductor",
  "co-investigate",
  "co-plan-task",
  "co-run-task",
  "conductor",
  "investigate",
  "plan-task",
  "run-task",
]);
const DEFAULT_SKILL_DIRS = [".github/skills", ".skills"];

const PLANNING_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "into",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "use",
  "when",
  "with",
]);

export interface SkillSummary {
  name: string;
  description: string;
  filePath: string;
  audience?: SkillAudience;
  roles?: SkillRole[];
  disableModelInvocation?: boolean;
}

export interface LoadedSkill extends SkillSummary {
  body: string;
}

export interface LoadSkillIndexOptions {
  includeConductorSkills?: boolean;
  skillDirs?: string[];
  role?: SkillRole;
}

export interface LoadSelectedSkillsOptions {
  role?: SkillRole;
  maxTotalChars?: number;
}

export function parseSkillMarkdown(
  rawContent: string,
  filePath: string,
): LoadedSkill {
  const normalized = rawContent.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);

  if (!match) {
    const fallbackName = path.basename(path.dirname(filePath));
    return {
      name: fallbackName,
      description: "",
      filePath,
      body: normalized.trim(),
    };
  }

  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").trim();

  let name = path.basename(path.dirname(filePath));
  let description = "";
  let audience: SkillAudience | undefined;
  let roles: SkillRole[] | undefined;
  let disableModelInvocation: boolean | undefined;

  for (const line of frontmatter.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const rawValue = line.slice(colonIdx + 1).trim();
    const value = rawValue.replace(/^["']|["']$/g, "");

    if (key === "name" && value) name = value;
    if (key === "description" && value) description = value;
    if (key === "audience" && (value === "worker" || value === "conductor")) {
      audience = value;
    }
    if (key === "roles" && rawValue) {
      const parsedRoles = parseRolesList(rawValue);
      if (parsedRoles.length > 0) {
        roles = parsedRoles;
      }
    }
    if (key === "disable-model-invocation") {
      const normalizedBool = value.toLowerCase();
      if (normalizedBool === "true") {
        disableModelInvocation = true;
      } else if (normalizedBool === "false") {
        disableModelInvocation = false;
      }
    }
  }

  return {
    name,
    description,
    filePath,
    audience,
    roles,
    ...(disableModelInvocation !== undefined ? { disableModelInvocation } : {}),
    body,
  };
}

function parseRolesList(rawValue: string): SkillRole[] {
  const stripped = rawValue.replace(/^\[|\]$/g, "");
  const tokens = stripped
    .split(",")
    .map((item) => item.trim().replace(/^["']|["']$/g, "").toLowerCase())
    .filter(Boolean);

  const unique = new Set<SkillRole>();
  for (const token of tokens) {
    if (VALID_SKILL_ROLES.has(token as SkillRole)) {
      unique.add(token as SkillRole);
    }
  }
  return Array.from(unique);
}

export function isConductorSkill(
  skill: Pick<SkillSummary, "name" | "audience" | "disableModelInvocation">,
): boolean {
  return (
    skill.audience === "conductor" ||
    skill.disableModelInvocation === true ||
    CONDUCTOR_META_SKILLS.has(skill.name.toLowerCase())
  );
}

export function isSkillAllowedForRole(
  skill: Pick<
    SkillSummary,
    "name" | "audience" | "roles" | "disableModelInvocation"
  >,
  role: SkillRole,
): boolean {
  if (role === "conductor") {
    if (skill.roles && skill.roles.length > 0) {
      return skill.roles.includes("conductor") || !isConductorSkill(skill);
    }
    return true;
  }

  if (isConductorSkill(skill)) {
    return false;
  }

  if (skill.roles && skill.roles.length > 0) {
    return skill.roles.includes(role);
  }

  return true;
}

export function filterSkillsForRole(
  index: SkillSummary[],
  role: SkillRole,
): SkillSummary[] {
  return index.filter((skill) => isSkillAllowedForRole(skill, role));
}

export async function loadSkillIndex(
  projectRoot: string,
  globalSkillsDir = path.join(getGlobalHomeDir(), "skills"),
  options: LoadSkillIndexOptions = {},
): Promise<SkillSummary[]> {
  const includeConductorSkills = options.includeConductorSkills ?? false;
  const resolvedRoot = path.resolve(projectRoot);
  const candidateDirs: string[] = [globalSkillsDir];

  for (const rawDir of options.skillDirs ?? DEFAULT_SKILL_DIRS) {
    if (path.isAbsolute(rawDir)) {
      continue;
    }
    const normDir = normalizeRepoRelativePath(rawDir);
    if (!normDir || normDir.startsWith("..")) {
      continue;
    }
    const fullDir = path.resolve(resolvedRoot, normDir);
    if (
      fullDir !== resolvedRoot &&
      !fullDir.startsWith(`${resolvedRoot}${path.sep}`)
    ) {
      continue;
    }
    candidateDirs.push(fullDir);
  }

  const byName = new Map<string, SkillSummary>();

  for (const dir of candidateDirs) {
    if (!(await pathExists(dir))) {
      continue;
    }

    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillPath = path.join(dir, entry.name, "SKILL.md");
      if (!(await pathExists(skillPath))) continue;

      const raw = await fs.readFile(skillPath, "utf8");
      const parsed = parseSkillMarkdown(raw, skillPath);
      byName.set(parsed.name, {
        name: parsed.name,
        description: parsed.description,
        filePath: parsed.filePath,
        audience: parsed.audience,
        roles: parsed.roles,
        ...(parsed.disableModelInvocation !== undefined
          ? { disableModelInvocation: parsed.disableModelInvocation }
          : {}),
      });
    }
  }

  let skills = Array.from(byName.values());

  if (!includeConductorSkills && options.role !== "conductor") {
    skills = skills.filter((skill) => !isConductorSkill(skill));
  }

  if (options.role) {
    skills = filterSkillsForRole(skills, options.role);
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  return skills;
}

export async function loadSelectedSkills(
  selectedNames: string[],
  index: SkillSummary[],
  options: LoadSelectedSkillsOptions = {},
): Promise<LoadedSkill[]> {
  const byName = new Map(index.map((skill) => [skill.name, skill]));
  const uniqueNames = Array.from(new Set(selectedNames));
  const loaded: LoadedSkill[] = [];
  let remainingChars = options.maxTotalChars ?? Number.POSITIVE_INFINITY;

  for (const name of uniqueNames) {
    const summary = byName.get(name);
    if (!summary) continue;

    if (options.role) {
      if (!isSkillAllowedForRole(summary, options.role)) continue;
    } else if (isConductorSkill(summary)) {
      continue;
    }

    const raw = await fs.readFile(summary.filePath, "utf8");
    const parsed = parseSkillMarkdown(raw, summary.filePath);

    if (options.role) {
      if (!isSkillAllowedForRole(parsed, options.role)) continue;
    } else if (isConductorSkill(parsed)) {
      continue;
    }

    if (remainingChars <= 200) {
      break;
    }

    let body = parsed.body;
    if (body.length > remainingChars) {
      const marker = "\n... [skill truncated to fit character budget]";
      const sliceLen = Math.max(0, remainingChars - marker.length);
      body = `${body.slice(0, sliceLen)}${marker}`;
    }

    remainingChars -= body.length;
    loaded.push({ ...parsed, body });
  }

  return loaded;
}

export function selectSkillsForPlanning(
  task: string,
  specContent: string | undefined,
  availableSkills: SkillSummary[],
  maxSkills = 3,
): SkillSummary[] {
  const plannerEligible = filterSkillsForRole(availableSkills, "planner");
  if (plannerEligible.length === 0 || maxSkills <= 0) {
    return [];
  }

  const combinedText = `${task}\n${specContent ?? ""}`;
  const lowerCombined = combinedText.toLowerCase();
  const queryTokens = new Set(
    tokenizeWords(combinedText).filter((t) => !PLANNING_STOPWORDS.has(t)),
  );

  const scored = plannerEligible
    .map((skill) => {
      let score = 0;
      const lowerName = skill.name.toLowerCase();
      if (lowerCombined.includes(lowerName)) {
        score += 10;
      }

      const nameTokens = tokenizeWords(skill.name).filter(
        (t) => !PLANNING_STOPWORDS.has(t),
      );
      for (const token of nameTokens) {
        if (queryTokens.has(token)) {
          score += 4;
        }
      }

      const descTokens = new Set(
        tokenizeWords(skill.description).filter(
          (t) => t.length >= 3 && !PLANNING_STOPWORDS.has(t),
        ),
      );
      let descOverlap = 0;
      for (const token of descTokens) {
        if (queryTokens.has(token)) {
          descOverlap += 1;
        }
      }
      if (descOverlap >= 2 || (score > 0 && descOverlap >= 1)) {
        score += descOverlap;
      }

      return { skill, score };
    })
    .filter((item) => item.score > 0)
    .sort(
      (a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name),
    );

  return scored.slice(0, maxSkills).map((item) => item.skill);
}

export function formatActiveSkills(skills: LoadedSkill[]): string {
  if (skills.length === 0) {
    return "None";
  }

  return skills
    .map((skill) => `### Skill: ${skill.name}\n${skill.body}`)
    .join("\n\n");
}
