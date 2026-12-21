# The local session extension, version 1

The local session extension lets a program on the same machine (a test client, another terminal
viewer) list some sessions and read their output, with operator-approved permissions. It is
read-only: no operation writes to a terminal, resizes it, starts, stops or renames a session. It is
off by default, and a session-mesh without it enabled works exactly as before.

For the operator, the path is: turn it on ([Enabling it](#enabling-it)), approve the program in the
page's **Local clients** panel ([Pairing](#pairing)), then grant it the sessions it may read
([Permissions](#permissions)). For a client's author, this page is the contract, the
[conformance examples](#conformance-examples) show it frame by frame, and
[a conformance client](#checking-a-listener-against-the-examples) plays them against a listener.

The contract has two parts that change together: this page, and the examples in
[local-extension/vectors-v1.jsonl](local-extension/vectors-v1.jsonl). The OCaml codec
(`ocaml/local_extension/lx_protocol.ml`) and the grant policy (`ocaml/local_extension/lx_grants.ml`)
implement it; their tests decode and re-encode every example frame.

## What it does not protect against

The extension decides what a paired client may ask the mesh. It is not a sandbox. Any process that
runs as the same operating-system user can read the mesh's master token and connect to the PTY host
socket, which give it full control of every session. Permissions here constrain clients that use
this interface; they make no claim about other access the same user already has. The threat model,
and what the extension does against a client that misbehaves, are in
[SECURITY.md](../SECURITY.md#the-local-session-extension).

## Enabling it

The extension is off unless the web server's environment holds `MESH_LOCAL_EXTENSION=1` (any other
value, or none, leaves it off). The current native `mesh-web` serves it; an older Python
standalone install must migrate first. Turning it on and off is described in
[operations.md](operations.md#the-local-session-extension).

## Transport

- A Unix stream socket, `<runtime>/session-mesh/extension-<port>.sock`, mode `0600`, created by the
  web server only when the extension is enabled, and removed when it stops. `<runtime>` is the
  runtime directory of the other mesh sockets.
- The server checks the peer's user id (`SO_PEERCRED` on Linux, `getpeereid` on macOS); a peer
  of another user, or one whose user id the system does not give, is closed at once, without a
  frame. A lock file beside it (`extension-<port>.lock`) keeps a second web server of the same port
  from taking the socket; its directory must belong to the user and be closed to others' writes.
- JSON lines: each line is one frame of the `Mesh_jsonl_rpc` envelope (the framing of
  [sessions-protocol.md](sessions-protocol.md#framing)). A request is
  `{"v": 1, "req": <echoed>, "op": "<name>", ...}`; a final frame is `{"v": 1, "req": ..., "ok": true, ...}`
  or `{"v": 1, "req": ..., "ok": false, "error": {"code": ..., "message": ...}}`; an event is
  `{"v": 1, "req": ..., "event": "<name>", ...}` and never ends its request.
- A client should give every request a distinct `req`: `cancel` names a stream by its `req`.

## Operations

The set is closed. Any other `op` is refused with `unknown_op`. A known operation with a missing,
unexpected or malformed field is refused with `bad_request`, and so is a line that gives a key twice,
at any depth (`{"op": "ping", "op": "output.open"}` included), although the envelope elsewhere
keeps the last one.

A request line is UTF-8; a line holding an invalid byte is refused with `bad_request`, never read
with the byte removed.

A label (`client`, `label`) or a session `name` holds no C0 or C1 control character (U+0085
included), no DEL, no bidirectional control (every Unicode Bidi_Control character: U+061C, U+200E,
U+200F, U+202A to U+202E, U+2066 to U+2069), no line or paragraph separator (U+2028, U+2029) and no
U+FEFF: the page shows them to the operator. Other invisible or combining characters are accepted,
such as a zero-width space (U+200B) or a decomposed accent (`e` followed by U+0301); names are
compared byte for byte, without normalisation.

`created` is a positive number that a double holds exactly. Given as an integer, it is at most 2^53.
Given with a fraction or an exponent, it has at most 17 significant digits and is the double it
reads as, rounded to that many digits: `1764950400.123456`, as JavaScript, Python or the server
write it, is accepted; `9007199254740993.0` or `9.007199254740993e15`, which a double rounds to
2^53, is refused.

| `op` | Fields | Answer |
|---|---|---|
| `hello` | `versions` (list of 1 to 16 integers), `client` (label, 1 to 64 printable bytes), `credential` (optional: `{client_id, secret}`), `features` (optional: list of at most 16 labels, see [Features](#features)) | `{version, paired}`, and `features` when the request named some. Must be the first request, within 5 s. |
| `ping` | none | `{}` |
| `pair.request` | `label` (1 to 64 printable bytes) | event `pair.pending {code, expires_in}`, then `{credential}` once the operator approves |
| `sessions.list` | none | `{sessions: [{name, created, agent, rights}]}`, at most 256 rows |
| `sessions.project` | `session: {name, created}` | `{row}` containing one authoritative, allowlisted session row (at most 8 KiB) for the exact incarnation |
| `uploads.begin` | `session`, `approval`, `name`, `size` | `{offset: 0}` after opening a private staging file |
| `uploads.part` | `session`, `offset`, `data` | `{offset}` with the next byte position |
| `uploads.commit` | `session` | `{path}` after publishing the complete file |
| `documents.describe` | `session`, `approval`, `target`, `bases` | `{url, ext}` with a signed, single-file local view URL |
| `documents.read` | `session: {name, created}`, `approval`, `capability`, `target`, `offset` | `{data, total, revision}` for one chunk of an existing signed file link |
| `output.open` | `session: {name, created}`, `replay`: `"snapshot"` or `"none"` | with the `output.admitted` feature, event `output.admitted {session, replay}` once admitted; events `output.data {seq, replay, data}`, then `{reason: "ended" \| "cancelled"}` or an error |
| `cancel` | `target`: the `req` of a stream | `{}`, after the stream's final frame |

A row of `sessions.list` holds the incarnation (`name` and `created`), the agent kind (`agent`, or
`null`) and the client's rights. It holds nothing else of the session: no title, working directory,
command line, process id or last message.

`sessions.project` is disabled unless the server is started with an explicitly configured
`MESH_RUNNER_LOCAL_CLIENT_ID`. That paired client is limited by default to this operation and `ping`; it
must hold exactly the `list` right on the requested incarnation, without `output` or `replay`.
The server checks the current host listing and grant again before writing the row. A failed
producer read returns `unavailable`; an incarnation outside the grant or current listing is
refused. The projected row contains only `kind`, `id`, `name`, `created`, and supported optional
`ready`, `label`, and `known_agent` fields. It contains no terminal input capability under a
read-only grant. This operation does not carry any global listing fields.

### Experimental local document reads

The local bridge disables document reads unless `MESH_RUNNER_DOCUMENT_CLIENT_ID` matches
the configured projection client and `MESH_RUNNER_DOCUMENT_APPROVAL` matches the digest
of the approved browser envelope. The envelope binds account, runner, registration and
browser. Its digest identifies a grant and cannot authenticate a client by itself.
The runner checks the current approval before reading and after each chunk, including
the last. Any change discards the entire response.
Each request requires the same exact session and list-only
grant as projection, checked again before sending the reply.

`documents.describe` takes up to eight base directories. If none are available, relative
paths use the live terminal’s working directory. Targets and bases are each limited to
4096 bytes. Mesh applies its normal view policy and narrows the link to file scope.
The [personal runner](managed-runner-launch.md#reading-documents-on-a-personal-runner)
keeps that URL local and maps it to a reference for the current selection.

`documents.read` requires the unexpired file capability and matching absolute target.
Directory links are excluded. The link proves access to a file independently of the
session grant. It does not establish which session issued it.

Start at byte offset zero and advance in 32 KiB steps. The server returns base64 data,
the total file size in bytes (up to 4 MiB), and an opaque metadata revision. An empty file
has zero total and empty data. Discard the whole result on a read error, unexpected chunk
length, or a change in total or revision. The revision is a consistency check, not a content
digest.

### Personal runner attachments

Uploads require a separate [local grant](managed-runner-launch.md#sending-attachments).
Open one authenticated connection per file. Use the same session name and creation time
throughout. The server checks the live session and its projection grant on each request.
Begin with a filename and a byte count from 1 through 209715200. Send sequential chunks
of at most 8192 bytes using standard padded base64. Wait for the next offset before
sending each chunk. Commit only after the final offset matches the declared size.

The web service chooses the directory and sanitizes the filename using its normal
upload policy. Closing the socket before commit discards staging. If the commit reply
is lost, the file may already exist. Check the destination before sending it again.

### Features

A client turns on an addition to version 1 by naming it in the `features` of its `hello`. The server
answers with the names it knows among them, in a `features` list of its reply, and ignores the
others; a `hello` without `features` gets a reply without it, so a client written before the field
existed reads the same frames as before. The one feature is `output.admitted` (see
[Output streams](#output-streams)).

A server older than the field refuses a `hello` that names `features` with `bad_request`; the
connection then still waits for its `hello`, and the client can send it again without `features`,
before the 5 s bound, and do without the additions.

### Pairing

A client without a credential sends `pair.request`. The server keeps at most 4 requests waiting,
each for 120 s, and shows each in the page with an 8-character code, the label, and what it knows
of the requesting process: its id and command name, and, when one of its ancestors is the process
the PTY host started for a live session, that session (read from `/proc` on Linux; informative
only, a same-user process can arrange its ancestry). The client shows the same code
(`pair.pending`) so the operator can match them. On approval the final frame carries the credential: a client id and a 256-bit secret
(43 characters of unpadded base64url), sent once; the server stores only a hash of the secret. A
refusal ends the request with `pair_refused`, an expiry with `pair_expired`.

A paired client presents its credential in `hello` on every later connection, including after a
restart of the web server.

In the page, the operator:

1. opens **Local clients** in the top bar (on a phone, under **Actions**); the button counts the
   waiting requests;
2. reads the request: the name the program gave itself, in quotes; the code; and, marked
   "Hint, not verified", the process and the session it was probably started from;
3. checks that the program shows the same code, then chooses **Approve** or **Refuse**;
4. under **Paired clients**, picks a running session for the new client, ticks what it may read
   (the list, the output from now on, the history) and saves.

The label and the hint are what a program says about itself or what its ancestors suggest: neither
proves where the request comes from. The code does, as long as the operator compares it with what
the program shows.

### Output streams

`output.open` delivers the bytes the terminal writes, in `output.data` events:

- `data` holds 1 to 32 KiB of raw bytes, in base64;
- `seq` starts at 0 for each stream and grows by one, without gaps;
- with `"replay": "snapshot"` (which needs the `replay` right), the retained history comes first,
  in events with `"replay": true`;
  live output follows with `"replay": false`. Nothing is dropped or truncated: a stream either
  delivers every byte in order or ends with an error;
- the stream ends with one final frame, as in the table below.

Without more, a client cannot tell a stream that was admitted from one still waiting for the PTY
host while the terminal writes nothing, and must not read an authorization into that silence. A
client that enabled the `output.admitted` feature receives, once the stream is admitted, one event
before any `output.data`:

```json
{"v": 1, "req": 2, "event": "output.admitted", "session": {"name": "alpha", "created": 1764950400.25}, "replay": true}
```

`session` is the incarnation the stream reads, and `replay` says whether the history was granted
(`"replay": "snapshot"` with the `replay` right): `true` even when the host retains no history and
no replay data frame follows. A refused `output.open` ends with its error frame and is never
followed by `output.admitted`. A `cancel` or a revocation that comes before the admission ends the
request with its final frame and no `output.admitted`; a stop of the web server then sends no
`output.admitted` either, and may close the connection without the request's final frame. The
event is written under the same check as a data frame, so a request whose end was decided first
never gets it. After
`output.admitted`, the stream goes on and ends as below.

| Final frame | When | Output still waiting |
|---|---|---|
| `{ok: true, reason: "ended"}` | The incarnation exited. | Delivered first. |
| `{ok: true, reason: "cancelled"}` | The client sent `cancel` naming the stream. | Dropped. |
| error `revoked` | The operator removed `output` (or `replay` while the history is being sent), revoked the client, or logged out every device. | Dropped. |
| error `slow_consumer` | The stream's pending output passed its bound ([Bounds](#bounds)). | Dropped. |
| error `unavailable` | The PTY host is gone, or the extension was disabled. | Dropped. |
| error `shutting_down` | The web server is stopping. | Dropped. |

A revocation, a `cancel` or a stop that comes while an ended stream still sends its output replaces
`ended`, and the rest of that output is dropped. A client that wants the output again opens a new
stream, with `"replay": "snapshot"` when it holds the `replay` right.

The server reads the host's output as it comes and never waits for the client on live output: a
stream whose pending output passes its bound ends with `slow_consumer` (see [Bounds](#bounds)). The
replay, which the host sends whole and which its replay buffer bounds, waits for the client
instead, and is never cut. The PTY host ending the stream without an exit means one of three
things, told apart by its list of sessions: the incarnation is gone (a new incarnation of the
session began, or it failed): `ended`; the host is gone: `unavailable`; the incarnation is still
live: the host cut this stream because its own queue for it overflowed: `slow_consumer`.

`cancel` ends the stream named by `target` with `cancelled`, then answers `{}`. A stream is open
from its `output.open` on, while the server still waits for the PTY host: a `cancel` that comes then
ends the request with `cancelled` and no data frame, and the server stops observing the session; the
`{}` follows that final frame, and no frame of the stream comes after it, even if the host answers
later. A `target` that names no open stream of this connection, never seen or already ended, is
answered `{}` at once. An `output.open` whose `req` already names an open stream of the connection
is refused with `bad_request`.

## Permissions

A grant is given by the operator, in the page, to one paired client for one **incarnation** of a
session: its name and its `created` time. There are no patterns and no wildcards, and a grant never
carries to a later incarnation of the same name: a session that is restarted, or whose agent is
replaced, must be granted again.

| Right | Allows |
|---|---|
| `list` | The incarnation appears in `sessions.list`. |
| `output` | `output.open` on it with `"replay": "none"`: live output only. Requires `list`. |
| `replay` | `output.open` with `"replay": "snapshot"`: the history the PTY host retains for this incarnation (at most its replay buffer) before live output. Requires `output`. |

The history is a right of its own because it holds what the terminal showed before the grant:
`output` alone never gives it.

The server checks the grant when the request arrives, when the stream is admitted (after the PTY
host answered), and right before it writes each chunk, with nothing in between. Revoking a grant,
removing `output`, unpairing the client or a logout of every device ends its streams with
`revoked` before the change is acknowledged: no data frame of that stream is begun after the
acknowledgement, and the output still waiting in the server is dropped (a frame the server was
already writing is completed, then the final frame follows it). This holds for a stream whose
incarnation already ended and left the list while its output was still being sent: revoking that
incarnation ends it with `revoked` too. Removing `replay` ends, before the change is
acknowledged, a stream that has not sent all of its history (the part the PTY host has not passed
on yet included); it stays ended if its incarnation then leaves the list. One that has sent its
history goes on. Granting `replay` or the same rights again does not revive an ended stream.

`not_found` answers both "no such incarnation" and "not granted to list": a client cannot learn of
a session it may not list. `forbidden` answers an `output.open` on an incarnation the client may
list but not read, and a snapshot asked without `replay`.

Read access grants nothing else: there is no operation that sends input, resizes, or acts on a
session, whatever the rights.

## Errors

| Code | Meaning |
|---|---|
| `bad_request` | Not a JSON object, a missing or malformed field, a line over 16 KiB. |
| `unsupported_version` | A frame with a `v` above 1, or a `hello` whose `versions` lack 1. |
| `unknown_op` | An operation outside the set above, including any attempt to write or resize. |
| `too_large` | A response that would exceed 128 KiB. |
| `internal` | The server failed; the message names no local path. |
| `unauthenticated` | No `hello` yet, or a wrong credential. |
| `not_paired` | The operation needs a paired client. |
| `not_found` | No such incarnation, or one the client may not list. |
| `forbidden` | The client may list the incarnation, not read its output (or its history). |
| `revoked` | A grant the stream relied on was withdrawn. |
| `slow_consumer` | The client did not read its stream fast enough. |
| `limit` | A count bound below was reached. |
| `pair_refused`, `pair_expired` | The pairing request was refused, or not answered in time. |
| `unavailable` | The extension was disabled, the PTY host is gone, or the owner's sign-in cannot be read for now (retry). |
| `shutting_down` | The web server is stopping. |
| `timeout` | No `hello` within 5 s. |

## Bounds

| Bound | Value |
|---|---|
| Request line / response line | 16 KiB / 128 KiB |
| Bytes in one `output.data` | 32 KiB |
| Streams | 4 per connection, 8 per client |
| Connections | 4 per client, 16 in all, 4 not yet paired |
| Requests in progress | 8 per connection |
| Rows in `sessions.list` | 256 |
| Pending output | 1 MiB per stream, 4 MiB per connection |
| Writer stall | 10 s without progress |
| Last frames on a stop | 3 s |
| Paired clients / grants per client | 16 / 64 |
| Pairing requests waiting / their lifetime | 4 / 120 s |

A stream whose pending output passes its bound ends with `slow_consumer`; other streams and the
terminal itself are never slowed down by it. A burst of output larger than the bound, faster than
the client reads it, ends the stream the same way. Pending output is counted in raw bytes, before
base64. Control frames are never queued behind pending output: a reply or a final frame waits at
most for the frames being written. A client recovers by opening a new stream with
`"replay": "snapshot"`. A connection on which no write makes progress for 10 s is closed, without
a final frame; its last line may then be incomplete, and a client discards it.

## Lifecycle

- The incarnation exits: its streams end with `ended`, and it leaves `sessions.list`.
- The client disconnects: its streams, and the PTY host's observers behind them, are released
  within one second.
- The web server stops: open requests and streams end with `shutting_down`, the output still
  waiting is dropped, and the socket is removed. The server waits up to 3 s for these last frames
  (and a frame it was already writing) to be written: a client that reads within that time receives
  each of them whole, and its connection is then closed between two lines. A connection whose
  client does not read within those 3 s is closed at that point, without its final frames; its
  last line may then be incomplete, and a client discards it.
- The web server restarts: the client reconnects and presents its credential.
- The PTY host is gone, or the extension is disabled: `unavailable`.
- A revocation, an unpairing or a logout of every device: `revoked`; for the last two, the
  connection is then closed.

## The operator's routes

The page's side is four routes of `mesh-web` that `server.py` never had. They take the login
cookie only: the master token and session tokens are refused (401). A `POST` must also come from
the page's own origin and carry a JSON body of at most 16 KiB.

| Route | Body | Answer |
|---|---|---|
| `GET /api/local-clients` | none | `{enabled: false}`, or `{enabled: true, pending: [{code, label, process, session, expires_in}], observed: [{session, clients}], clients: [{client_id, label, paired_at, grants: [{session, rights}]}]}`. A request's `session` is the live incarnation found among its program's ancestors, or `null`; `process` and `session` are read from `/proc`, which another program of the same user can fake, so the page shows them as an unverified hint, apart from the label. `observed` lists each incarnation an output stream reads now, by name then `created`, with the number of distinct clients reading it; a stream whose end is decided (a revocation already acknowledged included) is not counted |
| `POST /api/local-clients/pairing` | `{code, approve}` | `{ok: true}` once the credential is written to the requester; 404 when no request waits with that code, or when its requester has gone (no client is kept); 503 while the sign-in cannot be read |
| `POST /api/local-clients/grant` | `{client_id, session: {name, created}, rights}` | `{ok: true}`; `rights: []` removes the grant; 404 for an unknown client or an incarnation that is not live |
| `POST /api/local-clients/unpair` | `{client_id}` | `{ok: true}`; the client's streams end with `revoked`, then its connections are closed |

Without the extension, each `POST` answers 404. No answer ever holds a secret or its hash.

The page reads `GET /api/local-clients` with the refresh of the session list, at most every 1.5 s
(every 30 s while the answer is `enabled: false`, every 5 minutes when the route is refused or
absent), and each second while its **Local clients** panel is open. The panel and its button are shown only while the
answer says `enabled: true`. The panel lists the waiting requests (code, label, process, session)
with **Approve** and **Refuse**, and the paired clients with their grants, a form to grant a live
incarnation (its boxes keep `replay` ⇒ `output` ⇒ `list`; with `replay`, it says that the history
the host retains is included) and **Revoke** (`unpair`). A session listed in `observed` shows an
eye and the count, with an accessible label, in the session list and in its pane's header.

### Where clients are kept

Paired clients and their grants are kept in `local-clients.json` in the configuration directory
(`~/.config/session-mesh` by default), mode `0600`, and survive a restart of the web server. The
file holds the SHA-256 of each client's secret, never the secret. It also holds a hash of the
login cookie's value: after a logout of every device (`mesh-logout-all` or the page's "All
devices…") or a replacement of the master token, that hash no longer matches, and the web server
forgets every paired client, at once while it runs or at its next start. A logout of every device
made from the page forgets them, and ends their streams with `revoked`, before it answers, even
when the cookie generation cannot be read at that moment. A read of the cookie generation that fails (a permission, too many open files) is not a logout: the clients are kept, and a credential or a pairing request is answered `unavailable` until a read succeeds; if the generation moved meanwhile, that read forgets them.
After a `mesh-logout-all` run outside mesh-web, streams already open keep running for as long as the sign-in state stays unreadable, and end about 1 s after it becomes readable again (the web server checks once a second); a logout of every device through the web route closes them at once even when the read fails. Grants of incarnations
that have ended are dropped the next time the PTY host's list is read. A grant removed or a client
unpaired is written, and the directory flushed, before the route answers, so it stays removed
after a restart or a power loss. A grant the policy refuses (a right without the one it needs, past
64 per client) is dropped when the file is read, so the page never shows a grant that is not
enforced. A file that is
not a regular `0600` file of the user, or does not parse, is renamed `local-clients.json.rejected`
and the web server starts with no paired client.

## The PTY host `observe` operation

Output streams are served from a read-only operation of the PTY host, which the extension server
uses on the client's behalf: one host connection per stream. It adds no authority: it is served on
the same socket as `attach` (`ptyhost.sock`), to the same peers, and `attach`, which needs only a
session name, already gives a connection the same output, with input besides.

A connection sends one C frame
`{"op": "observe", "name": N, "created": T, "replay": "snapshot" | "none"}`, with exactly these
keys. The host refuses with `{"ok": false, "outcome": "denied"}` and closes, unless `name` and
`created` match a live incarnation that is not exiting, being killed, or having its agent stopped.
Otherwise it answers `{"ok": true, "created": T, "replay_bytes": n}`, then, when `n` is above 0,
the replay as one D frame of `n` bytes, then live output as D frames, and X with the exit code
when the incarnation exits. The replay and the live stream hold the output the host has read from
the session's terminal since this incarnation began, that is since the `stop_agent_if` that
started it, whatever process wrote it; the replay holds nothing the host read before that point.
This is not a guarantee that no output of the previous agent appears: a process the previous
agent left behind that still holds the terminal (a child that started its own session with
`setsid`, for instance) can keep writing to it, and that output reaches the observers of the new
incarnation. `attach` is unchanged and still replays the whole retained terminal.

An observer is not an attachment: it is not counted in `attached`, takes no input lease, never
owns or watches the terminal size, and never makes `switch_input_acquire` refuse. It has its own
8 MiB output queue; when that overflows, only this observer is closed. It sends nothing: any byte
it writes, or the end of its stream, closes it, and nothing it writes reaches the terminal. When
`stop_agent_if` moves the session to a new incarnation, its observers are closed without X.

## Conformance examples

[local-extension/vectors-v1.jsonl](local-extension/vectors-v1.jsonl) holds sixteen examples, one per
line. Each is `{id, title, generated, steps}`; a step is either a frame
(`{"from": "client" | "server", "frame": {...}}`) or an event outside the protocol
(`{"from": "host" | "operator" | "client", "action": "..."}`), such as a revocation in the page.

`generated` lists the values the server makes up and a client must not expect literally: the
credential, the pairing code, `created` times and the terminal bytes. The examples cover listing
only granted incarnations, `not_found` and `forbidden`, a snapshot refused without `replay`,
refused input, malformed fields, stream ordering and cancellation, revocation during a stream, a
slow consumer, the end of a session, a
version mismatch, pairing (approved, refused and expired), a restart after which a new
incarnation of a granted name is not listed, and, with the `output.admitted` feature, the admission
of a stream whose terminal writes nothing, refusals without it, the history granted, and a cancel
that comes while the PTY host does not answer.

### Checking a listener against the examples

[tools/local-extension-conformance.ts](../tools/local-extension-conformance.ts) is a conformance
client in TypeScript. It plays each example on the extension socket: it sends the client's frames
as written in the file (a number such as `9007199254740993` keeps its digits), compares every
frame the server sends with the example's, and hands the steps outside the protocol (sessions to
start, the operator's answers, a session's exit, a restart) to a driver. Values listed in
`generated` are checked for their form, not their content; everything else, error messages
included, must be equal. On a connection whose `hello` reply enabled `output.admitted`, a data frame
of a stream that comes before its `output.admitted` fails the example. A step it does not know
fails the example.

`tests/local-extension-conformance.test.ts` is the driver for `mesh-web` in front of the native
PTY host: each example runs in its own temporary home and runtime directory, on a free port, and
the sessions record any input or size change they receive, so the "no input, no resize" step is
observed. The pairing example waits out the real 120 s expiry; the PTY host is held with `SIGSTOP`
(and continued with `SIGCONT`) where an example says it stops answering. To run it from a checkout, after
building the OCaml programs (`scripts/bootstrap.sh`):

```sh
MESH_PTYHOST_CMD=$PWD/ocaml/_build/default/bin/mesh_ptyhost_main.exe \
  node --experimental-strip-types --test tests/local-extension-conformance.test.ts
```

Another listener is checked by writing a driver for it: the `Driver` interface in the client lists
what it must do.
