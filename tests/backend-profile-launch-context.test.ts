// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The native resolver's OpenCode carry and launch commands: malformed carry requests are refused before the registry
// is read, and a running profile launch holds the profile lock that refuses a concurrent carry.
import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {once} from "node:events";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const repo = path.resolve(import.meta.dirname, '..');
const native = process.env.MESH_MESH_PLATFORM_CMD ||
  path.join(repo, 'ocaml/_build/default/platform/cli/mesh_platform_main.exe');
const skip = fs.existsSync(native) || process.env.MESH_REQUIRE_MESH_PLATFORM === '1' ? false
  : 'build mesh-platform or set MESH_MESH_PLATFORM_CMD';

test("OpenCode carry rejects malformed requests before reading the registry", {skip}, () => {
  const capability = execFileSync(native, ["accounts", "carry-capabilities", "opencode"],
    {encoding: "utf8"});
  assert.deepEqual(JSON.parse(capability), {version: 1, revision_bound: true, opencode_versions: ["2.3.2", "2.4.2"]});
  for (const input of ["{}", "[]", "{\"epoch\":1,\"epoch\":2}", " ".repeat(8193)]) {
    const result = spawnSync(native, ["accounts", "carry-opencode", "/nonexistent"],
      {encoding: "utf8", input, timeout: 5000});
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).code, "transfer_invalid_input");
  }
});


test("OpenCode launch retains a shared profile lock across exec", {skip}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-opencode-lock-"));
  const registry = path.join(root, "accounts.json");
  const profiles = ["a", "b"].map(id => ({
    backend: "opencode-v2", id, label: id, enabled: true,
    roots: Object.fromEntries(["config", "data", "state", "cache"].map(role => {
      const directory = path.join(root, `${id}-${role}`);
      fs.mkdirSync(directory, {mode: 0o700});
      return [role, directory];
    })),
  }));
  fs.writeFileSync(path.join(root, "backend-profiles.json"),
    JSON.stringify({version: 1, profiles}), {mode: 0o600});
  const revision = (profile: string) => JSON.parse(execFileSync(native,
    ["accounts", "launch-context", registry, "opencode-v2", profile],
    {encoding: "utf8"})).context.context_revision;
  const directories = ["source-runtime", "target-runtime", "receipts"].map(name => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, {mode: 0o700});
    return directory;
  });
  const args = ["accounts", "exec-opencode-profile", registry, "a", revision("a")];
  const env = {...process.env, XDG_DATA_HOME: profiles[0].roots.data};
  const running = spawn(native, [...args, process.execPath,
    "-e", "console.log(\"ready\"); process.stdin.resume()"], {env});
  const closed = once(running, "close");
  try {
    const [ready] = await once(running.stdout, "data", {signal: AbortSignal.timeout(5000)});
    assert.equal(String(ready).trim(), "ready");
    assert.equal(spawnSync(native, [...args, "/bin/true"], {env, timeout: 5000}).status, 0);
    const blocked = spawnSync(native, ["accounts", "carry-opencode", registry], {
      encoding: "utf8", timeout: 5000,
      input: JSON.stringify({binary: "/unused", conversation: "ses_parent", epoch: 1,
        from_account: "a", home: root, logical_id: "logical", operation_id: "transfer",
        receipt_directory: directories[2], source_revision: revision("a"), source_runtime: directories[0],
        target_revision: revision("b"), target_runtime: directories[1], to_account: "b", workspace: root}),
    });
    assert.equal(blocked.status, 1);
    assert.equal(JSON.parse(blocked.stdout).code, "carry_in_progress");
    assert.deepEqual(fs.readdirSync(directories[2]), []);
  } finally {
    running.stdin.end();
    await closed;
    fs.rmSync(root, {recursive: true, force: true});
  }
});
