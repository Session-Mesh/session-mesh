// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The Quint model of the local extension's grants and output streams
// (ocaml/local_extension/server/test/lx_streams.qnt), checked with the pinned
// Quint and its TypeScript backend, in a throwaway QUINT_HOME:
//
// - the model typechecks;
// - its scenarios hold every invariant on the server as it is, and each
//   broken variant breaks the invariant its scenario names (quint test);
// - random simulation of both step relations finds no violation on the
//   server as it is, and finds the grant checked before the write lock;
// - the traces checked in beside it, which lx_streams_itf.ml replays on the
//   OCaml listener, are exactly the ones the model generates.
//
// `--write` regenerates the checked-in traces instead of comparing them.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dir = join(root, "ocaml", "local_extension", "server", "test");
const model = join(dir, "lx_streams.qnt");
const quint = join(root, "node_modules", ".bin", process.platform === "win32" ? "quint.cmd" : "quint");
const version = "0.32.0";
const backend = ["--backend", "typescript"];
const write = process.argv.includes("--write");

const variants = [
  "ok", "check_before_lock", "retired_skips_revoke", "ended_not_overridden", "stop_no_drain",
  "replay_withdrawal_unenforced", "logout_needs_read", "cancel_before_admission", "final_before_lock",
  "admitted_on_request",
];
// the scenarios replayed on the listener ([replayStep]'s quiescence)
const scenarios = [
  "retiredThenRevoked",
  "stopWhileEndedDrains",
  "stopPausedReader",
  "stopPastBound",
  "replayWithdrawn",
  "replayRestored",
  "replayRetired",
  "logoutAllUnread",
  "relaunchMidStream",
  "stalledReaderIsolated",
  "ownerActions",
  "cancelWhileOpening",
  "openingAdmittedOrRefused",
  "admittedSilent",
];
const randomSeeds = ["579", "580", "581", "582"];

function run(args: string[], label: string, home: string, expectStatus = 0): string {
  const result = spawnSync(quint, args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, QUINT_HOME: home },
    timeout: 300_000,
  });
  if (result.error) throw new Error(`${label} could not run: ${result.error.message}`);
  assert.equal(result.status, expectStatus, `${label}: exit ${result.status}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

// the states only, with the variables named without their module path
function states(trace: any): unknown[] {
  return trace.states.map((state: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(state)
        .filter(([key]) => key !== "#meta" && !key.startsWith("mbt::"))
        .map(([key, value]) => [key.replace(/^.*::/, ""), value]),
    ),
  );
}

const home = mkdtempSync(join(tmpdir(), "mesh-quint-home-"));
const out = mkdtempSync(join(tmpdir(), "mesh-quint-streams-"));
try {
  assert.equal(run(["--version"], "Quint version", home).trim(), version);
  run(["typecheck", "lx_streams.qnt"], "typecheck", home);

  for (const variant of variants) {
    const stdout = run(["test", "lx_streams.qnt", ...backend, "--main", `lx_streams_${variant}`], `scenarios (${variant})`, home);
    assert.match(stdout, /16 passing/, `scenarios (${variant}): every scenario runs\n${stdout}`);
  }

  for (const step of ["step", "replayStep"]) {
    run(
      ["run", "lx_streams.qnt", ...backend, "--main", "lx_streams_ok", "--step", step, "--invariant", "safety",
        "--max-steps", "24", "--max-samples", "1500", "--seed", "20261206"],
      `simulation of ${step}`, home,
    );
  }
  const found = spawnSync(quint, ["run", "lx_streams.qnt", ...backend, "--main", "lx_streams_check_before_lock",
    "--step", "step", "--invariant", "safety", "--max-steps", "24", "--max-samples", "4000", "--seed", "7"],
  { cwd: dir, encoding: "utf8", env: { ...process.env, QUINT_HOME: home }, timeout: 300_000 });
  assert.notEqual(found.status, 0, "simulation finds the grant checked before the write lock");
  assert.match(found.stdout + found.stderr, /Invariant violated/);

  run(["test", "lx_streams.qnt", ...backend, "--main", "lx_streams_ok", "--match", scenarios.join("|"),
    "--out-itf", join(out, "{test}.itf.json")], "scenario traces", home);
  randomSeeds.forEach((seed, i) =>
    run(["run", "lx_streams.qnt", ...backend, "--main", "lx_streams_ok", "--step", "replayStep", "--invariant", "safety",
      "--max-steps", "24", "--max-samples", "1", "--n-traces", "1", "--seed", seed,
      "--mbt", "--out-itf", join(out, `random_${i}_{seq}.itf.json`)], `random trace ${i}`, home));

  const generated = new Map<string, any>();
  for (const name of scenarios) {
    generated.set(`lx_streams_${name}.itf.json`,
      JSON.parse(readFileSync(join(out, `lx_streams_ok::lx_streams::${name}Test.itf.json`), "utf8")));
  }
  randomSeeds.forEach((_seed, i) =>
    generated.set(`lx_streams_random_${i}.itf.json`, JSON.parse(readFileSync(join(out, `random_${i}_0.itf.json`), "utf8"))));

  const sha = createHash("sha256").update(readFileSync(model)).digest("hex");
  const checkedIn = readdirSync(dir).filter((f) => /^lx_streams_.*\.itf\.json$/.test(f)).sort();
  if (write) {
    for (const file of checkedIn) rmSync(join(dir, file));
    for (const [file, trace] of generated) {
      const meta = { format: "ITF", source: "lx_streams.qnt", quint_version: version, source_sha256: sha };
      // `quint test` writes no action metadata: the replay names each step
      // after the model's own `act`
      const tagged = trace.vars.includes("mbt::actionTaken")
        ? trace
        : {
            vars: [...trace.vars, "mbt::actionTaken", "mbt::nondetPicks"],
            states: trace.states.map((state: Record<string, any>) => {
              const act = Object.entries(state).find(([key]) => key.endsWith("::act"))![1];
              return { ...state, "mbt::actionTaken": act.name, "mbt::nondetPicks": {} };
            }),
          };
      writeFileSync(join(dir, file), JSON.stringify({ "#meta": meta, vars: tagged.vars, states: tagged.states }) + "\n");
    }
  } else {
    assert.deepEqual(checkedIn, [...generated.keys()].sort(), "the checked-in traces are the generated ones");
    for (const [file, trace] of generated) {
      const fixture = JSON.parse(readFileSync(join(dir, file), "utf8"));
      assert.equal(fixture["#meta"]?.source_sha256, sha, `${file} binds the exact model it was generated from`);
      assert.deepEqual(states(fixture), states(trace), `${file} is the trace the pinned Quint generates`);
    }
  }
  assert.deepEqual(readdirSync(home), [], "the TypeScript backend did not provision an evaluator");
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
}
