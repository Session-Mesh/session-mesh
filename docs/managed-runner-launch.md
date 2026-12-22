# Managed runner launch

## One-shot output-only launcher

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
During selection, `session_selection_timeout` means the selection deadline elapsed,
`data_channel_closed` means the channel closed, and `session_selection_invalid` means the
selection could not be accepted. A closed channel alone does not identify which side closed it.

In a one-shot `--managed` run without a v1 handoff, a channel that is not open at
selection start reports `data_channel_unavailable`. The selection timeout is fixed at
60 seconds. With a v1 handoff, `pairing_selection_invalid` means the channel was not
open at selection start or the timeout was not an integer from 1 to 60,000 milliseconds.

Install `systemd/session-mesh-managed-runner.service.in` as a user unit after substituting its
`@NODE@`, `@LAUNCHER@`, `@RUNNER@` and `@PROVIDER@` executable paths. The provider receives only
the URL, runner ID and registration ID as arguments; it must write exactly one bearer line to fd 3.
It should obtain the credential from a trusted local authority. Enable the unit only when the
configured session and peer pins are approved. The unit deliberately has `Restart=no`: inspect an
uncertain acceptance or signal submission before manually starting it again.

This launcher is a narrow operator tool, not a durable supervisor or installation workflow. A
Node runtime that handles the capability cannot guarantee erasure of immutable strings from memory;
the bearer is kept only for constructing and writing the single managed config line.

## Interactive v1 console

The interactive launcher reads one managed v1 configuration line from standard input.
It opens the controlling terminal for operator commands. Release bundles include the QR
console as a command of the Runner image. Set `MESH_RUNNER_APP_URL` to the trusted HTTPS
application root and launch `bin/mesh-readonly-runner --managed-v1` from the bundle.

To build the console separately, run the following in a checkout
with OCaml, ocamlfind, yojson, miaou-core.helpers, miaou-core.widgets.input, qrc and Node installed.

```sh
ocaml/runner_console/build.sh
export MESH_RUNNER_APP_URL=https://app.example/app/
ocaml/runner_console/run.sh
```

Replace the example with the trusted HTTPS application root. Supply the managed configuration
on a private pipe. Keep the terminal private. The bundled launcher detects
`libexec/mesh-runner-console`. The console receives
display frames including the one-use invitation on stdin. Only use a trusted installation.
With the renderer missing, a narrow terminal or an unsupported URL, copy the manual invitation.
For a QR, allow roughly 90 columns and 45 lines. Type `invite` to generate it. Type `code` to show the same invitation for manual entry.

Scan with the phone's camera, check the destination, sign in and choose the matching runner.
Verify the invitation and compare the fingerprint with the local console before entering the
exact approval command. By default, a separate local confirmation is required to control the selected
terminal. Type `deny` to decline a request or `quit` to stop.

With the helper installed, the dashboard occupies the terminal until the runner exits.
It shows the current browser fingerprint after pairing, the selected session, the last
three phases and whether control was granted. Each connection handles one browser and one
selected session. Enter `i` to invite while waiting, `h` to hide the code and return home,
or `quit` to exit. Press Enter after each command. A pending decision takes precedence
over navigation. Resizing the terminal redraws the current view.

For an unattended, output-only run use `--managed-v1 --headless` with an already approved
browser. Omit `interactiveV1` and `scopedLocalV1`. There is no prompt or invitation in
this mode and a new pairing request is rejected. The process ends on disconnect.

## Short-lived runner credentials

A managed v1 operator can replace the inline bearer with a single
`machineIdentityV1` object. Set `origin` to an HTTPS origin on the coordinator
hostname at a dedicated port. Set `certificatePath` and `privateKeyPath` to
absolute paths to the enrolled client certificate and a separate, owner-only
private key. Do not reuse the WebRTC identity. Only enable this option with a
service that binds the client certificate to the specific runner registration.

The runner sends an empty JSON object to `POST /runner-auth/v1/credential`
over mutual TLS. A successful response must set `Cache-Control: no-store` and return JSON containing
only `access_token`, `token_type` (Bearer) and `expires_in` (300 seconds).
The runner keeps the result in memory and renews after four minutes between
signaling requests. Each request keeps its original credential. Renewal does
not repeat an operation or change the selection. After a complete HTTP 429
response with one Retry-After header containing 1 to 300 whole seconds (no
leading zeros), the runner waits that long and retries issuance once. Stopping
the runner cancels the wait. Other errors, including HTTP 403, are terminal. A lost
issuance response stops the run and requires operator reconciliation. Pairing,
session visibility and interactive consent remain separate.

While waiting for a browser, a foreground machine runner retries the pending
invitation lookup after temporary transport failures or HTTP 502, 503 or 504
without Retry-After. On an HTTP error, a Retry-After header stops the run, as do
other HTTP errors. The runner reports only a fixed diagnostic category for
HTTP failures and discards the response body. The delay doubles from
one second up to 30 seconds. Stopping the runner cancels the wait. The lookup
keeps its original credential even across the renewal boundary. A server
refusal, including an expired credential, or an invalid reply ends the run.
This retry never repeats acceptance, signaling writes or terminal input.

For a personal runner the operator may authorize one paired browser to control all
configured session incarnations. Set `ownerControlV1` in the private launch configuration
to the base64url SHA-256 digest of the canonical signed approval (the existing
`approvalDigest` format). This requires a foreground machine identity, `interactiveV1`
and `scopedLocalV1`. The digest must come from the locally verified approval. Do not
take it from a link or the coordinator. A mismatch denies input. Stop the runner before unpairing
to close an active terminal immediately.

To return to individual prompts, stop the runner and remove `ownerControlV1`,
`ownerDocumentsV1`, `ownerUploadsV1` and `ownerWorkspaceV1`. Remove the corresponding document
and upload settings on the local Mesh web service. If you use `ownerSessionsFileV1`,
replace it with an explicit `allowedSessions` list of the terminals you want to keep.
Restart the service first, then the runner.

After renewal, update every enabled approval digest on both sides from the same
locally verified approval before restarting them. When using a session file, update
its `approval` field too. Verify the list of allowed terminals before restarting.

### Refreshing a personal runner's session list

Use `ownerSessionsFileV1` instead of `allowedSessions` to update the next
connection without restarting the runner. Set it to the absolute path of a
private file owned by the runner user (mode 0600) in a trusted directory.
It requires `ownerControlV1` and the dedicated local projection client.

```json
{
  "approval": "<same verified digest as ownerControlV1>",
  "sessions": [{"name": "example", "created": 1764950400.25}]
}
```

Grant the dedicated client List on each chosen incarnation. Publish the
file by writing a private temporary file and renaming it over the previous
one in the same directory. With a container, mount the directory read-only
so the replacement is visible. The file accepts up to 256 exact identities
and 64 KiB. An empty array grants nothing. An invalid file or a different
approval stops the attempt without using an earlier list.

The runner reads the file after the browser proof and filters the menu by
local projection. A session added while the menu is open appears on the
next connection. A removed or recreated session cannot be opened from
the previous menu. The runner checks the file again before granting control
or reading a document. Removing an entry does not close an existing terminal.
Stop the runner for immediate disconnection.

### Reading documents on a personal runner

First [enable the local extension](local-extension.md#enabling-it) and pair a dedicated
client. In the runner's private launch configuration, set `scopedLocalV1.socketPath` to
the local extension socket. When pairing succeeds, save the returned client ID and
secret together as `scopedLocalV1.clientId` and `scopedLocalV1.secret`. The service sends
the secret only once. Keep it out of the public profile and the web service environment.

On the local Mesh web service, set `MESH_RUNNER_LOCAL_CLIENT_ID` to that same client ID.
For each session, grant that client only [the `list` right](local-extension.md#permissions) for
the exact `(name, created)` pair. The service rejects requests if the client also holds
`output` or `replay` for that session.

Document access is a separate opt-in. Set `ownerDocumentsV1` to the same locally verified
digest as `ownerControlV1`. On the local Mesh web service, set `MESH_RUNNER_DOCUMENT_CLIENT_ID`
to the configured `MESH_RUNNER_LOCAL_CLIENT_ID` and `MESH_RUNNER_DOCUMENT_APPROVAL` to that
digest. Restart the local Mesh web service and the runner after configuring them.
Leave these settings absent to keep reading disabled. Configure them only for a
browser allowed to read files under the owner's Mesh document policy. Session visibility
alone does not grant file access.

After the terminal grant, the browser can request a Markdown, HTML, diff or patch file.
Mesh resolves relative paths against the supplied bases or the selected terminal's
working directory. It applies the local view policy and signs a single file. The signed
link stays on the runner. The browser receives a temporary reference for this selection
and renders up to 4 MiB in an isolated pane. Script execution, linked resources, downloads
and external tabs are unavailable in this mode. Older runners continue with terminal
access only. Closing the terminal ends the document channel.

### Sending attachments

For a personal runner with document reading enabled, set `ownerUploadsV1` on the
runner and `MESH_RUNNER_UPLOAD_APPROVAL` on the local web service to the same approved
digest as `ownerDocumentsV1`. Restart both processes after configuring them.
Omit either setting to disable browser uploads. The new channel advertises
`mesh-terminal-files-v3` and supports the same document reads. A reader-only runner
continues to advertise `mesh-terminal-documents-v3`.

The runner accepts browser uploads only during active terminal control. Enabling
uploads on the web service also authorizes the dedicated local client to store
attachments for its listed sessions. Only enable this for a trusted local client.
The service relies on that client to enforce browser consent and writer lifetime.
To disable local storage, remove `MESH_RUNNER_UPLOAD_APPROVAL` and restart the service.

Attachments use the existing private upload
directory and the same 200 MiB limit as a local upload. Each acknowledgement releases at
most another 64 KiB of data. A stalled transfer times out after 30 seconds.

If storage completed but the runner can no longer confirm access, the client
reports that the file was saved without inserting its path or retrying the write.

An orderly disconnect removes the temporary file. An abrupt service exit can
leave a private partial file in the upload directory. A restart does not resume
the transfer. Each successful upload runs the existing cleanup for day directories
last modified more than 14 days ago.

### Foreground operation

In foreground mode with a machine identity, the runner returns to waiting
after a completed terminal connection. It finishes closing the previous peer
before accepting another selection. Each connection checks the session
identity again and checks the local control grant. Use `quit` to stop.
If the channel closes or the selection deadline passes while the session chooser is open,
the foreground machine runner finishes closing that peer and waits for a new selection.
It does not select a session automatically. An immediate repeat of the last selection ID
is refused before acceptance. An invalid selection still stops the runner.
An error during signaling or teardown stops the runner. Static bearer and
headless runs still handle one connection.

## Reconnecting from a phone

Use the same account, site and browser profile. If a connection attempt ends,
choose **Reload to reconnect**. A reload in the same tab can restore the exact
terminal after sign-in. If the tab loads while offline, automatic sign-in waits
for the network and checks that the same recovery request is still valid.
In a new tab, sign in, select your runner and confirm
the saved pairing. Open **Sessions** to choose a terminal.

A connection failure alone does not require another invitation. If the approval
has expired, use **Renew approval** when available. If the browser no longer has
the runner key or its certificate has expired, use a fresh invitation.

A runner accepts one browser certificate at a time for each registration.
If another browser already has approval, the runner dismisses the new
invitation before asking for consent and keeps listening in machine mode.
Reconnect with the approved profile. If you no longer have it, wait for the
approval to expire, then generate a fresh invitation and confirm it locally.

The runner's machine identity and the browser's approval have separate
lifetimes. An approval lasts up to seven days and ends sooner if the browser
certificate expires. If the approval expires while the certificate is still
valid, sites with [browser renewal](features.md#renewing-a-browser-approval)
enabled can request a new signed approval with local confirmation. Otherwise
use a fresh invitation. Renewing the machine credential never extends the
browser approval or grants terminal control.

### Optional owner session display

Deploy the matching web client before enabling `ownerWorkspaceV1`. Older
clients understand inventory v2 only. The option takes an absolute path to
a local display directory on an interactive machine runner with
`ownerControlV1`. Without it the runner sends the original v2 inventory.

After verifying the paired browser approval, the runner joins the authorized
name and creation time to a live row in `sessions-snapshot.json`. The directory
may also contain `mesh.json`, `pinned-sessions.json` and `projects.json`.
Prefer a dedicated read-only projection containing just display fields.
A live row can include a local `workProject` title for its current task.
Only the label, folder, directory basename, project title, agent type,
pin status and rank travel alongside the identities on the encrypted channel.
The Projects tab groups sessions by the current task's project title first.
Otherwise, the runner uses a single catalogue attachment matching the catalogue's
machine ID, session name and creation time. A session link or an active Mesh
participation counts once per project, even when both refer to the same session.
If there is no unique attachment,
the most specific matching repository or folder wins. A tie between projects
falls back to the directory name. These choices affect display only.
It does not provide tracker writes or full task details.

The display is captured at connection time. Missing rows retain their native
name. Selection and control still require the exact name and creation time.
Remove the option to disable display sharing on the next launch.

### Paired browser network recovery

A persistent runner tolerates a temporary ICE disconnect for up to 12 seconds.
A failed peer is released immediately. The paired browser requests one fresh
connection after eight seconds disconnected or upon peer failure, subject to
a 30-second cooldown. The old selection, invitation and terminal input are
never replayed. A normal terminal close or logout does not initiate a retry.

When connectivity returns, the page becomes visible or the browser restores
a suspended page, Mesh checks the current ICE and peer states again. These
checks cover missed network events. They share the same eight-second timer.
If ICE recovers before the timer expires, the existing terminal stays open.

When the browser reports that it is offline, automatic recovery waits until
the browser reports connectivity again, even on the first disconnect.
If web access expires within the cooldown plus 30 seconds or has 30 seconds
or less left at resume, recovery uses a fresh authorization code and PKCE
in the same tab. The issuer may require interaction. The tab stores a navigation
hint for up to seven days, consisting of hashes of the registration, approval
scope and exact terminal identity and a deadline. An explicit sign-out clears it.
The hint is consumed once and confers no authority. A new invitation takes
precedence. Only the same retained approval and a fresh authorized inventory
can restore the target. Reusing the name of a stopped terminal does not match.
