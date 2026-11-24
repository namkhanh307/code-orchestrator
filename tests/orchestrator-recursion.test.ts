import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_RECURSION_DEPTH,
  RECURSION_DEPTH_ENV,
  resumeWorkflow,
  runWorkflow,
} from "../src/orchestrator.js";

test("runWorkflow refuses nested execution when recursion depth reaches limit", async () => {
  const previousDepth = process.env[RECURSION_DEPTH_ENV];
  process.env[RECURSION_DEPTH_ENV] = String(MAX_RECURSION_DEPTH);

  try {
    await assert.rejects(
      () => runWorkflow("nested self-dev call"),
      /Refusing nested orchestrator execution/,
    );
  } finally {
    if (previousDepth === undefined) {
      delete process.env[RECURSION_DEPTH_ENV];
    } else {
      process.env[RECURSION_DEPTH_ENV] = previousDepth;
    }
  }
});

test("resumeWorkflow refuses nested execution when recursion depth reaches limit", async () => {
  const previousDepth = process.env[RECURSION_DEPTH_ENV];
  process.env[RECURSION_DEPTH_ENV] = String(MAX_RECURSION_DEPTH);

  try {
    await assert.rejects(
      () => resumeWorkflow("run-any"),
      /Refusing nested orchestrator execution/,
    );
  } finally {
    if (previousDepth === undefined) {
      delete process.env[RECURSION_DEPTH_ENV];
    } else {
      process.env[RECURSION_DEPTH_ENV] = previousDepth;
    }
  }
});
