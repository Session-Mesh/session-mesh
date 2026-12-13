# One-shot managed runner launch

`tools/managed-runner-launch.mjs` starts the experimental managed output-only runner once. It asks
the configured external provider for a capability, receives the bearer on the provider's inherited
fd 3, and sends a single bounded JSON line to `mesh-readonly-runner --managed` on stdin. The bearer
does not appear in argv, environment variables, or launcher diagnostics. Provider stdout and stderr
are discarded.

Create `~/.config/session-mesh/managed-runner.json` as a regular file with mode `0600`. The file
contains non-secret configuration only:

```json
{
  "url": "https://coord.example",
  "runnerId": "runner_1",
  "registrationId": "registration_1",
  "socketPath": "/run/user/1000/session-mesh/ptyhost.sock",
  "certificatePath": "/srv/session-mesh/runner.pem",
  "privateKeyPath": "/srv/session-mesh/runner-key.pem",
  "localFingerprint": "AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA",
  "allowedPrivateCidrs": [],
  "allowedSessions": [{"name": "session-name", "created": 1764950400.25}]
}
```

The optional `allowedSessions` is an exact
allowlist for managed inventory, with at most 256 `(name, created)` pairs; an empty list grants no
session visibility. Never use a wildcard or generate this list from every local PTY session without
operator approval. The runner rechecks an exact selected incarnation before observing it.

For a failed one-shot diagnostic, set `MESH_RUNNER_DIAGNOSTIC=1` on the runner process. It logs
only a fixed phase and an allowlisted error code (or `library_error`), without the bearer, peer
address, session name or signaling payload. Leave the setting off in normal operation. A failed
or uncertain accept or submit still requires operator inspection before another launch.

Install `systemd/session-mesh-managed-runner.service.in` as a user unit after substituting its
`@NODE@`, `@LAUNCHER@`, `@RUNNER@` and `@PROVIDER@` executable paths. The provider receives only
the URL, runner ID and registration ID as arguments; it must write exactly one bearer line to fd 3.
It should obtain the credential from a trusted local authority. Enable the unit only when the
configured session and peer pins are approved. The unit deliberately has `Restart=no`: inspect an
uncertain acceptance or signal submission before manually starting it again.

This launcher is a narrow operator tool, not a durable supervisor or installation workflow. A
Node runtime that handles the capability cannot guarantee erasure of immutable strings from memory;
the bearer is kept only for constructing and writing the single managed config line.
