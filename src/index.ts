import { runWorkflow } from "./orchestrator.js";

const task = process.argv.slice(2).join(" ").trim();

if (!task) {
  console.error(`
Usage:

npm run dev -- "Describe the coding task"
`.trim());

  process.exit(1);
}

try {
  const result = await runWorkflow(task);

  console.log("\n========== FINAL REVIEW ==========");
  console.log(JSON.stringify(result.review, null, 2));

  if (result.review.decision === "request_changes") {
    process.exitCode = 2;
  }
} catch (error) {
  console.error("\nWorkflow failed:");

  if (error instanceof Error) {
    console.error(error.stack || error.message);
  } else {
    console.error(error);
  }

  process.exitCode = 1;
}