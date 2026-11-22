import fs from "node:fs/promises";
import path from "node:path";

import { pathExists } from "../cli/fs-helpers.js";
import { getGlobalHomeDir, getProjectSkillsDir } from "../cli/paths.js";

export interface SkillSummary {
  name: string;
  description: string;
  filePath: string;
}

export interface LoadedSkill extends SkillSummary {
  body: string;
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

  for (const line of frontmatter.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const value = line
      .slice(colonIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");

    if (key === "name" && value) name = value;
    if (key === "description" && value) description = value;
  }

  return {
    name,
    description,
    filePath,
    body,
  };
}

export async function loadSkillIndex(
  projectRoot: string,
  globalSkillsDir = path.join(getGlobalHomeDir(), "skills"),
): Promise<SkillSummary[]> {
  const projectSkillsDir = getProjectSkillsDir(projectRoot);
  const activeDir = (await pathExists(projectSkillsDir))
    ? projectSkillsDir
    : globalSkillsDir;

  if (!(await pathExists(activeDir))) {
    return [];
  }

  const entries = await fs.readdir(activeDir, { withFileTypes: true });
  const skills: SkillSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(activeDir, entry.name, "SKILL.md");
    if (!(await pathExists(skillPath))) continue;

    const raw = await fs.readFile(skillPath, "utf8");
    const parsed = parseSkillMarkdown(raw, skillPath);
    skills.push({
      name: parsed.name,
      description: parsed.description,
      filePath: parsed.filePath,
    });
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  return skills;
}

export async function loadSelectedSkills(
  selectedNames: string[],
  index: SkillSummary[],
): Promise<LoadedSkill[]> {
  const byName = new Map(index.map((skill) => [skill.name, skill]));
  const loaded: LoadedSkill[] = [];

  for (const name of selectedNames) {
    const summary = byName.get(name);
    if (!summary) continue;

    const raw = await fs.readFile(summary.filePath, "utf8");
    loaded.push(parseSkillMarkdown(raw, summary.filePath));
  }

  return loaded;
}

export function formatActiveSkills(skills: LoadedSkill[]): string {
  if (skills.length === 0) {
    return "None";
  }

  return skills
    .map((skill) => `### Skill: ${skill.name}\n${skill.body}`)
    .join("\n\n");
}
