// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The session lifecycle model (specs/lifecycle/lifecycle.qnt) and its replayed scenario
// (specs/lifecycle/traces/replay-scenario.itf.json), with the lockfile-pinned Quint, its local
// TypeScript backend and a throwaway, empty QUINT_HOME, as tools/check-ptyhost-lifecycle-itf.mjs:
//   - the model typechecks and its scenario tests pass;
//   - the scenario regenerated with the fixed seed equals the checked-in trace (Quint's volatile
//     metadata aside), and the trace records the SHA-256 of the exact model it comes from;
//   - the invariants hold on a bounded random simulation of the full model (every step, crash and lost
//     reply) and of the request-level steps;
//   - the deliberate name-only kill is reported by killExact (the invariant is not vacuous).
// `--write` regenerates the checked-in trace instead of comparing it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dir = join(root, "specs", "lifecycle");
const model = join(dir, "lifecycle.qnt");
const tests = join(dir, "lifecycle_test.qnt");
const fixturePath = join(dir, "traces", "replay-scenario.itf.json");
const quint = join(root, "node_modules", ".bin", process.platform === "win32" ? "quint.cmd" : "quint");
const vars = ["s", "mbt::actionTaken", "mbt::nondetPicks"];
const quintTimeoutMs = 120_000;
const quintBackend = "typescript";
const seed = "20261202";
const scenarioSteps = "21";
const write = process.argv.includes("--write");

function runQuint(args, label, quintHome, { expectViolation = false } = {}) {
  const result = spawnSync(quint, args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, QUINT_HOME: quintHome },
    timeout: quintTimeoutMs,
  });
  if (result.error?.code === "ETIMEDOUT") {
    throw new Error(`${label} exceeded the ${quintTimeoutMs / 1000}s Quint process limit`);
  }
  if (result.error) throw new Error(`${label} could not start: ${result.error.message}`);
  if (result.signal) throw new Error(`${label} was terminated by ${result.signal}`);
  if (expectViolation) {
    assert.match(`${result.stdout}`, /\[violation\]/, `${label} must report a violation:\n${result.stdout}\n${result.stderr}`);
    return result.stdout.trim();
  }
  assert.equal(result.status, 0, `${label} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

function states(trace, label) {
  assert.deepEqual([...trace.vars].sort(), [...vars].sort(), `${label}: ITF must expose exactly ${vars.join(", ")}`);
  assert.ok(Array.isArray(trace.states), `${label}: ITF states must be an array`);
  return trace.states.map((state, index) => {
    assert.deepEqual(Object.keys(state).filter((field) => field !== "#meta").sort(), [...vars].sort(),
      `${label}: state ${index} must expose exactly the trace's variables`);
    return Object.fromEntries(vars.map((field) => [field, state[field]]));
  });
}

const modelBytes = await readFile(model);
const quintHome = await mkdtemp(join(tmpdir(), "mesh-quint-home-"));
const outputDir = await mkdtemp(join(tmpdir(), "mesh-quint-"));
try {
  assert.equal(runQuint(["--version"], "Quint version", quintHome), "0.32.0");
  runQuint(["typecheck", model], "Quint typecheck", quintHome);
  runQuint(["test", tests, "--main", "lifecycle_test", "--backend", quintBackend], "Quint scenario tests", quintHome);
  runQuint(
    [
      "run", model, "--backend", quintBackend, "--main", "lifecycle",
      "--init", "initReplay", "--step", "stepScenario", "--invariant", "safety",
      "--max-steps", scenarioSteps, "--max-samples", "1", "--n-traces", "1", "--seed", seed, "--mbt",
      "--out-itf", join(outputDir, "scenario_{seq}.itf.json"),
    ],
    "Quint replay scenario",
    quintHome,
  );
  const outputs = await readdir(outputDir);
  assert.deepEqual(outputs, ["scenario_0.itf.json"]);
  const generated = JSON.parse(await readFile(join(outputDir, outputs[0]), "utf8"));
  const normalised = states(generated, "generated ITF");
  assert.equal(normalised.length, Number(scenarioSteps) + 1, "the scenario must run every one of its steps");
  const meta = {
    format: "ITF",
    source: "lifecycle.qnt",
    source_sha256: createHash("sha256").update(modelBytes).digest("hex"),
    quint_version: "0.32.0",
    status: "synthetic",
  };
  if (write) {
    const lines = normalised.map((state) => `    ${JSON.stringify(state)}`);
    await writeFile(fixturePath,
      `{\n  "#meta": ${JSON.stringify(meta)},\n  "vars": ${JSON.stringify(vars)},\n  "states": [\n${lines.join(",\n")}\n  ]\n}\n`);
  } else {
    const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
    assert.deepEqual(fixture["#meta"], meta, "the fixture must bind the exact Quint source it replays");
    assert.deepEqual(normalised, states(fixture, "checked-in ITF"),
      "the checked-in replay scenario must be generated by the pinned Quint model");
  }
  runQuint(
    [
      "run", model, "--backend", quintBackend, "--main", "lifecycle",
      "--init", "initReplay", "--step", "stepReplay", "--invariant", "safety",
      "--max-steps", "20", "--max-samples", "300", "--seed", seed,
    ],
    "Quint invariants on the request-level steps",
    quintHome,
  );
  runQuint(
    [
      "run", model, "--backend", quintBackend, "--main", "lifecycle",
      "--init", "init", "--step", "step", "--invariant", "safety",
      "--max-steps", "30", "--max-samples", "300", "--seed", seed,
    ],
    "Quint invariants on the full model",
    quintHome,
  );
  runQuint(
    [
      "run", model, "--backend", quintBackend, "--main", "lifecycle",
      "--step", "stepKillByName", "--invariant", "killExact",
      "--max-steps", "30", "--max-samples", "2000", "--seed", "1",
    ],
    "Quint name-only kill mutant",
    quintHome,
    { expectViolation: true },
  );
  assert.deepEqual(await readdir(quintHome), [],
    "the local TypeScript backend must not provision an evaluator in QUINT_HOME");
} finally {
  await Promise.all([
    rm(quintHome, { recursive: true, force: true }),
    rm(outputDir, { recursive: true, force: true }),
  ]);
}
