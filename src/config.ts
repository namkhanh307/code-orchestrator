import "dotenv/config";
import path from "node:path";

function requireEnvironmentVariable(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

export const config = {
  openaiApiKey: requireEnvironmentVariable("OPENAI_API_KEY"),
  geminiApiKey: requireEnvironmentVariable("GEMINI_API_KEY"),

  models: {
    planner: requireEnvironmentVariable("OPENAI_PLANNER_MODEL"),
    implementer: requireEnvironmentVariable("GEMINI_IMPLEMENTER_MODEL"),
    reviewer: requireEnvironmentVariable("OPENAI_REVIEWER_MODEL"),
  },

  repositoryPath: path.resolve(
    process.env.REPOSITORY_PATH?.trim() || process.cwd(),
  ),

  maxContextCharacters: Number(
    process.env.MAX_CONTEXT_CHARACTERS || 120_000,
  ),
};