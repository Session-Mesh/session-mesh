# Session Mesh OCaml tools

This directory is the opam package `session_mesh`. It builds the following local programs for the release bundles and native release assets.
The project-tracking commands `work-mcp`, `work-read` and `work-write` have their own sections.

| Program | What it is | Used by |
|---|---|---|
| `mesh-ptyhost` | The PTY host, the only one: the Unix-socket protocol that `ptyhost.py` (the Python client module of the web server) speaks, implemented with Eio, plus a `processes` operation that serves process facts (process table, argv, working directory, terminal) to its local clients where they cannot read `/proc` themselves (macOS). | `./install.sh` finds it on `PATH` or in the opam switch, or takes `--ptyhost PATH` ([Native PTY host](../docs/install.md#native-pty-host)). |
| `mesh-board-mcp` | The stdio MCP server for the whiteboard, demos, agent mail, session requests and the agent guide. | The web server, which finds it in the opam switch named by `MESH_OPAM_SWITCH` (`agentmcp.py`). |
| `mesh-platform` | A diagnostic CLI that prints, as JSON, what the `mesh_platform` library sees on this system: capabilities, runtime directory, process table, one process or its command line, and whether a Linux-only feature is available. | Tests and manual checks. |
| `mesh-read` | A stdio MCP server with 2 tools, `list_sessions` and `read_transcript`, that reads local Claude and Codex transcripts under `$HOME/.claude/projects` and `$HOME/.codex/sessions`. | Not wired by the web server; an agent configuration can add it. |
| `mesh-history` | The History index: a SQLite database (FTS5 full-text search) driven over stdin/stdout in JSON lines. | The web server (`history.py`), which feeds it the parsed conversations and reads listings and searches from it; without the program it keeps the JSON cache and ripgrep. |
| `mesh-logout-all` | The command that signs every browser out: it asks the local mesh, with the master token, to raise the cookie generation, and raises it in `cookie-generation` itself when no mesh answers. | The user, through `~/.local/bin/mesh-logout-all`, which `./install.sh` links to the release's program (bundle or native programs) or, for a source install, to the opam switch's. It replaces the Python script `bin/mesh-logout-all`. |
| `mesh-open` | Opens a local file in a panel. It uses the session token when supplied and checks for a session shell in its ancestry before it will read the master token. | Users and agents, through the release executable or the opam switch. |
| `mesh-event` | The agent hook relay: translates one Claude, Codex, Gemini, Antigravity, Copilot or Vibe hook into a bounded event for `POST /api/event`; never fails the agent. | The agents' hooks, through the path the launch code names. Not shipped yet: the Python script `bin/mesh-event` is (see "Libraries: the command-line clients"). |
| `mesh-rename` | Renames a mesh session or files it in a folder, through `POST /api/organize` with the master token. | Users and agents, in a session. Not shipped yet: `bin/mesh-rename` is. |
| `mesh-attach` | Opens, joins or lists mesh sessions from any local terminal. | Users. Not shipped yet: `bin/mesh-attach` is. |
| `mesh-profile` | Manages backend account profiles and migrates existing aliases. | The web server and users running `mesh-profile migrate`. |
| `mesh-claude-wake` | Answers one JSON request on standard input: whether Claude will deliver Mesh's wake line without asking (`delivers`), the launch command with or without the messaging socket (`launch`), `clear-socket`, `socket-path`, and the capability, entry-argument and shell-command questions of `agentcap.py`. | Tests only for now: the Python modules `claudepolicy.py`, `claudewake.py` and `agentcap.py` still serve the web server (see [Library: claude_wake](#library-claude_wake)). |

## Library: front_listing (the native listing producer)

`front_listing/` (`mesh_front_listing`) is the producer of the state hub's session list (`Front_state.PRODUCER`):
what `server.py`'s round does to build `GET /api/sessions` (`produce_round`: `_listing`, `_list_sessions`,
`_record_listing`, and the I/O of `SessionsState._members`). `Listing_host` reads the PTY host's list with the
host's identity (peer credentials of the socket, `ptyhost.host_identity`); `Listing_describe` reads the process
table and describes each session and each external terminal with `mesh_agent_discover`
(`mesh_sessions/discover/`), a port of `discover.describe` as Python performs it on Linux for every agent kind
(Claude, Codex, Pi, OpenCode, Gemini, Antigravity, Copilot, Vibe): the same files, the same SQL on OpenCode's store,
the rollout header cache `codex-rollout-meta.json` in Python's layout, the fields in Python's order. It does not
use the `mesh-sessions` adapters, whose differences from `discover.py` are documented in
[docs/sessions-protocol.md](../docs/sessions-protocol.md). `Listing_routes` is `_apply_opencode_routes` and
`_apply_history_identity` (`history.newest_for` is a provider: the History index is another cluster's).
`Listing_files` reads and writes the organisation (`mesh.json`, BSD `flock`), the recovery snapshot and the identity
registry (both as `json.dumps(indent=1)` writes them, with the hook claims of `POST /api/event`), the
witnessed-stop ledger and the conversation names; `Listing_observability` is `observability.py`;
`Listing_producer` runs a round in Python's order and signs the portfolio diff selectors with the hub's key.

Differences from `discover.py`, none of which the differential tests reach: JSON is decoded by the shared decoder
(`Mesh_jsonl_value`: an escaped lone surrogate reads as U+FFFD, a byte order mark or UTF-16 text is refused, as
`ocaml/discover`); a transcript, rollout or metadata path that is a FIFO or a device is not opened (Python opens it
and may block the listing); two rollouts written at the same instant are taken in directory order, where Python
takes the order of a `set`, which changes from one run to the next; a path that is not UTF-8 loses its invalid bytes
in `cwd`; an exception Python lets escape `describe` (a rollout removed between its listing and its `getmtime`, a
conversation id that is not text compared as text) fails the round. The identity registry is written only when its
content changes (Python rewrites the same content after each listing).

`mesh-web` runs it with its default composition (`Front_composition.mesh_web`), with `server.py` behind it under
`MESH_FRONT_OWNS_STATE=1`, which then runs no round of its own; a front without that composition does not run it,
since its round would write the files `server.py`'s own round writes. The test server `web/test/front_listing_web.exe` (`Front_main.run ~native_listing:true`) runs it
with both routes native and no `server.py`, and `tests/web-front-listing-differential.test.ts` compares it with
`server.py` byte for byte, in its own PID namespace. The same test server answers
`GET /api/portfolio/diff/{selector}` (`web/portfolio_diff_route.ml`) on the store the round mints its selectors
with, and `tests/web-front-portfolio-diff-differential.test.ts` compares it with `server.py`, both servers running
from one scratch install root with fake Git observers. Python removed at: final cutover.

## Library: worklog

`worklog/` is a library only (`session_mesh.worklog`, no program yet): it reads and writes a
plain-file project-tracking repository in the data format of the `wl` worklog tool, so that files
written by either coexist. See [docs/worklog-format.md](../docs/worklog-format.md). Its tests run
with `dune runtest worklog` and use a fictional fixture in `worklog/test/fixture` and a repository written by `wl` itself, with its
outputs, in `worklog/test/golden`. Two C functions (`flock_stubs.c`) take the same BSD `flock(2)`
lock as `wl` and read the monotonic clock.

## Library: identity

`identity/` is a library only (`mesh_identity`, no program): the schema of the session identity
registry `session-identities.json`, its merge and conflict rules, and its store (fcntl lock, atomic
replacement, a private regular file of bounded size, a newer version left untouched). The web server
implements the same rules in `respawn.py` and writes the file today; this library is for the session
listing program. Nothing in it knows an agent: each agent's id format is passed in. Its tests run
with `dune runtest identity`; the vectors in `identity/test/vectors` are also run through
`respawn.py` by `tests/identity-registry.test.ts`, so the two implementations cannot drift apart.
See [Restoring sessions](../docs/operations.md#restoring-sessions-after-a-pty-host-restart).

## Libraries: websocket

`websocket/` holds the terminal WebSocket of the OCaml web server (not wired yet: `server.py`
still serves `/ws/<name>`). Four libraries, no program:

| Library | What it is |
|---|---|
| `mesh_websocket` | RFC 6455 for a server: an incremental frame decoder (`Ws_frame`), the opening handshake (`Ws_handshake`), close codes (`Ws_close`), UTF-8 validation that fails at the first invalid byte (`Ws_utf8`), and one connection under Eio (`Ws_conn`): a single writer fiber that appends whole frames, bounded queues, aiohttp's heartbeat, the closing handshake with a timeout. |
| `mesh_websocket_http` | `Ws_http.run`: an HTTP/1.1 server loop on cohttp's request parser with a handle on each TCP connection, so a WebSocket ends its own connection: strict request framing (a body the handler does not read is skipped, never parsed as a request), aiohttp's head bounds, head and keep-alive timeouts and a connection cap; the 101 response. Optional, like cohttp-eio. |
| `mesh_terminal_ws` | `ws_term`'s protocol without input or output: the query (`Term_query`, read as yarl reads it), the negotiation and its 400 texts (`Term_negotiation`), the PTY host attachment (`Term_attach`), the translation of frames in both directions (`Term_relay`), the JSON bounds and closed-schema helpers over the shared `Mesh_jsonl_value.decode` (`Term_json`). |
| `mesh_terminal_session` | `Term_session`: the session as a sealed state machine from the attachment to the relay, over any PTY host transport. |

No extension is negotiated: aiohttp's permessage-deflate is not ported.

Tests: `dune runtest websocket` (codec properties and every refusal, a connection over loopback
sockets, protocol vectors). `tests/ws-terminal-differential.test.ts` runs the same scenarios
against `server.py` and the test program `websocket/test/term_relay_server.exe`, with one scripted
PTY host, and compares what the browser and the host receive. `websocket/test/run-autobahn.sh` runs
the Autobahn|Testsuite fuzzing client against `websocket/test/ws_echo.exe` (docker by default).

Where the port refuses what `server.py` accepts (a browser message or host frame is then dropped,
never acted on differently): JSON nested deeper than 32 or longer than 256 KiB (the rest of the JSON policy is the shared
`Mesh_jsonl_value.decode`'s); a resize whose dimensions are not JSON integers (floats, booleans and numeric
strings: Python's `int()` takes them); `true` where Python compares it equal to 1 (an
acknowledged-input receipt's `created`); a `created` query value written with non-ASCII digits or
blanks; a `Sec-WebSocket-Version` other than 13 (aiohttp also takes 7 and 8); a
`Sec-WebSocket-Key` that is not canonical base64; a repeated `Upgrade` or `Sec-WebSocket-Key`
header; a frame length not in its shortest encoding. A 64-bit frame length with its most significant
bit set is refused with 1002 (RFC 6455, section 5.2), where aiohttp answers 1009.

The HTTP loop (`Ws_http`) answers as aiohttp 3.14 (its C parser) does on malformed request lines,
heads, chunked bodies and trailers (400, then the end of the connection, before any handler, for
what is found in the first 1 MiB + 1 byte of the body, read before the handler runs; a chunked body
malformed beyond them is found by the handler's read, then 400 whatever it answers, or, when the
handler ignores the body, after its response, which then ends the connection), answers `Expect` as
aiohttp does (100 Continue or 417, after which the body is not read before the answer), and gives
handlers `Ws_http.Body.read`, bounded at 1 MiB by default (413 beyond, as aiohttp's
`client_max_size`) and by the body's deadline, 30 s after its head. A response is framed by its
length alone, without the length and the body for 1xx, 204 and 304 (as aiohttp), and a response
with `Connection: close` ends the connection. A server may instead stream the body of chosen
requests (`Ws_http.Streamed`, the front's proxied routes): the handler runs once the head is read
and takes the body piece by piece (`Body.read_piece`), each piece due within 30 s and the whole
bounded by the mode's maximum. Stricter: a head not complete 30 s
after the accept, or a body not complete 30 s after its head, ends the connection (aiohttp has
neither timeout; both end an idle keep-alive connection after 75 s); at most 256 connections are
served at a time (the others wait); an unread body larger than its first 1 MiB + 1 byte and 1 MiB
more (1 MiB after a 417) ends the connection after the answer (aiohttp reads it for up to 10 s); an
upgrade (101) is never written while the request's body is not read to its end (400 and the end of
the connection instead), and a body read to its end is not passed to the WebSocket (aiohttp 3.14
writes the 101 and reads every byte after the head, a body included, as WebSocket frames); a field name is at most 1024 bytes; a trailer line
is at most 8190 bytes and the head's and the trailers' fields at most 128 together (aiohttp:
slightly more); `CONNECT` is refused (aiohttp answers 404, or never for some targets); more than
64 bytes of empty lines before a request, two spaces after the method, an empty coding in
`Transfer-Encoding`, or a target starting with `*` other than `*` itself are refused. Not
emulated: aiohttp refuses with 400 a whole read in which a later pipelined request is malformed or
follows a request that is not keep-alive, and serves the first request when the same bytes come in
two reads; the OCaml loop serves the first request and never parses the bytes after a request
that is not keep-alive. Trailer fields are checked and ignored: aiohttp applies them to the next
request on the connection (an `Expect: foo` trailer gets that request a 417).
## Library: server_auth

`server_auth/` is a library only (`mesh_server_auth`, no program yet). It holds the authentication of
the future OCaml front server and its route table, ported from `server.py`'s `auth_mw`,
`sessionauth.py`, `sessiontoken.py`, `cookiegen.py` and the `/view` capability MAC of `view.py`:

- **Requests typed by what they proved.** `Auth.request` is indexed by `unauthenticated`, `owner`,
  `browser_owner` or `agent`. Only the admission and the guard build these values.
- **Owner signature.** `Auth.OWNER_AUTHORITY` is what the server needs from whatever proves the
  owner: proving a request, signing a browser in and revoking every browser login.
  `Legacy_owner` implements it with the master token and the cookie generation.
- **Route table.** `Route_registry` lists every route, in `make_app` order, with its method, pattern
  and auth class.
- **Dispatch.** `Dispatch` binds handlers typed by their route's class. It refuses a table that
  leaves a route unbound.
- **Refusals.** `Refusal` is the single type for refusals, and the single place where they become
  responses.

Tests: `dune runtest server_auth`. `test/python-auth-vectors.tsv` holds values computed by the
Python modules and by the real `auth_mw` behind an aiohttp server. `test/python-routes.txt` holds
`server.py`'s route table with each route's class. Both are generated outside the repository, and
the test checks the OCaml against them. `test/header_limit_test.ml` shows that
`Cohttp_eio.Server.run` does not bound the size of a request's header block.

## Library: agent_mail

`agent_mail/` is a library only (`mesh_agent_mail`), the port of `agentmail.py` (the durable inboxes, owner consent, wake generations), `agentwake.py` (the wake dispatcher and the Codex `queue` wake state) and the pure core of `piwake.py` (the Pi wake connections). It starts no process and opens no socket: the PTY notifier, the process runner and the clocks are arguments. Its types (`Hex32`, `Name`, `Stamp`, `Identity`, `Text`) are built only by checking constructors, and the operations are split by authority (`Agent`, `Owner`, `Dispatch`, `Maintenance`).

The state is `agent-mail.json` (version 4, same file and same BSD `flock` as Python). Python removed at: G4 cutover. Behind `mesh-web` (`MESH_FRONT_OWNS_STATE=1`) the front is the only writer: it answers every mail route and runs the wake dispatcher, and `server.py` runs neither; a `server.py` on its own, or behind a front without the composition, is the only writer. At the cutover `agentmail.py`, `agentwake.py` and `piwake.py` are deleted in the same change (never both writing). Its tests run with `dune runtest agent_mail`; the vectors in `agent_mail/test/vectors` are also run through the Python modules by `tests/agent-mail-vectors.test.ts`, which records their results (`UPDATE_VECTORS=1`).

## Generic libraries

`generic/` holds small libraries that know nothing of sessions or agents. They have no program
and no caller yet; the session listing program is meant to be built on them. Each module has an
`.mli`, and the tests are in `generic/test` (`dune runtest generic`).

| Library | What it is |
|---|---|
| `mesh_lru` | A map bounded by entry count and optionally by a caller-measured weight, evicting the least recently used entry; O(1) operations. |
| `mesh_priority` | A keyed work queue without duplicates: bumped items first, then a leading list in its order, then the caller's own ordered tiers, by rank within a tier. The session listing is expected to name its tiers (focused, pinned, recent, visible, the rest) in its own module. |
| `mesh_deadline_pool` | Items run under Eio with bounded concurrency and a deadline each, ending `Ready`, `Slow` or `Failed`; blocking calls in abandonable system threads, with a bound on threads; a no-progress watchdog for rounds. |
| `mesh_jsonl` | Bounded JSON lines: a line splitter that never holds more than the line bound, and a decoder that checks length and nesting depth before parsing, refuses comments and raw control characters in strings, rejects or strips invalid UTF-8, and keeps the last value of a duplicated key, as Python does. Its encoder never raises and only writes strict JSON in UTF-8. |
| `mesh_safe_file` | Opening a file written by another program without following a link or blocking on a FIFO (`lstat`, `O_NONBLOCK`, then `fstat` of the same file), and positioned reads. |
| `mesh_jsonl_tail` | An incremental fold over an append-only JSON-lines file: reads only appended bytes, waits for a partial last line, starts again on truncation, inode change or changed bytes before the cursor, and bounds each call's reads. It ports the History index's Python reader. |
| `mesh_jsonl_rpc` | A JSON-lines request protocol over Eio flows, with the frames of `mesh-history` (`req` echo, `ok`, `error.code`), a version on every frame, streamed events, and lines bounded in both directions. |

**Independence rule.** A generic library depends only on other generic libraries and on `unix`,
`threads.posix`, `yojson`, `eio` and `cstruct`. `generic/test/generic_guard.ml`, run by
`dune runtest`, reads their dune files with an allow list: one `(library ...)` stanza per
directory with known fields only, `libraries` (including `select` and `re_export`) naming only
allowed packages, no preprocessor, no `rule`, `copy_files` or `include_subdirs`, no nested
directory and no directory it does not list. `test_generic_guard` injects each of these
violations into a temporary copy and checks that the guard refuses it. Adding a generic library,
or an allowed external dependency, means editing its lists on purpose.

### Follow-up: converge the safe-open copies

The same "open a file another program wrote, without following a link or blocking" logic exists
in five places: `worklog/lib/safefs.ml`, `lib/mesh_update_report.ml`, `lib/mesh_read.ml`,
`lib/mesh_agent_resume_preset.ml` and `generic/safe_file` (`Mesh_safe_file`). The next slice
moves `mesh_read`'s `with_regular_contents` onto `Mesh_safe_file.open_regular`. It currently calls
`lstat` and then `open_in_bin` without `O_NONBLOCK`, so a FIFO swapped in between the two calls
blocks the read. That slice adds a test showing that such a FIFO is answered in under 100 ms.
`mesh_update_report` and `mesh_agent_resume_preset` can then keep their extra owner, permission
and identity checks on top of `open_regular`. `Safefs` stays separate: it belongs to the worklog
library, opens files for writing and checks the path again after opening.

## Library: board_store

`board_store/` (`mesh_board_store`, served by `mesh-history --board-store`) is the whiteboard store
that `board.py` used to implement: one private file `board.json` (versions 1 to 3, the older ones
migrated on first use), compare-and-swap writes bound to a session's `(name, created)`, 20 snapshots
of history, restore, structural diffs without element data, and quarantine of an unreadable file.
Python sends one request per call with the live session list (`board.py`); the wire protocol is in
`board_protocol.mli`. The invariants are carried by types: see the `.mli` files (`Board_ids`
smart constructors, `Board_document`, `Board_state.Live.member`, and the `BACKEND` functor
argument and `Write.t` of `Board_store`). `dune runtest board_store` runs the vectors of the former
Python tests, a model test, the migrations and corruption cases, processes racing for the
compare-and-swap on the real store, and the fixtures of `board_store/negative/` that the type
checker must refuse.

## Library: demo_scene

`demo_scene/` (`mesh_demo_store`) is a library only (no program, no server wiring): the demo scenes
that `demo_scene.py` implements. `Demo_scene` decodes the three scene formats once into a typed value
(closed node kinds, text and size limits); `Demo_render` is the page, content security policy and frame
sandbox of each format; `Demo_state` and `Demo_store` are the compare-and-swap histories of the single
scene and of the named demos over a `BACKEND` (`Demo_file_backend`: private files under one `flock`,
the lock the Python module takes, so the two can run during a rollback); `Demo_call` is what
`_demo_catalog_call` does around the store (the session must be the same incarnation before and after),
the statuses of each error, the small request bodies and the JSON of each answer. It reuses the
identifiers of `board_store` (`Board_ids`, `Board_state.Live`). `dune runtest demo_scene` runs the
shared scene vectors, then the same inputs through the real Python module (`python3 -I` from a scratch
directory) and through the library: every code point against the text rules, floats and strings against
`json.dumps`, 6000 mutated scenes, rendering, and operation sequences and corrupted files, each run by
Python, by the library, and by the two alternately on the same files.

## work-mcp

`work_mcp/` holds the `work_mcp` library and the stdio program `work-mcp`: 19 `work_*` MCP tools
(resume, tasks, projects, products, update, log, blockers, sessions, non-blocking questions, attempts) over
the worklog library. It uses `mcp-kit` like `mesh-board-mcp` but does not talk to the Mesh. It
reads `WL_HOME` (the data repository, created at first use through the library's `init`, never
overwritten), `MESH_SESSION` (the session name) and the agent markers of the environment; it
never reads the session token. `work_answer` relays the owner's answer to a question (unverified,
it needs a session identity); it calls the library function `Work_questions.answer_once`, which
`work-write` calls too, in its owner mode (see below). The web server registers it, as `mesh-work`, with every
agent it starts with `mesh-board` (`agentmcp.py`). See [docs/work-mcp.md](../docs/work-mcp.md); tests: `dune runtest work_mcp`.
By hand: `WL_HOME=/tmp/demo MESH_SESSION=demo ./_build/default/work_mcp/bin/work_mcp_main.exe`.

## mesh-web (front server)

`web/` holds `mesh-web`, the OCaml front server. The installer runs it only in pair mode, which an install
or upgrade never turns on (`install.sh --pair enable`, see
[Pair mode](../docs/operations.md#pair-mode-mesh-web-in-front-of-serverpy)). Run
it as `mesh-web STATIC_DIR` with the same `MESH_PORT`, `MESH_HOST`, `MESH_CONF_DIR` and runtime
directory as `server.py`, and start `server.py` with `MESH_FRONT=1` and `MESH_FRONT_OWNS_STATE=1` (`mesh-web` owns the request store and
the listing's state; without the second, `server.py` owns them, for a front that forwards them). That makes `server.py` listen
on `<runtime dir>/session-mesh/web-<port>.sock` (mode 0600) instead of the TCP port.

For each request, `mesh-web`:

1. Parses it with `Ws_http`.
2. Admits it with `server_auth`, as `auth_mw` and the route table do (`Front_auth`). A refusal
   gets `server.py`'s status, fields and text.
3. Serves what it owns:
   - `/ws/<name>` with the websocket libraries (`Front_terminal`);
   - `/static` as aiohttp's `add_static` and `FileResponse` do (`Static_files`), with the
     Content-Security-Policy of each file;
   - the interface page and the installable-app files, native routes of group G8 (`G8_routes`):
     `GET /` (`index.html` with the client version of `Client_version` and the `?v=` stamps),
     `/sw.js`, `/manifest.webmanifest` and `/favicon.svg` (`FileResponse` with their fields). The
     six `/api/transcribe*` routes stay forwarded: the dictation worker is a child of `server.py`;
   - the native routes (`Route_handler`): a handler typed by its route's auth class, given the
     proof the admission built, so it never sees an unadmitted request. Their requests and replies
     go through `Json_api` (the body read once under the route's own bound, aiohttp's error
     bodies). Group G1 (`G1_routes`): `POST /api/work/v1` (`work_api`), `POST /api/projects/v1`,
     `POST /api/projects/artifacts/v1` and `POST /api/projects/issues/v1` (`project_reads`, with
     the PTY host request of `Host_request`). `GET /api/portfolio/diff/{selector}` is
     answered with the native listing, whose producer signs its selectors. The work programs are
     looked up as `server.py` looks them up, from the directory that holds `STATIC_DIR`.
4. Forwards everything else to `server.py` over the socket (`Reverse_proxy`). Each request uses
   its own backend connection, the request is written again from what was parsed, and the
   response streams in bounded pieces.

With its default composition (`Front_composition.mesh_web`, below), `mesh-web` forwards six routes only: the six
`/api/transcribe*` routes. It answers the sign-in group itself (`GET` and `POST /login`, `POST /api/logout`,
`POST /api/logout-all`, see "Sign-in routes on the front"). `server.py` behind it (`MESH_FRONT_OWNS_STATE=1`) binds
those six alone (`FRONT_FORWARDED_ROUTES`, `_ForwardedOnly`); every other route is `mesh-web`'s, and a request for it
on `server.py`'s socket is a 404. `tests/web-front-cutover-pair.test.ts` checks both against `python-routes.txt`. Where
a section below says a route stays forwarded, it describes a front without that composition: the group test servers,
or `front_forward_web.exe`.

`server.py` checks every forwarded request again. It trusts no header from the front.

Groups G4 and G7a, the routes the front answers (`G4_routes`, `G7a_routes`, with `Py_request` for
what aiohttp's handlers read: the query, `float()`):

- agent mail that only reads: `GET /api/agent-mail/@self/peers`, `GET /api/agent-mail/consent` and
  `GET /api/agent-mail/messages` (`agent_mail`, under the `flock` of `agent-mail.json.lock`). They
  change no entry: as Python's reads do, they only set an unreadable file aside or upgrade a
  legacy one. The entries' only writer stays `server.py`: the other mail routes write it in step with its wake
  dispatcher, prune under its in-process hold or read its in-process wake state, and stay
  forwarded, as do the Pi wake stream and its acknowledgement;
- `GET /api/update/notes`, `GET /api/update/image` (`mesh-platform update-image`) and
  `GET /api/flow/events` (`mesh-history --flow-read`).

On a front without the composition, `GET /api/sessions` and `POST /api/event` stay forwarded: the event state is in `server.py`'s
memory, and its wake dispatcher, push notifier and listing read it. The push routes stay forwarded
too: `webpush.py` guards `push.json` and `vapid.pem` with an in-process lock only, and its notifier
writes `push.json`; they move with the notifier at the final cutover (one owner per state).

Tests:

- `dune runtest web`.
- `tests/web-front-proxy.test.ts` runs the front against a scripted backend.
- These run against the real `server.py`:
  - `tests/web-front-differential.test.ts`;
  - `tests/web-front-auth-differential.test.ts`, every route with refused and admitted
    credentials;
  - `tests/web-front-g4-g7a-differential.test.ts`, the G4 and G7a routes answered by the front
    and by `server.py` on the same files (vectors in `tests/web-front-g4-g7a-vectors.json`);
  - `tests/web-front-static.test.ts`, every file under `static/`, conditional requests and
    ranges;
  - `tests/web-front-g8-differential.test.ts`, the G8 page and app files answered by the front
    with no `server.py` behind it, against `server.py` on its port;
  - `tests/web-front-terminal.test.ts`;
  - `tests/web-front-g1-differential.test.ts`, the G1 routes answered by the front with no
    `server.py` behind it, against `server.py` on its port (vectors in
    `tests/web-front-g1-vectors.json`);
  - the scenarios of `tests/ws-terminal-differential.test.ts`.

## Library: claude_wake

`claude_wake/` (`mesh_claude_wake`, program `mesh-claude-wake`) is the OCaml port of `claudepolicy.py`, of the launch side of `claudewake.py` (version check, socket path, socket directory, `launch_command`, `clear_socket`) and of `agentcap.py`. It is not wired yet: the web server still calls the Python modules, and the wake itself (`Poster` and the remembered lines of `wakestate.py`) stays in Python, as it lives in the server's event loop. `tests/claude-wake-native.test.ts` recomputes the vectors the OCaml tests replay from the Python modules, and compares the program with `claudepolicy.delivers_automatically` on 300 generated settings worlds; the OCaml suites run with `dune runtest claude_wake`. Domain values are abstract types (`Mesh_wake_types`: absolute paths, nonces, socket paths, directories checked private, the `crossSessionInbound` value), the verdicts are closed variants, and the library is built with non-exhaustive matches as errors.

## mesh-web native routes: groups G2 and G6

`web/g2_routes.ml` answers, in the front, the whiteboard reads (the session's own board and a
named one: the board, its revisions, one revision, a diff, the latest change) and every demo scene
route but the two `open` ones, frames included. The board store is the `board_store` protocol run
in the front's process on `<conf dir>/board.json`; the demo store is `demo_scene`'s file backend
on `demo-scenes.json` and `demo-catalogs.json`. Both take the locks `server.py`'s helper and
`demo_scene.py` take, so either process can write them while the other runs. Store calls run on a
system thread, as `server.py` runs them with `asyncio.to_thread`.

Bound only when the state hub runs the listing (`Open_routes.writes`; see "Front owners"): the board
writes (`PUT` and `revision/restore`, owner and session), `POST /api/demo-scene/@self/open-named`,
`POST /api/open` and `POST /api/stat`, which publish to the signal registry and open queue the hub owns
and the listing serves. Stay forwarded otherwise (`server.py` owns them while it answers
`/api/sessions`), and the History routes, whose index, cache and database `server.py`
keeps for its session listing too (the production composition binds them with the listing:
see "Front state, cluster 5").

`web/g6_routes.ml` answers `GET /api/docs` (`recent_docs`).

`tests/web-front-g2g6-differential.test.ts` sends each vector to `server.py` and to a front with
no `server.py` behind it, then makes a second front and `server.py` write the same demo and board
files in turn and race on one version.

## work-read

`work_read/` holds the `work_read` library and the program `work-read`, the read path of the
Projects view: one subcommand per run (`products`, `projects`, `project`, `task`, `resume`,
`sessions-of`), one bounded JSON document on standard output. It is read-only (no write, no lock,
no repository creation) and reuses the text cleaning, renderers and question fold of `work_mcp`.
The server starts it through `POST /api/work/v1`. It is built and installed with the package
(`public_name work-read`, like `work-mcp`), and a release ships both: `bin/work-read` and
`bin/work-mcp` of a bundle, and the release assets `work-read-<platform>` and
`work-mcp-<platform>`. See
[docs/work-read.md](../docs/work-read.md); tests: `dune runtest work_read`.
By hand: `WL_HOME=/tmp/demo ./_build/default/work_read/bin/work_read_main.exe products`.

## Library: view

`view/` is a library only (`mesh_view`, no program, no server wiring yet): the document panel's
policy of `view.py`, `codeview.py` and `browse.py`. It covers the view roots, the protected entries
and their identities (read freshly at every check), the reach of a signed capability (the MAC check
itself is the server authentication library's `View_capability`, passed in as a function), the
resolution of paths printed by agents, the session-opened documents' file scope and its store, the
descriptor-only open, the response kind and Content-Security-Policy per file, the Markdown, diff and
code pages, the framed-HTML history bridge offset and the sidebar's directory listings. The `/view`
route's steps return proofs (`admitted`, `located`, `authorized`), so the open cannot run on a path
the checks did not pass. `view_stubs.c` adds what OCaml's `Unix` lacks: `open` with `O_NOFOLLOW`,
macOS's `F_GETPATH` and `st_mtime_ns`. `dune runtest view` runs its alcotest suite (swaps between
the checks and the open, restarts, damaged stores); `tests/view-core-differential.test.ts` runs
the same operations through the Python modules and `view/test/view_probe.exe`.

In `mesh-web` (`web/g3_routes.ml`, opt-in front), the library answers `GET /view/{tail:.*}`,
`GET /viewlib/{name}`, `GET /viewlib/monaco/{tail:.+}`, `POST /api/view` and `POST /api/ls`. The
document is served from the descriptor `open_checked` returned, never reopened by name
(`Static_files.descriptor_response`). Before a document is described or served, the account
aliases' login folders are refreshed as `server.py` refreshes them (`web/view_accounts.ml`, with
the same `mesh-platform accounts list` and the same checks). `mesh-web` keeps
`accounts-protected.json` (`View_accounts.Write`, its default composition), and `server.py` behind it
(`MESH_FRONT_OWNS_STATE=1`) does not refresh it; a front without the composition only reads the file, which `server.py`
keeps writing. `session-opened-documents.json` is written by
`/api/open`: by `server.py` while it answers it, by the front when the hub runs the listing (`G3_routes.opens_routes`);
the front reads the table again before each description it signs. Every other G3 route but
`/api/upload` and `/api/external-open` (see [Library: front_config](#library-front_config-configuration-owner-and-the-fronts-file-routes))
stays forwarded (`g3_routes.mli` gives the reason for each). `tests/web-front-g3-differential.test.ts`
compares the front's answers with `server.py`'s, byte for byte, with no `server.py` behind the
front.

## Library: launch

`launch/` is a library only (`mesh_launch`, no program): the command lines Mesh builds to start and
resume agents (`resumeargs.py`, `launchplan.py`), the launch settings and agent options files
(`launchsettings.py`), and the parts of `agentcap.py` and `agentmcp.py` they read (entry points, the
Codex `-c` reading with a `tomllib`-compatible TOML parser, the installation's helpers and hook
table). The Python modules stay in use by the web server until the OCaml front server takes over the
routes that call them; until then the two must change together. `tests/launch-args-parity.test.ts`
and `tests/launch-settings-parity.test.ts` run both on the same generated cases and compare the
results byte for byte; the unit tests run with `dune runtest launch`, and check the
security-relevant answers against Python's, committed in `launch/test/args/python-vectors.json`.

Requirements on the caller that will replace the Python routes:

- Every `Error` of `Launch_resume.resume_argv`, `claude_args` and `opencode2_command` means "do not
  launch": `Refused` is Python's `WeakerResume` and `opencode2_error` its `OpenCode2Refused`, both
  HTTP 409 in `server.py`; `Strict_json` (a JSON option value Python reads and the strict decoder
  refuses) and `Home_unknown` refuse the same way. No error has a fallback command.
- The library builds argument words only. Removing the provider credentials and endpoints from the
  agent's environment (`_PROFILE_PROVIDER_OVERRIDES`, carried in the account context's `unset` list
  and written as `env -u` before the command) is still done by `server.py`; it moves with the
  launch and resume routes, and that Python code is removed at their cutover.

## Library: launch_helpers

`launch_helpers/` (`mesh_launch_helpers`, no program) ports the six helpers `POST /api/new` runs
before it asks the PTY host for a session: `_mesh_reach_env` (`Lh_common.mesh_reach_env`),
`_pi_runtime` (`Lh_pi`, with `pimcp.prepare`), `_opencode_command` (`Lh_opencode`, with the
OpenCode parts of `agentmcp.py`), `_gemini_command` (`Lh_gemini`, the private `GEMINI_CLI_HOME`
overlay), `_copilot_command` (`Lh_copilot`) and `_prepare_vibe` (`Lh_vibe`, the read-only hooks
directory and `VIBE_MCP_SERVERS`). It is not wired: `server.py` still calls its own helpers, and
they are removed with the route at the final cutover.

Every effect goes through one record, `Lh_sys.t`: the file system, the programs probed (`pi
--version`, `opencode --version`, `opencode api get`), `secrets.token_hex`, tempfile's candidate
names, the `mesh-platform accounts opencode-launch-capabilities` call and OpenCode's conversation
store. `Lh_sys.unix` is the real one; the caller passes `discover.opencode_session_exists`
(`Mesh_agent_discover.opencode_session_exists` on the front). Errors are `Lh_error.t`: the HTTP status and text `server.py` answers, with
`GeminiSettingsRefused` kept apart (a restore batch reports it for one entry) and `Crash` for an
exception aiohttp turns into a 500.

`dune runtest launch_helpers` runs the helpers on an in-memory system (`test/mem_sys.ml`).
`tests/launch-helpers-differential.test.ts` runs `server.py`'s helpers and the probe
`launch_helpers/test/lh_probe.exe` on the same worlds (files, environment, fake programs that log
their argv, directory and environment) and compares the answers and every file left behind. Two
texts are compared up to a normalised part: Gemini's "could not be read as JSON (reason)", whose
reason is the decoder's own wording, and the descriptor number in "[Errno 21] Is a directory: N".
Runtime-only: `Lh_os_error.errno` uses Linux's numbers, and `1e400` in a Gemini settings file is
refused (Yojson reads it as infinity; Python accepts it and writes `Infinity`).

## mesh-sessions

`mesh_sessions/` holds the program `mesh-sessions`, which describes the sessions of the session list
(agent, conversation, state, last message) for the web server, over standard input and output in
JSON lines, read-only. It is built on the generic libraries above: `agent/` (the adapter interface,
`Mesh_agent.ADAPTER`, and its registry; the round's process table; agent detection), `claude/` (the
Claude adapter), `codex/` (the Codex adapter), `checks/` (the checks between the sessions of a round),
`transcripts/` (the transcript fold cache), `lib/` (requests, rows, order of service, rounds, the handler) and `bin/`. It is
not wired into the web server and not shipped in the release bundles yet. See
[docs/sessions-protocol.md](../docs/sessions-protocol.md); tests: `dune runtest mesh_sessions`
(parity with the Python listing on shared fixtures, the caches, hostile files, deadlines, a 300-session round
and 300 Codex sessions). `Mesh_python_text` is a library of its own (`mesh_python_text`) so that it
does not link cohttp.

## Library: lifecycle

`lifecycle/` is a library only (`mesh_lifecycle`, no program, not yet called): the pure cores of
four web-server modules that are still Python. `Respawn_snapshot` is the sessions snapshot of
`respawn.py` (entry validation, the restart rule, offers, the exact-restore precondition, the restore
intent, folder renames) and the respawn side of the identity registry, built on `mesh_identity`.
`Organize_core` is `organize.py` (labels, folders and order in `mesh.json`), `Management_ledger` is
`management.py` (the witnessed-stop ledger) and `Account_context` is the default-account binding of
`accountswitch.py` (procfs reads and the OpenCode report checks; no socket). Files, clocks and procfs
are functor arguments with in-memory doubles in the tests. The Python modules stay in use until the
front server replaces their callers. `dune runtest lifecycle` replays the vectors of
`lifecycle/test/vectors`, which `tests/lifecycle-vectors.test.ts` regenerates from the Python modules
and compares (`MESH_WRITE_VECTORS=1` rewrites them), and checks that the fixtures of
`lifecycle/test/negative` do not compile.

## work-write

`work_write/` holds the `work_write` library and the program `work-write`, the one write path of
the Projects view: `work-write --request` reads `{"op": "answer", "args": {"question", "text"}}`
on standard input and records the owner's answer through `Work_questions.answer_once` in its
owner mode (`by` = `owner`, no session, `via` = `owner-web`), printing one JSON line. It decides
nothing about authority: the web server runs it for `POST /api/work/v1` only for the owner's
signed-in browser, and it refuses to run in an agent session's environment. A release ships it as
`bin/work-write` of a bundle and the release assets `work-write-<platform>`. See
[docs/work-mcp.md](../docs/work-mcp.md#answering-from-the-projects-view); tests:
`dune runtest work_write`.

## Libraries: session lifecycle (g7b)

`g7b/` holds the session lifecycle of `server.py` as libraries, without server wiring (`server.py`
still serves `/api/new`, `/api/adopt`, `/api/kill/{name}`, `/api/organize`, `/api/restore*` and the
session actions): `mesh_g7b_core` (the Python semantics of PTY-host replies, the exception classes
the handlers tell apart, the host transport and clock interfaces, request bodies through the shared
bounded decoder), `mesh_g7b_lifecycle` (`new_session`, the conversation claim before a launch, kill,
organize), `mesh_g7b_relaunch` (restart in place, replacement by a standby session, the native account
switch and its fence), `mesh_g7b_restore` (page and guarded restores, discard) and `mesh_g7b_session_actions` (the
execution boundary of an approved action). Every effect (the PTY host, account contexts, launch
preparation, files, the clock) is a module parameter. `dune runtest g7b` replays the vectors of
`g7b/test/vectors`, which the `tests/g7b-*-vectors.test.ts` files produce from the Python with every
effect scripted (the ordered trace of host requests and effects, and the outcome), and checks the
type-level claims in `g7b/test/negative`.

## Libraries: the command-line clients (`session_cli/`)

`session_cli/` (`mesh_session_cli`) holds the three programs that were extensionless Python scripts
in `bin/`, ported at behaviour parity: `mesh-event` (the agent hook relay), `mesh-rename` and
`mesh-attach`. Each is a library behind a thin executable of `bin/` (`mesh_event_main`,
`mesh_rename_main`, `mesh_attach_main`, public names `mesh-event`, `mesh-rename`, `mesh-attach`).
The Python scripts stay in `bin/` and in the bundles until the final cleanup; the native programs
carry the same names so that they replace them at install (see "The switch" below).

| Program | Contract (what the script does, kept) |
|---|---|
| `mesh-event` | `mesh-event claude\|gemini\|vibe`, `agy HOOK`, `copilot HOOK` (hook JSON on standard input), `codex ... JSON` (last argument). Needs `MESH_SESSION_TOKEN`, else nothing is read. Sends one bounded event to `POST /api/event` of `127.0.0.1:$MESH_PORT` (`Authorization: MeshSession`), within 1.9 s of its start, whatever the answer. Always exits 0 and prints nothing, except an agy hook, which prints the JSON answer agy waits for before anything else; `MESH_EVENT_DEBUG=1` says why nothing was sent, on standard error. |
| `mesh-rename` | `mesh-rename NEW NAME`, `-s SESSION`, `--clear`, `--folder FOLDER`: argparse's command line (status 2 on a usage error), the PTY host's list (status 1 when it does not answer), the target (`-s`, else the session whose shell is an ancestor, else `$MESH_SESSION` when it names a live session), then `POST /api/organize` with the master token for the folder (add, move) and the rename, each printing its line. |
| `mesh-attach` | `mesh-attach` (new session in the current directory), `NAME`, `-l`, `-h` (only the first argument counts). Lists with the owner's labels and folders (`mesh.json`, read under its `flock`); attaches a terminal in raw mode, relaying input, output and window changes; exit 0 on a detach or when the session's shell ends, 3 when the PTY host goes away, 1 on any refusal. |

Types (`session_cli/*.mli`):

- `Event_translate`: `kind` (the five states, `kind_to_wire`), `command` (one constructor per agent
  command line), `Event_id.t` (at most 64 code points) and `Detail.t` (built only by `Detail.make`,
  which trims it to 2048 bytes of compact UTF-8 JSON, longest string first, ties by the larger key):
  an oversize envelope cannot be built. The translation of each agent is a pure function from a decoded
  payload to `envelope option`; Python's `dict.get` of an unhashable value is `Hook_failure`.
- `Event_cli.env`, `Rename_cli.env`, `Attach_cli.env`: every effect (environment, standard streams,
  clock, PTY host, local HTTP, files, terminal) is a field, with an in-memory double in
  `session_cli/test`. `Event_cli.decode_hook` reads the hook as `json.loads` reads bytes (UTF-8 with or
  without a byte order mark, UTF-16, UTF-32), through the shared decoder (`Mesh_jsonl_value.decode`).
- `Rename_args`: `outcome` is `Parsed | Help | Usage_error`; the parser is argparse's own algorithm
  (Python 3.12's, the version of the bundles, ported for the five arguments of the script: abbreviations, `--opt=value`, `-sVALUE`,
  chained flags, `--`, one positional taken once). `Rename_cli`: `Folder.t` (stripped, never empty),
  `Label.t`, and the closed `operation` of `/api/organize`.
- `Attach_text.command` (`Help | List_sessions | Attach | New_session`), `start_hint`,
  `Pty_host.failure` (`Unreachable`: Python's `OSError` family; `Protocol`: what Python lets escape as
  an exception), `Pty_host.kind` (closed frame kinds with their bounds), `Frame_buffer` (pure, bounds
  checked on the header), `Session_credentials.nonce`, `Attach_session.outcome`
  (`Detached | Host_lost | Interrupted`). Raw mode, the window size, the monotonic clock and `flock` are
  four small C stubs (`session_cli_stubs.c`): `Unix.terminal_io` cannot clear `IEXTEN` as `tty.setraw`
  does, and `Unix.lockf` does not exclude the server's `flock`.

Runtime-checked only: the contents of a host reply beyond its shape (`name`, `pid`, `cwd`...), the
length and content of hook text fields (trimmed, not typed), and the terminal itself.

Differences from the scripts, all on inputs no agent or host produces, or on text that is not a
contract:

- Where Python ends with an uncaught exception (a PTY host that closes mid-reply or answers something
  that is not a control frame, a refused attach, an invalid reply of the local mesh, a token that is
  not UTF-8, a `mesh.json` entry that is not an object) the programs print a one-line message and exit
  with the same status 1.
- The text in parentheses after `session-mesh is not responding` is the system's message, not urllib's
  exception text; one 10-second deadline covers a whole request where urllib's applies to each socket
  wait.
- `mesh-event` reads a lone surrogate escape (`\ud800`) as U+FFFD where Python keeps it (and then
  drops the event if it lands in the detail), and stops at 990 levels of nesting (Python 3.12's
  recursion limit; newer Pythons go further). A header value of a token with a control character other
  than a line break is refused (`Mesh_local_http`) where `http.client` sends it.
- The help and usage of `mesh-rename` wrap as for an 80-column terminal; Python wraps at the terminal's
  width (`COLUMNS`) when it is narrower than 77.

Python removed at: the final cleanup (the scripts, `ruff.toml`'s lines for them and the Python wrappers
of the bundle). Tests: `dune runtest session_cli` (doubles) and the differential tests against the real
scripts, `tests/mesh-event-differential.test.ts`, `tests/mesh-rename-differential.test.ts` and
`tests/mesh-attach-differential.test.ts` (a stub PTY host, a stub local mesh, `python3 -I` from a
scratch directory; the terminal cases run under `script(1)` and only on Linux).

### The switch

The bundle builder writes a Python wrapper for each of the three at `bin/<name>`
(`scripts/build-bundle.sh`), so the native programs are not listed in the native lists yet. At the
switch, each name moves from the wrapper loop to the native loop in the same files that list
`mesh-open` and `mesh-logout-all` (PR description).

In a source install the hook command is `runtime_bin()/mesh-event` (`agentmcp.py`, `resumeargs.py`,
`server.py`, `launch_install.ml`), which is `<checkout>/bin/mesh-event`: once the script is deleted those
sites resolve it like `mesh_executable` does for `mesh-board-mcp` (the bundle's `bin/`, else the opam
switch's), or the installer links it into `bin/`.

## mesh-logout-all

It takes no argument and reads `MESH_CONF_DIR` (the token and `cookie-generation`), `MESH_CACHE_DIR`
and `MESH_PORT` with the rules of `meshpaths.py` (`lib/mesh_paths.mli`). The request is an empty
`POST /api/logout-all` to `127.0.0.1` with `Authorization: Bearer <token>`: no proxy whatever the
`*_proxy` variables say, no redirection followed, one 10-second deadline for the whole exchange
(`lib/mesh_local_http.mli`). A 2xx answer prints the new generation; any other answer is reported
and exits 1 without touching the file; only a mesh that does not answer leads to the disk, where the
generation is read, created, repaired and raised as `cookiegen.py` does (`lib/mesh_generation.mli`).
The library `mesh_cli` (`mesh_paths`, `mesh_generation`, `mesh_local_http`, `mesh_python_text`) is
shared by the native command-line programs.

## History index libraries (`history/`)

Ports of `history.py` and `history_db.py` as libraries, with no server wiring and no process of
their own. `mesh_history_index` holds the readers of the eight agents' transcripts (one function per
line shape, `Bad_line` where Python raises), the incremental parse with its byte cursor, the cache
(`history.json`, version 5, readable by either implementation), listing and detail, delete, and the
command and result handling of the literal search. `mesh_history_db_sync` keeps the `mesh-history`
database in step through a `TRANSPORT` (one request object in, one reply out; the in-process
protocol, a child process or a test double). The two do not depend on each other: the index calls
the database through a `mirror` record and the database reads the index through a `view` record.
`tests/history-ocaml-differential.test.ts` compares both with the Python modules.

## Front state, cluster 5: the History owner and the idle watcher

- `history_sqlite/` (`mesh_history_sqlite`): the SQLite reads of `history.py`, OpenCode's store as a
  `Mesh_history_opencode.STORE` and the thread titles of codex's state databases, both read-only.
  `tests/history-sqlite-differential.test.ts` compares the index built on them with `history.py`.
- `front_history/` (`mesh_front_history`): `Front_history`, the owner of the History index in the front
  (the index, the `history.json` cache, the `mesh-history` database, the scan future, the literal search
  process and the OpenCode store search). The index and the database layer are used only under one
  mutex (`Mesh_history_index.guard`), from system threads; a scan releases it between two transcripts.
  Requests are a closed GADT (`Front_history.request`). `History_db_local` serves the database in the
  front's own process (`Mesh_history_protocol.handle_line` on the store) instead of a child
  `mesh-history`; the file is created with mode 0600.
- `web/history_routes.ml`: `GET /api/history`, `GET /api/history/search`, `GET` and
  `DELETE /api/history/{agent}/{sid}` on the owner, with the conversation-name registry called in
  process (`Conversation_protocol.execute`). `web/history_resume.ml` answers `POST /api/history/resume`
  on a launch interface (`History_resume.LAUNCH`). `mesh-web` binds the five through `History_owner` (below), and
  `server.py` behind it (`MESH_FRONT_OWNS_STATE=1`) keeps no History index. Behind a front without the composition,
  `server.py` scans at startup, writes the same cache and feeds its own database, and its listing reads its own index,
  which only its History routes refresh. The test server
  `web/test/front_history_web.exe` binds the four reads and the delete, and
  `tests/web-front-history-differential.test.ts` compares them with `server.py` byte for byte;
  `web/test/front_history_resume_web.exe` binds the resume on a launch that refuses, and
  `tests/web-front-history-resume-differential.test.ts` compares every refusal up to the launch.
- `web/lifecycle/history_owner.ml`: the five History routes on the owners of the production composition
  (`Front_composition`, so `mesh-web` and `front_all_web.exe`), with the
  listing: one History owner per process, whose index gives the listing producer `history.newest_for`
  (`_apply_history_identity`, through `Front_main.owners.provide_history_newest`). `live_where` is a
  round of the native listing producer (`Front_main.owners.sessions_held`: `sessions()` with no lock
  argument, its records made on its own host read), so a conversation that only a hook reported, or
  that the index guessed, is live: a `DELETE` runs it under the organisation lock, a resume under the
  restore and organisation locks it holds (`App_locks`). The resume launches on the composition's launch
  owner (`Launch_owner.new_session`: the launch settings, account contexts and identity claim read at
  each launch), with the resume line of `resumeargs.resume_argv(agent, [], sid)` and `agentmcp.inject`
  (`Launch_resume`, `Launch_inject`), a Pi transcript found by `Restore_launch.pi_session_path`, and
  `_with_last_label` on the organisation (`Front_lifecycle.organize_apply`). The recently started
  conversations (`app["recent_conversations"]`) and `HIST_RESUMING` are one `Conversation_holds.t`,
  shared with the restore owner. `tests/web-front-history-native.test.ts` compares them with `server.py`,
  each with its own real PTY host and fake agents: the refusals, real Claude and Codex launches (the
  words and what the host records), a second click during and after the grace period, a Gemini
  conversation only its hook reported (`DELETE` 409, a resume that answers the running session), the
  launch settings and agent options written through the configuration routes and read by the next
  resume, and the shared set both ways with `POST /api/restore` after the PTY host restarted.
- `idle_watch/` (`mesh_idle_watch`): the idle watcher (`PENDING`, `DONE`, `RESUMING`, `pending.json`,
  `idle_watcher`, `_watch_one`, the state of `api_adopt`'s modes), one owner fibre with typed requests;
  nothing starts it (the front's adopt owner uses `G7b_adopt`, see "Lifecycle routes on the front").
  `tests/idle-watch-differential.test.ts`
  runs `server.py`'s own loop against it.

Python removed at: final cutover.

## Library: server_state

`server_state/` is a library only (`mesh_server_state`, no program): the pure state logic of four modules that the
Python web server still runs in process, ported ahead of the OCaml front server so that the cutover of their routes
only has to wire them. Time, randomness and every file are arguments: the modules do no I/O and keep no global state,
and each returns the next state as a new immutable value.

| Module | Python module | What it holds |
|---|---|---|
| `Notify_watcher` | `notify.py` | The `Watcher` (status, idle timers, spacing, first sight, deferral) and the minimal and detailed push messages. |
| `Signal_bus` | `signalbus.py` | The bounded registry of `board.updated` references; the private identity of an entry is a functor parameter that `snapshot` cannot return; `discard_if`. |
| `Wake_state` | `wakestate.py` | The remembered wake lines: validation, damage and doubt rules, directory watch, the saved JSON. The file and directory checks stay with the caller. |
| `Session_requests` | `sessionrequests.py` | The request state machine: body and binding validation, quotas, pruning, lease claim, decision, execution, restart barrier. SQLite stays with the caller. |

Python removed at: the cutover of the route group that uses each module (`notify`, `signalbus`: the push loop and the
listing; `wakestate`: with `claudewake`; `sessionrequests`: the session action routes), together with its tests.

In `Session_requests`, a row's action is a GADT indexed by what its approval carries, so an approved create always
holds its launch-option snapshot and no other action can hold one. Ids, lease secrets, tab nonces and accounts are
abstract; an operation takes a `Request_id.key` or `Lease_secret.key`, which a string that is not a token builds too,
because Python still prunes on such a call. The quotas, the terminal budget, id uniqueness and the time comparisons
are checked at run time.

The port is stricter than Python in these places, all on inputs the server itself builds:

- an integer of 2^62 or more in magnitude is refused (a source's `created`, a binding's `agent_pid`, a signal's
  `version` or `at`), where Python takes any size;
- a key repeated in a decoded object of fixed fields is refused, where Python keeps the last value (free-form content, a source's nested values and the `detail` of `finish`, keeps the last value as Python does);
- in a notification listing, a field of an unexpected type (a numeric label or status) refuses the whole listing,
  where Python takes it as it comes;
- a `discard_if` predicate that raises removes nothing, where Python keeps the removals made before the exception.
  The predicates in `server.py` do not raise.

Python compares a request's source in two ways, and the port keeps both. The per-source quota compares the stored JSON
text: NaN matches NaN, `2` differs from `2.0`. `own` and the pending-switch rule use Python `==`: `2` equals `2.0`, and
NaN equals nothing.

`dune runtest server_state` replays the vectors of `server_state/test/vectors`, which the real Python modules
produced, and runs model-based properties over random event sequences. The `-timing`, `-detail` and `-authority`
vector files hold scenarios written at the exact boundaries: lease renewal, expiry at equality, quotas, eviction order,
duplicate ids, the settle and spacing delays.
`tests/server-state-vectors.test.ts` regenerates the vectors with `python3 -I` from a scratch directory and compares
them with the committed files (`MESH_WRITE_VECTORS=1` rewrites them), so the two implementations cannot drift apart.

## Library: pty_client

`mesh_pty_client` is the web server's client of the PTY host, the port of `ptyhost.request`, of
server.py's `host()` and of `type_into`, with no server wiring yet. `Pty_client.Make` takes a
`TRANSPORT` (`Term_session.PTY` plus a half-close): `Pty_client.unix` for the socket of
`mesh-ptyhost`, or the in-memory double of `pty_client/test`. Each operation server.py sends is a
constructor of `Pty_op.t` indexed by the type of its answer (`list`, `list_bound`, `new`, `kill_if`,
`start_if`, `stop_agent_if`, `cancel_submit`, `notify_if`, `switch_input_acquire`,
`switch_input_release`, `processes`, `update_notice`, `update_notes`); its request is written with
the key order of server.py's literal, so the bytes on the socket are Python's. A reply is decoded
once (`Mesh_jsonl_value`, one 256 KiB frame) and judged as `host()` judges it; failures are
`Pty_error.t`, one constructor per exception class server.py tells apart (`HostNotReached`,
`HostBadReply`, `HTTPServiceUnavailable`, the host's own 400 and the 500s), with its status and
text. The terminal attachment (`ptyhost.attach_info`) is in `websocket/` (`Term_attach`,
`Term_session`). `tests/pty-client-differential.test.ts` runs each step through `ptyhost.py` and
server.py's own `host()` and through the OCaml client (probe `MESH_PTY_CLIENT_PROBE`), against the
real native host and a scripted one, and compares the request bytes and the outcomes.

## Library: front_state (the state hub)

`front_state/` (`mesh_front_state`) is the in-memory state that `server.py` keeps for its session list and its hook
events, held by the front for the step where it becomes the only server. One fiber, the owner, holds the session list
(`Sessions_state`), the hook events (`Event_state`) and the board signal registry (`Signal_bus`); every other fiber
sends it a `Front_state.request`, a closed GADT indexed by its answer, and waits. The owner does no I/O and never
waits, so a request always ends and there is no lock order. `create` builds the state, `start ~sw` forks the owner
and, given a `PRODUCER` (the listing), the round loop and the host read loop; `shutdown` stops them. Clocks,
randomness, the PTY host (typed operations through `Pty_client`), the identity registry, the wake dispatcher and
HTTPS (a stub) are fields of `effects`. `DICTATION` declares the planned owner of the dictation worker (spawn and
supervision, bridge secret, principal, 32 transfer slots) for the `/api/transcribe*` cutover; nothing implements it
yet.

`web/state_routes.ml` answers `GET /api/sessions` and `POST /api/event` on the hub. `mesh-web` does not bind them
yet: `server.py`'s listing reads its own event state, and its round writes the recovery snapshot and the
organisation, so the two routes move with the listing producer, the board and demo open requests and
`GET /api/portfolio/diff/{selector}`. The test server `web/test/front_state_web.exe` binds `POST /api/event`, and
`tests/web-front-state-differential.test.ts` compares it with `server.py` byte for byte. Python removed at: final
cutover.

## Lifecycle routes on the front

`front_lifecycle/` (`mesh_front_lifecycle`) instantiates the lifecycle libraries of `g7b/` with real effects: the PTY
host through `Pty_client` (its transport failures read as `ptyhost.request`'s), the files of `MESH_CONF_DIR` under
the locks the Python modules take (`mesh.json` with `organize.py`'s in-process lock and a BSD `flock` on
`mesh.json.lock`; `sessions-snapshot.json` with `respawn.py`'s lock; the conversation-name registry served in
process by `Conversation_protocol`), run in a system thread as server.py's `asyncio.to_thread`, and the
application's `organisation_lock` and `restore_lock` as Eio mutexes. `web/lifecycle/` (`mesh_web_lifecycle`) binds
`POST /api/organize` and `GET /api/restore/rebind` and writes aiohttp's answers (`web.json_response`, the HTTP
errors' texts, aiohttp's 500).

`POST /api/kill/{name}` and `POST /api/restore/discard` (`front_lifecycle/lifecycle_ends.ml`) also need what the
listing owns: the state hub (the board signals, the open queue) and, for a kill, the listing producer's
`_describe_with_hooks` (`Listing_producer.describe_with_hooks`), whose conversation names are observed before the
stop. `Front_main.run ~native_on_listing` builds them on the hub of `native_listing`. The board of the ended
incarnation is removed through the board store in process (`Board_protocol`, as `board.remove`). The locks are the
process's, as Python's are its modules' and its application's: `Process_locks` (`organize._lock`, `respawn._lock`,
`respawn._identity_thread_lock`, shared by `Lifecycle_stores` and the producer's `Listing_files`) and `App_locks`
(`app["organisation_lock"]`, which the producer's `_record_listing` takes, and `app["restore_lock"]`).

`mesh-web` does not bind them: `server.py`, behind it, writes the same files under its own in-process locks, so the
group moves when `server.py` stops serving it. The test server `web/lifecycle/test/front_lifecycle_web.exe` (native
probe `MESH_FRONT_LIFECYCLE_WEB`, through `Front_main.run ~extra_native`) binds them, and
`tests/web-front-lifecycle-differential.test.ts` compares it with `server.py`, each with its own real native PTY host
and configuration directory. The kill and the discard are bound by the test server with every native group
(`front_all_web.exe`, `MESH_FRONT_ALL_WEB`), compared with `server.py` by `tests/web-front-lifecycle-ends.test.ts`.

`POST /api/new` runs on the launch owner (`web/lifecycle/launch_owner.ml`): `G7b_new.Make` and
`G7b_session.Make` on the front's effects. The launch settings, stored options and recent folders are the
configuration owner's (`Front_config`, `Config_routes.record_recent_folder`), read at each launch; the aliases are
the view's cache (`View_accounts`) with `mesh-platform accounts` run as `_accounts_program`
(`web/lifecycle/launch_accounts.ml`); a managed Codex profile goes through the profile helper's queue
(`G5_accounts_front`); the conversation claim is written on the listing producer's identity registry
(`Listing_files.claim_launch`, `required=True`); the agent helpers are `launch_helpers/` and `launch_effects/`; the
token is `Master_token.session_token_issue`. `Front_main.run ~native_on_listing` passes these owners
(`Front_main.owners`), one instance each. Only the test server with every native group binds it
(`Lifecycle_routes.on_listing_launch`, which needs `native_config`), compared with `server.py` by
`tests/web-front-launch-new.test.ts` with fake agent programs, the agents' words and environment, the identity claims,
the recent folders and the session token checked against `sessiontoken.py` both ways. Not ported, and refused
rather than guessed: `_selected_pi_transcript` (a Pi `--session` path with a profile is refused).

`POST /api/restore` runs on the restore owner (`web/lifecycle/restore_owner.ml`): `G7b_restore.Make` on the same
launch owner, with one `G7b_restore.State` per server (the recent conversations and the held offers). `sessions()`
is one more round of the producer the hub runs (`Front_main.owners.sessions`, its own `_RECORDED`), on a fresh host
read, outside the organisation lock that the round takes itself; the registry's conversation is read on the
producer's files (`Listing_files.identities`); the identity looked for on disk, the bound context and the resume line
are `launch_effects/restore_launch.ml`'s; the board is read and carried through the board store in process
(`board.revisions`, `board.transfer`); the agent mail through the process's mailbox
(`Maintenance.transfer_incarnation`); the organisation through `organize.view` and `organize.apply` under the
organisation lock already held. Only the test server with every native group binds it
(`Lifecycle_routes.restore_routes`, on the launch owner it shares with the session actions), compared with `server.py` by `tests/web-front-restore.test.ts`: sessions
started with fake agent programs and arranged, the PTY host killed and started again, then the page and the exact
restores, the snapshot, boards and organisation they leave and the relaunched agent's session token. In the
production composition the recently started conversations and the History resume's `HIST_RESUMING` are one
`Conversation_holds.t` that the restore owner and the History resume share (`Restore_owner.create ~holds`).

`POST /api/adopt` runs on the adopt owner (`web/lifecycle/adopt_owner.ml`): `G7b_adopt.Make` on the same launch
owner, with one `G7b_adopt.state` per server (`PENDING`, `RESUMING`, `DONE`) that the request handler and the idle
watcher's fibre share, `pending.json` loaded at start and written as `fsutil.atomic_write` does. The terminal to adopt
is an `external` row of `sessions()` (the same producer round as the restore's); the resume line is
`Restore_launch.resume_argv` with no account context; the OpenCode, Pi and Vibe preparation and the workspace-root and
home checks are the launch owner's (`Launch_owner.adopt_effects`); the stop is `kill(pid, SIGTERM)` of a positive pid
and the wait reads `/proc/<pid>/stat`. After each change the owner publishes a copy of `PENDING` and `DONE` to the
listing (`front_listing/listing_idle.ml`, `Front_main.owners.idle`): the `pending` flag of an `external` row and the
listing's `moved`. Only the production composition binds it (`Adopt_routes.owner_routes`, in `Front_composition`), compared with
`server.py` by `tests/web-front-adopt.test.ts`: agents in terminals of their own outside the mesh, the refusals before
any stop (each agent still running after them), the PTY host down, an agent that ignores SIGTERM and a second request
while the first waits, the modes `when-idle` and `cancel` with `pending.json` and the listing, an adoption by hand and
one by the idle watcher (the listing's `moved`), and the adopted agent's session token. `idle_watch/` stays
uninstantiated: its `target` keeps only the fields the watcher reads, not the folder, words and conversation a
restart needs. Deviations: a `pending.json` that is not an object is ignored (Python does not start); where `/proc` is
absent (macOS) a zombie is not seen, the process counts as gone when `kill(pid, 0)` says so.

`POST /api/restore/rebind` runs on the same restore owner (`Restore_owner.rebind`, `G7b_rebind.Make`): the offer and
its conversation as a restore resolves them (`Listing_files.identities`, the registry first), the launch owner's
profile helper (`Launch_accounts.profile_launch_context`), the transcript under the context's config root
(`Restore_launch.conversation_found_in_root`), and the rebind written through `Lifecycle_stores.Respawn.rebind_offer`
under `Process_locks.respawn`, the lock the producer's snapshot writes take
(`front_lifecycle/test/test_snapshot_writers.ml` shows that a listing round waits for a rebind in progress). It is
bound with the restore (`Lifecycle_routes.restore_routes`): through `on_listing_restore`, and through
the production composition (`Front_composition`; the GET stays in `Lifecycle_routes.routes`), compared with
`server.py` by `tests/web-front-restore-rebind.test.ts`.

`mesh-web` must not bind this route on its own. The session-action routes it still forwards write the same snapshot
from `server.py` (`respawn.forget_live` in `_switch_session` and `_execute_session_action`), under a lock the front
does not share: a rebind interleaved with one of them could write back a live entry that `forget_live` had just
removed, and a session the owner deliberately closed would be offered for restore again. The route moves to
`mesh-web` only together with the listing producer and the session-action routes, at the cutover.

The other routes of the group stay forwarded:

| Route | Why it stays forwarded |
|---|---|
| `/api/session-actions/*` (8) | See "Session-action routes on the front": the eight bound by the production composition (`Front_composition`), which `front_all_web.exe` and `mesh-web` run. |

Tests: `dune runtest front_lifecycle` (the file effects), the differential test above. Python removed at: final
cutover.

## Session-action routes on the front

`front_lifecycle/session_request_db.ml` is the session-request store of `sessionrequests.py` on its own file,
`session-requests.sqlite3`: the same schema, triggers and SQL statements, the same custody checks (a private regular
file in a private directory, `-wal` and `-shm` included), a damaged database set aside (three copies kept), the same
restart barrier on open (an execution in flight becomes `execution_unknown`). A database written by one server opens
in the other, but never while the other has it open: both take the same non-blocking `flock` on
`session-requests.sqlite3.lock` before touching the database and hold it until they close the store or exit (a crash
leaves no stale lock), and a second opener (mesh-web or `server.py`) exits with status 75 (EX_TEMPFAIL) and `refusing to start: another process
owns the session-request store` before the barrier could cancel the owner's execution
(`tests/session-request-store-owner.test.ts`). On NFS, Linux emulates `flock` with `fcntl` byte-range locks, so the
two sides still exclude each other there. A standalone `server.py` (without `MESH_FRONT_OWNS_STATE`) opens the store at every start (`make_app`), so production
mesh-web cannot bind any session-action route while such a `server.py` runs behind it on the same configuration directory:
whichever starts second is refused (status 75, which the pair's units do not restart: `RestartPreventExitStatus=75`). Behind mesh-web with `MESH_FRONT_OWNS_STATE=1` (the pair), `server.py` opens no store and the two run together. The eight routes of the table below therefore
move together, in the change that removes `server.py`'s opening of the store; there is no switch to share it. Its
operations are checked call by call against the state machine `Session_requests` of
`server_state/` (`dune runtest front_lifecycle`), itself checked against the Python. It uses the `sqlite3` binding
(now a runtime dependency; `caqti-driver-sqlite3` already brings it) for the store's user function
`mesh_retain_terminal`.

`front_lifecycle/front_session_actions.ml` instantiates `G7b_action_routes` and `G7b_session_actions` on the store
(each call in a system thread), the application's tasks (one fibre per request id under the server's switch: a
disconnected caller neither cancels nor replays an action), the recovery lock, the PTY host, the fence evidence files
and the agent's identity (`_agent_mail_context` on the session of its token). The effects with no native
implementation yet are a parameter, `PENDING`: the session listing (`_describe_with_hooks`), the launch and relaunch
effects, the account, settings and profile programs, flow events, the OpenCode checkpoint repair. `Unwired` fails
each closed. `web/lifecycle/session_action_routes.ml` writes the HTTP side.

The test server `front_lifecycle_web.exe` binds the two routes whose every branch runs on a real effect, and
`tests/web-front-session-actions-differential.test.ts` compares it with `server.py` (the front opens the database
`server.py` wrote). On `Unwired`, approved requests are not scheduled at start. With the listing's owners and
the launch owner of `POST /api/new` and `POST /api/restore` (`Session_action_routes.with_launch`, in the
production composition below, which builds one launch owner for all of them), `web/lifecycle/session_self_accounts.ml` also
answers `GET /api/session-actions/@self/accounts` on the server's alias cache (`View_accounts`, `_ACCOUNTS`), compared
with `server.py` by `tests/web-front-session-accounts.test.ts` (legacy aliases, native profiles, a refused and an
absent `accounts.json`), and the agent's requests, the owner's decision and the fence recovery run on
`web/lifecycle/session_action_effects.ml`. An approved create, restart or settings change is executed there:
`new_session` on the launch owner, or `replace_session` (`web/lifecycle/session_relaunch.ml`, `G7b_relaunch.Make`):
the checks before the stop, `_prepared_launch` on the launch owner's effects, the arrangement carried
(`organize.carry`), and the identity registry's holder carried across the stop
(`Listing_files.hold_across_stop`: written durably, kept by every listing record until the start is settled).
These routes, the store and the start are wired by one function, the production composition
(`web/lifecycle/front_composition.ml`, `Front_composition.store_owner`, given to `Front_main.run
~native_store_owner`), which `front_all_web.exe` and `mesh-web` call (`Front_composition.run` with
`own_session_actions`, `Front_composition.mesh_web`'s default: with it `mesh-web` also answers the native listing,
`POST /api/event`, the configuration writes, the agent mail wakes, the push routes and notifier,
`POST /api/organize` and the five History routes; `server.py` behind it, `MESH_FRONT=1` with `MESH_FRONT_OWNS_STATE=1`, then
opens no request store and runs none of the approved requests, the idle watcher, the snapshot loop, the agent wakes,
the push notifier or the History index, raises no cookie generation, and binds only the six dictation routes `mesh-web`
forwards (`FRONT_FORWARDED_ROUTES`,
see "mesh-web (front server)"); a `server.py` on its own, or without `MESH_FRONT_OWNS_STATE`, still owns all of them). `mesh-web` also runs the sweeper of the Vibe hooks directories (`web/vibe_sweeper.ml`, `Front_main.run ~native_vibe_sweeper`, port of `server.start_vibe_hooks_sweeper`, `agentmcp.purge_vibe_hooks`): at start, then every 60 s, it deletes the entries of `<conf dir>/mesh-vibe-hooks` that no session of the PTY host names as its `vibe_hooks` and that are 300 s old or more, never entering a link, and deletes nothing while the host gives no usable list. It refuses a hooks root that is a link or belongs to another user, and logs each distinct refusal or undeletable entry once (names escaped); a root that is not a directory is ignored silently. Only the `chmod` of each directory is pinned to the directory seen (device and inode of a descriptor): `readdir`, `lstat` and `unlink` resolve the path again at each call, so a writer of the same user racing the walk can redirect it (no privilege gained, agents already run with the user's rights; `agentmcp.remove_vibe_hooks_dir` has the same window), and only a descriptor-relative walk (`openat`, `fdopendir`, `unlinkat`) would close it (possible follow-up). `server.py` behind it still runs its own sweeper until it is removed: it follows a linked root and has no owner check, so the refusal of a linked or foreign-owned root differs from it and takes effect once that sweeper is gone; the selection rule is the same. In this order, each step a `let` of its own (`dune runtest web/lifecycle` pins it): the store opened (its
owner lock, then the restart barrier; a refused lock ends the process with one line and status 75, EX_TEMPFAIL, as `server.py` does, apart from the other start failures, status 1), first of the whole
process, right after the environment is read and before any address is bound, the banner printed, the listing
producer or the configuration owner started; then, on the listing's owners, the launch owner, the adopt owner
(`pending.json` loaded), on that one launch owner the kill, discard, restore, rebind and `POST /api/new` routes,
`POST /api/adopt` (its idle watcher started), the eight session-action routes and the listing's `sessionRequests`
read. `Front_session_actions.start`, which schedules the approved requests found in the store, each once, is the very
last step of `Front_main` before it serves (after the authentication and the terminals): a start that fails before it
leaves them approved, and a store it cannot read fails the start (the store closed, one line, status 1). On SIGTERM,
`Front_session_actions.stop` cancels the running executions and waits for them, within 10 s (server.py's
`stop_session_actions`): a cancelled execution stays `executing` and the next start reports it `execution_unknown`,
a relaunch's registry hold is still settled (`Session_relaunch.settle_hold`), and a decision then is refused (503,
nothing written). A SIGTERM received during the start is kept: the server stops once the start returns.
`tests/web-front-production-composition.test.ts` starts `mesh-web`'s own body with the opt-in
(`front_production_web.exe`) and no `server.py`: every route of the composition answers natively, a second owner is
refused, a request approved but not begun before a kill runs once at the next start, and a kill during an execution
never leaves two agents on a conversation. `tests/web-front-production-ordering.test.ts` checks the order: a second
owner on the same port while a request executes (one line, nothing bound or written), a start failing after the
composition, SIGTERM during an execution, an unreadable store, and `mesh-web` itself opening the store by default. `tests/web-front-cutover-pair.test.ts`
runs the deployed pair (`mesh-web` and `server.py` with `MESH_FRONT=1` and `MESH_FRONT_OWNS_STATE=1` on one
configuration directory): only `mesh-web` holds the store, `server.py` writes none of its files, the eight routes
answer natively and without `server.py`, and a `server.py` on its own is refused. The same server gives the listing
producer the owner's approval queue, the `sessionRequests` field of `GET /api/sessions` (`_read_extras`): the
pending and claimed requests of the store (`Session_request_db.pending`) through `_with_account_labels` and
`_with_launch_options` (`Session_action_effects.listed_requests`: the public fields, the labels of a switch's
accounts from the alias cache, the stored launch options of a create and their revision), read beside each round as
server.py does (no publish on a request's change: the next round shows it); a row that fails the projection keeps
the field's last value. `mesh-web` and the other test servers keep the empty list. Compared with `server.py` by
`tests/web-front-listing-requests.test.ts` (every kind of request, a claim, a rejection, a stale and a current
approval, legacy aliases and native profiles with a label by backend, an unreadable options file, a stored row
without its agent, and who may read the listing). The owner's approval of a create takes the options revision and
the stored tokens from one reading of the launch options (`launch_options` of `G7b_action_routes.ENV`): a save
between the two cannot store tokens of a revision the owner did not see (`dune runtest front_lifecycle`). Where each
route is answered:

| Route | Native | Why it stays forwarded |
|---|---|---|
| `POST /api/session-actions/{request_id}/claim` | test server | Bound: every branch runs on the request store. |
| `GET /api/session-actions/operator/switch/{request_id}` | test server | Bound: every branch runs on the request store. |
| `GET`, `POST /api/session-actions/@self/request` | test server (`front_all_web.exe`) | Bound where the listing owners exist: `web/lifecycle/session_action_effects.ml` (the listing, the settings program, the aliases, the switch profile contexts), compared with `server.py` by `tests/web-front-session-request.test.ts`. A native OpenCode switch request looks for its conversation in the source profile's store (`Mesh_agent_discover.opencode_session_exists`). |
| `POST /api/session-actions/{request_id}/decision` | test server (`front_all_web.exe`) | Bound with the launch owner: an approval runs a create, a restart in the agent's terminal or by a new session, or a settings change, compared with `server.py` by `tests/web-front-session-exec.test.ts` (the launches, the conversation resumed, never two agents on it, and a server killed during a stop: `execution_unknown`, nothing started again). An approved account switch runs too, with legacy aliases (the carry helper pinned by its digest, the migration marker of `Session_switch_effects`) and with native profiles (the terminal's input fence and its evidence under `switch-fences/`): the conversation carried into the target folder, the agent started there, and a server killed during the switch's stop leaves `execution_unknown` and the evidence that `recover-fence` releases. An OpenCode switch runs too (`web/lifecycle/session_opencode_effects.ml`): the source's live route checked at the bound stop, the conversation transferred by the pinned helper into the target profile's store through a private scratch runtime, the target resumed and verified by its composer's report on a private Unix socket, its checkpoint saved beside the fence before the report is acknowledged, and the lineage epoch recorded; compared by `tests/web-front-session-opencode.test.ts` with a fake `opencode` (the target or the source profile in use, a linked receipts folder, a completed switch, and a server killed while it records the lineage: `execution_unknown`, the checkpoint kept by an abandon while its process lives and repaired by a release). |
| `POST /api/session-actions/{request_id}/recover-fence` | test server (`front_all_web.exe`) | Bound with the decision: the evidence checks, the fence release and the OpenCode checkpoint's repair (`_recover_opencode_checkpoint`: the checkpoint's process and its route checked again, the lineage epoch saved) or abandonment are native. |
| `POST /api/session-actions/operator/switch` | test server (`front_all_web.exe`) | Bound with the decision: the browser's snapshot checked against the PTY host's list and the listing (twice), the switch profile context, `discover.proc_start` (`Mesh_agent_discover_fs`, as the listing reads it) and the profile helper's public listing (`mesh-profile --http profiles.list` on the launch owner's account helper slots, `G5_accounts_front.operator_profiles`), then the request created, claimed and approved at once and its execution scheduled. Compared with `server.py` by `tests/web-front-operator-switch.test.ts` (the owner's browser only, the body's checks, a stale snapshot, a target the helper does not list or no valid envelope, a busy agent, a switch already pending, a completed switch, and a server killed during the switch's stop: `execution_unknown`, the fence released by `recover-fence`). |
| `GET /api/session-actions/@self/accounts` | test server (`front_all_web.exe`) | Bound where the listing owners exist: it reads their alias cache. |

Tests: the differential test above (the front also makes a new store with server.py's schema and modes, and
server.py opens the store the front wrote); `dune runtest front_lifecycle`: the store call by call against
`Session_requests`, its custody and reopening, approved requests run once on doubles of `PENDING` (and fail closed
on `Unwired`), the fence recovery on a scripted host (evidence, the terminal, the release retries and refusals, the
abandon path, an orphan); each of the eight handlers by the differential test named in its row above. Not run by
any test: the agent's identity (`_agent_mail_context`). Python removed at: final cutover.
## Front owners: agent mail wakes, push notifier, open queue

Three more owners of `server.py`'s in-process state, for the step where the front is the only server
(`web/mail_wake.ml`, `web/push_owner.ml`, `front_state/open_queue.ml`):

- `Mail_wake`: what `app["agent_wakes"]` and `app["pi_wakes"]` hold. The dispatcher's run loop
  (`Mesh_agent_wake.Dispatcher`) with its trigger and the lock `mutate` takes, the targets of `_agent_wake_live`
  built from the hub's event state (`Front_state.Idle_facts`, `Still_idle`), `wake_notify` (Pi stream, deferral
  without a finished turn, `notify_if`, `cancel_submit`), and the Pi connections (`Mesh_pi_wake`) with the NDJSON
  stream written as aiohttp's chunked `StreamResponse`. `Mail_routes` answers the ten agent mail routes that write
  the mailbox or hold a stream. `Claude_poster` is the Claude socket wake (`claudewake.Poster` with
  `wakestate.LineStore`'s `wake-lines.json`), `Codex_wake` the Codex `queue` wake (on unless `MESH_CODEX_QUEUE_WAKE=0`; the
  exact conversation from `/proc`, the process in a session of its own), and `Front_terminal` calls the trigger on a
  clean human-input lease release. `tests/web-front-wake-gaps-differential.test.ts` compares them with `server.py`.
- `Push_owner`: `vapid.pem`, `push.json` under one lock, the answer tokens (`ACTIONS`). `Push_routes` answers the
  five `/api/push/*` routes; `/api/push/act` checks a redeemed token against the listing and types the choice
  (`Push_keystroke`, `type_into`). `Push_watcher` is the notifier loop (`push_watcher`, `deliveries`: every 5 s,
  the listing's changes to every device, the answer buttons issued to the detailed ones) on a listing given to it,
  and `Push_https` its HTTPS client (`tls-eio`, the system's trust anchors through `ca-certs`, `SSL_CERT_FILE`
  honoured as OpenSSL does, no redirect followed, 15 s). `mesh-web` runs the notifier on its native listing; the test
  server runs it on a copy of `server.py`'s listing; `tests/web-front-push-watcher-differential.test.ts`
  compares what both deliver to a local push service, in a private network namespace.
- `Open_queue`: `opens.OPENS` and its incarnation tables, on the hub's owner (`Front_state.Open_record`,
  `Open_discard`, `Open_snapshot`). `Open_routes` answers the board open and refresh and the demo open agent routes.
  `Open_routes.writes` adds the routes that queue to it or publish on the hub's signal registry: the board writes
  (`G2_routes.write_routes`, which also holds `POST /api/demo-scene/@self/open-named`) and `POST /api/open`,
  `POST /api/stat` (`G3_routes.opens_routes`). `Front_state.Board_updated` publishes the signal and queues an
  agent's refresh as one request, `Open_document` and `Open_targets` are `api_open` and the read of `_mtimes`.
  `Front_listing_wiring` serves the queue in the listing's `opens`. `mesh-web` binds them with the listing only
  (`native_listing`): one owner of the queue and the registry, the one the pages read. While `server.py` still
  answers the kill and restore routes, its `_purge_board_open` empties its own queue, not the hub's; the listing's
  live filter drops a command of a session that is gone.

`mesh-web` binds these routes with its default composition (`native_wake`, `native_push`, `native_listing`), and
`server.py` behind it (`MESH_FRONT_OWNS_STATE=1`) runs no dispatcher and no notifier. A front without the composition
binds none of them: while `server.py` owns the state, its dispatcher claims the wakes in the same mailbox, its notifier
writes `push.json`, its listing reads its own queue, and a Pi stream must be held by the process whose dispatcher
writes to it. The test servers `web/test/front_wake_web.exe` and `web/test/front_push_web.exe` bind them
with no `server.py` behind; `tests/web-front-wake-differential.test.ts`, `tests/web-front-push-differential.test.ts`
and `tests/front-open-queue-vectors.test.ts` compare them with `server.py` and `opens.py`. Python removed at: final
cutover.

`Front_main.run` takes every optional native group (`native_listing`, `native_config`, `native_history`, `native_wake`,
`native_push` with `push_listing`, `native_events`, and `extra_native` for the lifecycle and session-action routes);
`mesh-web` passes the groups of its composition (`Front_composition.run`: the listing, the configuration, the wake and
push owners and the lifecycle routes; `native_events` off, `POST /api/event` being the listing's). `native_history` binds the four History reads and the delete on a liveness its caller gives
(the History test servers); the production composition binds the five History routes itself, on the listing
(`History_owner`), so `front_all_web.exe` does not pass `native_history`. The groups compose: on the listing hub the wake owner's trigger is the hub's `wake_trigger`, and
each route is bound by exactly one group (`POST /api/event` by the listing routes when `native_listing` is set, by
`State_routes.event_routes` otherwise).

## mesh-history

One process, one request per input line, one response per line; the protocol is documented in
`lib/mesh_history_protocol.mli` and driven end to end by `tests/history-db-protocol.test.ts`. The
database is `history.sqlite` in `MESH_CACHE_DIR` (default `~/.cache/session-mesh`), or the file
named by `MESH_HISTORY_DB`; it is created with mode 0600 in WAL mode, holds prompts and replies, and
is only a cache that the web server rebuilds from the transcripts (a corrupt file is set aside).

The same executable serves two more stores, one request per invocation on stdin: `--conversation-names`
(the conversation-name registry) and `--board-store` (the whiteboard store of `board_store/`, see
[Library: board_store](#library-board_store)).

- Operations: `hello`, `ingest`, `forget`, `list`, `detail`, `search` (`mode` is `text`), `cursors`,
  `stats`. An error response carries a `code`: `bad_request`, `busy` (database locked), `corrupt`
  or `db`; the process keeps serving.
- Search is full-text over chunk text and titles, ranked by bm25, one hit per conversation. A query
  is cut into letter and digit terms that are quoted and bound as a parameter, so FTS5 syntax typed
  by a user is plain text; every term must be in the same chunk, the last one also matches as a
  prefix. Accents and case are ignored (`unicode61 remove_diacritics`; level 2 needs SQLite 3.27,
  older libraries fall back to level 1).
- Schema: `schema_migrations` records the applied versions; `lib/mesh_history_store.ml` lists the
  migrations (version 1: `state`, `conversations`, `chunks` with the title as chunk -1, `tombstones`,
  the `chunk_fts` external-content index and its triggers). A database written by a newer build
  is refused. A vector table for semantic search is meant to arrive as migration 2.
- A source build needs the system's `libsqlite3` with FTS5 (the opam package `sqlite3`). The
  release executables carry their own SQLite instead: `scripts/build-sqlite.sh` compiles the
  pinned amalgamation (`scripts/bundle/sqlite.sha256`, FTS5 on, loadable extensions off) into a
  static library, and `scripts/bootstrap.sh` with `MESH_SQLITE_PREFIX` set points the `sqlite3`
  binding at it through `PKG_CONFIG_PATH`. The binary then links no `libsqlite3`, and every
  release platform has the same SQLite (3.54.1). `MESH_SQLITE_PREFIX` must name a directory
  dedicated to that build: missing, empty, or one `build-sqlite.sh` made before (it carries a
  `.mesh-sqlite-prefix` marker). Any other non-empty directory (a home, `~/.local`) is refused and
  left untouched; the script only replaces the three files it installs.
- `mesh-web`, which a release ships too (`bin/mesh-web` of a bundle, the assets
  `mesh-web-<platform>`), links zarith through its HTTPS client (`cohttp-eio`, `tls`, `x509`), and
  zarith links GMP. The release builds carry a static GMP the same way: `scripts/build-gmp.sh`
  builds the pinned release (`scripts/bundle/gmp.sha256`) into `MESH_GMP_PREFIX`, with the same
  directory rules (marker `.mesh-gmp-prefix`), and `scripts/bootstrap.sh` rebuilds zarith against
  it, then refuses a switch whose zarith is still linked against another GMP.

## Libraries: project_reads and work_api

`project_reads/` (`mesh_project_reads`) and `work_api/` (`mesh_work_api`) are libraries only (not wired
yet: `server.py` still serves these routes). They are the ports of the owner's read-only project routes:

| Library | What it is |
|---|---|
| `Project_artifacts` | `projectartifacts.py`: the request check, the native source scope, the board and pipeline selectors, artifact discovery and the reply of `POST /api/projects/artifacts/v1`. |
| `Project_issues` | `projectissues.py`: the request check, the pinned `github.com`/`gitlab.com` source, the issue projection and the reply of `POST /api/projects/issues/v1`. |
| `Portfolio` | `portfolio.py`: the session inventory, the closed contracts of the two observers, the bounded process runner and the diff selectors of `GET /api/portfolio/diff/{selector}`. |
| `Cli_runner` | `Reader.run`: a program in its own process group, bounded output, killed on every path out. |
| `Mesh_work_api` | `work_program`, `work_child_env`, `api_work` and `api_projects` of `server.py`, and the lookup of the work programs (`fsutil.helper_command`). |

Each reader takes the native host and the producer as values (`Project_native.host`, `Cli_runner.t`), so a
test double is a function. The vectors in `project_reads/test/vectors` and `work_api/test/vectors` hold what
the Python modules answer; `tests/project-reads-differential.test.ts` runs them through Python (it needs
`MESH_PYTHON`, a Python with aiohttp; `MESH_WRITE_VECTORS=1` rewrites the expected values from Python), and
`dune test project_reads work_api` runs the same files through OCaml. The Python modules and their tests are
removed when the route group is cut over to the OCaml server.

## mesh-board-mcp

The server reaches only the mesh of its own session: `@self` routes under
`http://127.0.0.1:$MESH_PORT/api/`, authenticated with the inherited `MESH_SESSION_TOKEN`
(`Authorization: MeshSession …`). It has no board-name, path, URL, cookie or master-token option,
never reads `MESH_SESSION`, and never sends a session identity supplied by an agent.
`MESH_SESSION_TOKEN` is required; `MESH_PORT` defaults to `7690` and must be a TCP port.

It advertises five grouped tools and the standalone agent guide. Call a group without arguments
or with `{"action":"describe"}` to list its actions and schemas. See the
[Deck MCP migration guide](../docs/deck-mcp-migration.md) for call examples.

- **`whiteboard` (9 actions)** reads and replaces the session's Excalidraw document with a
  compare-and-swap `version`, opens or refreshes it in the page, and exposes the revision
  history, diff, restore and latest change.
- **`demo` (11 actions)** covers creating, updating and opening the session's declarative
  demo, and listing its revisions. For named demos it also covers listing, reading and restoring.
- **`mail` (6 actions)** lists peers and the inbox, reads, sends, replies to and acknowledges a
  message. Message text is untrusted data.
- **`session` (5 actions)** lists account aliases, asks the owner to create or restart a session
  or switch accounts, and reads request status. The owner approves each request in the page.
- **`control` (2 actions)** inspects the current session's state, launch settings and available
  settings controls. It can request an owner-approved Codex or Claude Code resume with a selected
  model or reasoning effort. Observed inference settings are reported separately.
- **`agent_guide_read`** returns the agent guide built into the program. It takes
  no argument and sends no request to the mesh. `lib/agent-guide.md`, the embedded text, is a
  byte-for-byte copy of `../docs/agent-guide.md`, kept in this directory so the package builds on
  its own; `tests/agent-guide-copy.test.ts` fails when the two differ.

After the bootstrap, run it by hand with
`opam exec --switch="$MESH_OPAM_SWITCH" -- mesh-board-mcp`.

### Legacy MCP clients

The server selects mcp-kit's explicit legacy response policy once per MCP connection. A client
negotiating protocol `2025-06-18` receives the strict standard response shape: initialization,
tool listing and tool results omit the newer `resultType`, `ttlMs` and `cacheScope` extensions.
Other legacy versions keep the mcp-kit `Modern` profile. This is a protocol-version policy, not a
client-name special case.

It also serves the static resource `mesh://compatibility/matrix`, a generated feature ×
protocol-profile diagnostic: it describes the three wire profiles the server supports and which
outputs each receives. It is not derived from a client-provided name or version, grants no
capability, and exposes no board or session identity.

## Library: g5_routes

`g5_routes/` holds the pure cores of the accounts and config routes of `server.py` (route group
G5), as typed libraries with no server wiring and no subprocess. The Python code stays in use
until the OCaml front server replaces its callers; it is removed at the G5 cutover.

| Module | What it is |
|---|---|
| `G5_ids` | `Account_id`, `Profile_id`, `Digest`, `Folder`, `Backend`, `Confirmation`: values checked by pattern, built only by their check. |
| `G5_json` | Reading a body (`json.loads`, last repeated key wins) and a helper envelope (no repeated key at any depth) through `Mesh_jsonl_value`; `json.dumps` layout for the replies. |
| `G5_http` | The reply a handler gives (status, body, `no-store`, `Retry-After`, cookie), aiohttp's exception texts, `Content-Type` as aiohttp reads it. |
| `G5_accounts_route` | `api_accounts`: the order of checks, the closed set of helper operations by authority (`Invocation`), `_profile_envelope` with every shape check, the managed-launch and provision-capabilities replies. |
| `G5_config_route` | The elevation window (clock and nonce passed in), `_bounded_json_object`, elevate, revoke, and the launch and launch-options decisions around the write. |
| `G5_aliases` | `_valid_account`, `_valid_launch_profiles`, the protected-folder history, the alias projection, `with_account`, `_profile_launch_context`, the OpenCode transfer receipt. |
| `G5_config_view` | `_config_host`, `launch_projection`, `runner_settings_projection` and what `api_config` adds to the report. |

`dune runtest g5_routes` replays the vectors of `g5_routes/test/vectors`, which
`tests/g5-routes-vectors.test.ts` regenerates from `server.py` (`MESH_WRITE_VECTORS=1`; it needs a
Python with the server's dependencies, `MESH_PYTHON`).

In `mesh-web` (`web/g5_accounts_front.ml`, opt-in front), `G5_accounts_route` answers the twelve
`/api/accounts/*` routes, running `mesh-profile` as `server.py` runs it (closed arguments, the same
three environment variables, the first line of output, its own process group killed afterwards).
Without the configuration owner (`native_config`), the five `/api/config` routes stay forwarded: the elevation window and
the launch settings they read and change are then `server.py`'s memory. `mesh-web`'s default composition binds them. The busy
counter and the helper slots are the configuration owner's (`Front_config`). `tests/web-front-g5-differential.test.ts` compares the answers and the
helper's arguments, environment and input with `server.py`'s.

## Library: front_config (configuration owner) and the front's file routes

`front_state/config/` (`mesh_front_config`) is the configuration state `server.py` keeps in memory: the elevation
window (`ELEVATIONS`, `ELEVATION_FAILURES`), the launch settings in force and their revision, the owner's stored
agent options (or the error that makes every launch refuse), `LAUNCH_WRITE_LOCK`, the accounts cache (`_ACCOUNTS`:
the declared aliases, their launch profiles, the state of `accounts.json`, the protected folders) with the lock that
makes its refreshes run one at a time, and the account helper's four slots and busy counter (`ACCOUNTS_SLOTS`,
`ACCOUNTS_QUEUE`), shared by the account routes, `GET /api/config` and the managed launches. As in `front_state`, one
owner fiber holds the values and answers a closed GADT of requests (`Front_config.request`); the owner does no I/O.
The files are written by `launch_settings` in a system thread under `with_write_lock`, and the new values are applied
before the lock is released; the lock stays usable after a failed write, and a write is not cancelled between the
file and the owner. A second fiber refreshes the account protection at start and 5 s after each refresh ends
(`server.py`: at start and at each listing round), so the aliases' login files are in the deny list without a
document being viewed. `mesh-web` runs this owner in every configuration: the view routes and the account routes,
which it binds, keep their cache and helper slots on it.

`web/config_routes.ml` answers `GET /api/config`, `POST /api/config/elevate`, `/elevate/revoke`, `/launch` (and its
runner settings form), `/launch-options`, `GET /api/dirs` and `POST /api/dirs/recent` on that owner; the report is
`Config_report` and `Config_host` (the PTY host's process, by `SO_PEERCRED`, and its `list`), and the client version is
`Client_version` (carried unchanged from the interface-page change). Before a folder is judged or shown, the account
protection is refreshed and awaited. `mesh-web` does not bind these seven routes: `server.py` keeps its own copy of
the launch settings and agent options, which every launch reads (`/api/new`, the session actions, restore), and
writes the runner settings file after `/api/new` under its own process-local lock, so a write answered by the front
would not reach it. They move together with the launch routes (below). The test server
`web/test/front_config_web.exe` binds them, with `accounts-protected.json` written as `server.py` writes it (the
front alone is then the server); `tests/web-front-config-differential.test.ts` compares a sequence of requests with
`server.py` (a PTY host stand-in and an alias program on each side), with the files written after each.
`front_state/config/test` checks the elevation window's time bounds and the background refresh on injected clocks.
`launch_settings` gains `read_runner_settings` and `write_runner_settings` (the operator name, NFC with uunf).

What the launch routes use when they move (the interface, in `front_config.mli`): the launch settings
(`Front_config.Launch`) and agent options (`Options`) read at each launch, never cached by the route (`allows_cwd`,
`stored_options`, `Options.error` refusing); `_record_recent_folder` under `with_write_lock`; an alias launch, a
restore or a switch refreshing the accounts first through `View_accounts.refresh` (the same refresh as the background
one), then reading `Accounts`; a managed launch taking a `helper_slots` slot and counted in `helper_pending`;
`api_logout_all` sending `Clear_elevations`. At that flip, `mesh-web` binds `Config_routes.routes` (with its report)
in place of forwarding, and its account protection becomes the history file's writer.

`web/files_routes.ml` answers `POST /api/upload` and `POST /api/external-open`, which hold no state of `server.py`:
`mesh-web` binds them. `Upload_store` keeps `_store_upload`'s day directories, exclusive numbered names and cleanup
without following links (`mesh_web_upload.c` opens a directory with `O_NOFOLLOW`); `External_url` follows
`urllib.parse.urlsplit` of Python 3.12. `Py_unicode` gives Python 3.12's `\w` and the NFKC check of a network
location from `uucp` and `uunf`, clamped to Unicode 15.0; `tests/web-front-files-differential.test.ts` compares both
routes with `server.py` (the uploads tree and the opener's arguments included) and both tables with Python 3.12 over
every code point. Python removed at: final cutover.

## Sign-in routes on the front

`web/signin_routes.ml` answers `GET /login`, `POST /login`, `POST /api/logout` and `POST /api/logout-all` on
`Legacy_owner` (the master token, the `mesh_auth` cookie and the cookie generation), with its own cache of the
generation file: a logout-all replaces the file, and the admission's cache reads it again on its next request. A
refused token waits one second, as `asyncio.sleep(1)`; there is no lockout. The form of `POST /login` is read as
`request.post()` reads a URL-encoded body; a multipart form is not read (its form has no token), a compressed body is
not decompressed, and a charset outside UTF-8, ASCII and Latin-1 is a 500. The logout-all closes the front's terminal sockets
with 1008 `logout` and forgets the configuration owner's elevations.

`mesh-web`'s default composition (`Front_composition.mesh_web`) binds the four routes (`native_signin`). Behind it,
the credentials have one writer each: `server.py` creates the master token at its first start (`mesh-web` starts after
it and reads it), and `mesh-web` is the only process that raises the cookie generation while the pair runs
(`mesh-logout-all` raises it itself only when no mesh answers); either process may still create the file at 0 when
it is absent or replace a damaged one with a clock-based value, which refuses every cookie. `server.py` binds none of the four routes; it reads the
token and the generation file, again whenever the file changes, to check each forwarded dictation request, so a
logout-all on `mesh-web` revokes a cookie on both sides at once. One deviation from `server.py`'s `api_logout_all`: the
dictation worker's principal is not confirmed at the logout-all but at the next dictation request, which confirms it
before any transfer (`_sync_dictation_principal`); a request with a revoked cookie is refused by both processes
before that. A front without the composition forwards the four routes, and `/api/logout-all` closes the front's sockets
on a 2xx. The test server `web/test/front_signin_web.exe` binds the four routes alone;
`tests/web-front-signin-differential.test.ts` compares them with `server.py` on it and on the production composition
(`front_production_web.exe`), refused tokens, cookie attributes and the revocation sequence included, and
`tests/web-front-cutover-pair.test.ts` signs in and out of all devices on the deployed pair.

## Libraries: webpush, session_state and discover (G7a)

Three libraries (`webpush/`, `session_state/`, `discover/`, plus `py_json/`, Python's `json.dumps`) port the pure cores
of `webpush.py`, of two state machines of `server.py` and of `discover.py` ahead of the OCaml front server, so that
the cutover of the group "session state and notifications" (`/api/sessions`, `/api/event`, `/api/flow/events`,
`/api/push/*`) only has to wire them. None does I/O except `Webpush.Files` (two files, atomic write, mode 0600); time
and randomness are arguments; no module keeps global state. Python removed at: the G7a cutover (`webpush.py`, the
two state machines of `server.py` and `discover.py`, with their tests).

| Library, module | Python | What it holds |
|---|---|---|
| `mesh_webpush`, `Webpush` | `webpush.py` | RFC 8291 encryption (`Encrypt`, padding buckets), VAPID JWT and the key file (`Vapid`, `Vapid_key`), the endpoint allowlist (`Endpoint`), subscription parsing (`Subscription`), the `push.json` records (`Subs`: bounded to 20, `detail` flag), the send loop over an HTTP transport argument (`Deliver.Make`), the answer buttons (`Actions`, `deliveries`). |
| `mesh_session_state`, `Hook_event` | `_event_body`, `_event_record` | The v0 envelope of `POST /api/event`. |
| `Event_state` | `EventState` | The winning event per token incarnation: ordering, token bucket, deduplication, foreign events, Pi sequences, idle evidence, the shadow comparison. |
| `Reported_state` | `_apply_reported_state`, `_apply_copilot_hooks` | What the hooks reported, applied to a described mesh. |
| `Sessions_state` | `SessionsState` | Generations, marks, removals and the exact text of `GET /api/sessions`; membership, the round's host bookkeeping and the wait condition. The asyncio events, the host reads and the listing stay with the caller. |
| `mesh_discover`, `Process_table` | `discover.py` (`/proc`, host rows) | The process table, `/proc/<pid>/stat`, the PTY host's rows and facts, and `SOURCE`/`HOST`: the PTY host is an argument of `Host_source`, which breaks the `ptyhost` / `discover` import cycle. |
| `Agents` | `is_agent`, `session_agent`, `foreground`, id rules, `drop_duplicate_guessed_ids` | Which process of a terminal is an agent, and the conversation ids accepted. |
| `Transcript` | `_claude_transcript`, `_codex_rollout` and helpers | What a Claude transcript and a Codex rollout say of the conversation, from lines read by the caller. |

Types that make a state unrepresentable: `Webpush.Endpoint.t` is built only by the allowlist, so `Deliver` cannot POST
elsewhere; `Subscription.t` holds canonical base64url keys of 65 and 16 bytes; `Hook_event.t` is private and built only
by `of_body`, so an event in the state always has its date within bounds, a valid id and a bounded detail;
`Event_state.Incarnation.t` pairs the name with the token's nonce; `Agents.kind` is closed and matched exhaustively.
What is only checked at run time: the shape of a `Sessions_state` row (an object with a name), the `SOURCE` contract,
the JSON of a described mesh.

Not stricter than Python, except where listed. Differences on inputs the server can meet:

- webpush: a `p256dh` or `auth` that is a JSON list or object is refused (Python decodes the `repr` of a list holding the
  base64 text); the ECDSA signature uses the deterministic nonce of RFC 6979 and is not blinded (Python's nonce is random;
  both verify); the VAPID PEM must be the PKCS8 form that `cryptography` writes for P-256 (another encoding that
  `cryptography` reads is `Unreadable_key`, and the file is never replaced); an empty port (`https://host:`) is accepted
  as Python 3.11 and later does; the base64 decoder follows CPython 3.14 for padding inside the text (3.11 and 3.12 stop
  at the first complete padded group; the vectors keep `=` to the end of the text, where all agree); `send_all` sends one
  subscription after the other where Python gathers them (the outcomes do not depend on the order).
- hook events: nesting past 512 levels is refused (Python's limit is its stack); an escaped lone surrogate reads as
  U+FFFD where Python keeps it, so a `detail` holding one is accepted here where Python's `.encode` refuses it (laxer,
  and the value is stored valid); `NaN`, `Infinity` and `-Infinity` are refused by a pre-scan of the text (Python's
  `parse_constant`), anywhere outside a string; `expose` raises on an entry without a name, as Python's `KeyError` does.
- discover: `Proc_stat.parse` returns `Error` on a malformed line where `read_stat` lets `ValueError` escape; a Claude
  user text block whose `text` is not a string is skipped where Python raises `TypeError`; a line nested past 1000
  levels is skipped (Python 3.12 and later parse deeper); `int()` of non-ASCII digits is not reproduced.

`dune runtest ocaml/webpush ocaml/session_state ocaml/discover` replays the vectors of each `test/vectors`, which the
real Python modules produced (`server.py` with its clocks and its random token replaced, `webpush.py`, `discover.py`);
`tests/webpush-vectors.test.ts`, `tests/session-state-vectors.test.ts` and `tests/discover-vectors.test.ts` regenerate
them with `python3 -I` from a scratch directory and compare them with the committed files (`MESH_WRITE_VECTORS=1`
rewrites them). The ECDSA signatures of the VAPID vectors are random in Python: the OCaml test verifies them instead of
comparing them.

Not ported: the codex rollout matching (`_CodexView`, neighbours, open rollouts), the Pi, OpenCode, Gemini, Agy,
Copilot and Vibe `*_info` readers (files and SQLite), the transcript tail and parse caches, the rollout meta file,
`describe` and `external_sessions`, the listing itself (`_listing`, `_list_sessions`), `api_event`'s PTY-host effects,
and the routes. The push watcher's loop is `web/push_watcher.ml` (see "Front owners").

## Library: observability

`observability/` (`mesh_observability`) ports `observability.py` ahead of the OCaml front server: the current-only,
privacy-preserving CPU and resident-memory observation of mesh agent sessions that the listing adds to the
`management` field of `/api/sessions` (`server.py` calls `observability.enrich`). Nothing is persisted and no argv or
transcript is read. The clocks, the process table, the association of a shell with its agent and the reads of `/proc`
are arguments (`Collector.EFFECTS`, `Procfs.FS`); the library keeps only the memory-only baselines and cached samples
of a `Collector.t`. Python removed at: the cutover of the listing route (`/api/sessions`), with `tests/test_observability.py`.

| Module | Python | What it holds |
|---|---|---|
| `Collector` | `Collector`, `enrich` | Tracking (at most 200 identities, sorted), the before/after process-table witnesses, the 10-second cache, the CPU rate between two samples, the lifecycle duration and the `metrics` and `observability` members of the answer. |
| `Metric` | `_metric` | The only metric shape: closed state, source and reason. |
| `Procfs` | `_read_process`, `_read_start_ticks`, `_parse_stat` | Reads of `/proc/<pid>/stat` and `statm` through `FS`, with the incarnation checked before and after. |
| `Session_agent` | `_comm_only_session_agent` | The direct Claude or Codex of a terminal session by `comm`, never by argv. |
| `Pytext`, `Num` | `str.split`, `int()`, int/float arithmetic | The Python text and number rules the above rely on. |
| `Real`, `Wire` | | The machine's `/proc`, `sysconf` and platform (one small C stub); the shared strict decoder and `json.dumps`. |

The listing producer calls `Collector.enrich` on the decoded `raw` (the PTY host's session list) and `management` objects
where `server.py` calls `observability.enrich`, with the effects of `Real` and the producer's own clocks and process
table. Types: `Metric.t` makes a state, source or reason outside the closed sets, an observed metric without a value, a
date or a window, and an absent metric with a value unrepresentable; `Num.t` is finite; `Pid.t` is positive; `Agent.t`
is `Claude | Codex`; `Procfs.Start_ticks.t`, `Cpu_ticks.t`, `Rss.t` and `Clock_hz.t` are validated where Python validates
them. Only checked at run time: the shape of the JSON rows (as in Python they are read with `dict.get`), and the
integers of a `Procfs.Reading.t`, which `Collector` validates as Python does.

Not stricter than Python, except where listed. Differences on inputs the listing can meet:

- an integer of 62 bits or more in a field the module reads (`created`, `time`, `pid`, a reading) is read as "not a
  usable number" (Python's integers have no bound); a CPU tick count above 2^53 is `procfs-unavailable` (Python's exact
  division and a float division can differ in the last bit: 2.8 million CPU-years at 100 Hz);
- a lifecycle duration that is not finite (the difference of two huge floats): Python's `_metric` raises `ValueError`
  and the listing fails; `Collector.enrich` returns `Error Non_finite_metric` and the caller decides;
- `now` and `monotonic` are floats (an integer `now` would print without a fraction in Python);
- a page size that is not positive makes a reading `None` (Python multiplies; `sysconf` never says so).

`dune runtest ocaml/observability` ports `tests/test_observability.py`. `tests/observability-differential.test.ts` runs
the real module and `ocaml/observability/test/observability_probe.exe` on the same scenarios (fake process tables,
associations, readings and start ticks, odd values, wedged readers as failing reads, `/proc` layouts built in a temporary
directory with Python's `open` redirected to it, and a real process) and compares the enriched listings byte for byte
and every call made to an effect.

## Dependencies and pins

The dependencies are declared in `dune-project`; `session_mesh.opam` is generated from it.

- **Every program:** OCaml 5.3, dune 3.24 or later, `yojson`.
- **`mesh-ptyhost`:** `eio` and `eio_main` 1.4 or later, `cstruct`, `mtime`, `digestif`.
- **`mesh-board-mcp` and `mesh-read`:** `mcp-kit` newer than 0.2.0; `mesh-board-mcp` also uses
  `cohttp-lwt-unix` (with `cohttp`, `cohttp-lwt`, `lwt`, `uri`) and, for demo scenes, `uutf` and
  `uucp`.
- **`webpush/`:** `mirage-crypto` and `mirage-crypto-ec` (AES-GCM, P-256 ECDH and ECDSA), `digestif` (HMAC), `base64`.
- **`mesh-web` (`web/`):** `cohttp-eio`, a test dependency in `dune-project` while nothing starts `mesh-web` by
  default (the library is built only where it is installed); for the push notifier's HTTPS client, which is
  production code, `tls-eio`, `tls`, `ca-certs`, `domain-name` and `mirage-crypto-rng`, runtime dependencies.
- **`project_reads` and `work_api`:** `eio` and `eio_main`, `digestif` (source digests and diff-selector MACs), `base64`, `ptime` (the `observed_at` of an issue page).
- **Libraries checked by the tests:** `base64` (demo artifacts).
- **Tests only:** `alcotest`, `qcheck-core`, `quint-connect` 0.3.0 or later (the opam package that installs the `ocaml-quint-connect` library).

`scripts/bootstrap.sh` pins two packages in the switch it uses; everything else comes from the
opam repository at the commit fixed in `scripts/release-pins.sh`, which the bootstrap selects for
that switch only (repository `session-mesh` in the opam root), whatever the host's own
repositories hold:

- `dune` to 3.24.2, so that the dependency phase does not upgrade it;
- `mcp-kit` as `0.2.0+pin`, to a public source revision: `mesh-board-mcp` needs an API newer than
  the 0.2.0 release (response policy, compatibility resource).

The exact revision is in `scripts/bootstrap.sh`. The `mcp-kit` pin is provisional, until a release
has that API. `quint-connect` (ITF replay of the PTY host lifecycle) comes from opam; a switch
prepared by an earlier version still pins `ocaml-quint-connect` to a Git revision, and the script
removes that stale pin because the two packages conflict.

## Build and local verification

`scripts/test-local.sh` runs the complete local suite and calls `scripts/bootstrap.sh` for the
OCaml part. For an OCaml-only iteration, run the bootstrap directly; it creates the switch with
OCaml 5.3 from the pinned repository when it does not exist. An existing switch must use OCaml 5.3
and already read only the pinned repository, or only the `session-mesh` repository of an earlier
run, whose URL then follows a changed pin (the former URL is printed to undo it); the bootstrap refuses to change the repositories of
another existing switch, unless it is the checkout's local switch `_opam/` (CI) or
`MESH_OPAM_SELECT_PINNED=1` is set, in which case it prints the command that restores them:

```sh
MESH_OPAM_SWITCH=session-mesh bash scripts/bootstrap.sh
```

Without `MESH_OPAM_SWITCH` the current opam switch is used, under the same rule. The bootstrap
installs the pins above and the package's dependencies and test dependencies, builds and tests the package, then installs
`mesh-ptyhost`, `mesh-board-mcp`, `mesh-read`, `mesh-platform`, `mesh-history`,
`mesh-logout-all`, `mesh-open`, `mesh-profile`, `work-read`, `work-mcp` and `work-write` into that switch.
`bash scripts/bootstrap.sh --install-only` installs the same dependencies but runs no test.

The OCaml wire interop and lifecycle tests start `mesh-ptyhost` through the Dune target
`mesh_wire/test/ptyhost_harness.exe`. The harness uses the executable named by
`MESH_PTYHOST_CMD` or finds `mesh-ptyhost` on `PATH`. It runs the host in a private runtime
directory and cleans up when the test client closes its end of the lifetime pipe.

The default bootstrap checks that the interpreter named by `PYTHON` (or `python3` by default)
provides `pytest` before installing anything. `scripts/test-local.sh` creates a `.venv/` for this.

On macOS the suite runs except for these parts, each skipped with a printed reason or not built:
the live checks of the Linux backend against the running kernel (the macOS backend has its own),
the `mesh-platform` CLI cases that need `/dev/full` or Linux executables, and the two host checks
that read another process's working directory and environment through
`/proc`. Host tests put their scratch directories under `/tmp` when the temporary directory is too
long for a socket path (the default macOS one is).

On macOS, with neither `MESH_RUNTIME_DIR` nor `XDG_RUNTIME_DIR` set, `mesh-ptyhost` uses
`~/Library/Application Support/session-mesh/run` (the home directory of the user database, not
`$HOME`), creating `session-mesh` and `run` with mode 0700; on Linux the default stays
`/run/user/<uid>`. `MESH_RUNTIME_DIR` overrides both. `mesh-platform runtime-dir` prints the
directory and its source (`macos_default` for this one); the rules are in
[Replacing the PTY host](../docs/operations.md#replacing-the-pty-host).

### Quint lifecycle fixture

`npm run check:ptyhost-lifecycle` uses the lockfile-pinned Quint `0.32.0` to typecheck
`mesh_wire/test/ptyhost_lifecycle.qnt`, generate its one fixed-seed ITF trace through Quint's local
TypeScript backend, remove only volatile Quint metadata, and compare the remaining public fields
with the checked-in `ptyhost_lifecycle.itf.json`. Every Quint invocation receives a fresh empty
`QUINT_HOME`; the checker rejects any file left there, so it cannot fall back silently to Quint's
Rust evaluator or a downloaded executable. The fixture records the source SHA-256, and the checker
rejects a source/fixture mismatch. The OCaml test replays that ITF; it does not parse Quint source.

Quint declares `adm-zip` as a vulnerable `^0.5` dependency. The npm override in `package.json`
pins that development-only copy to `0.6.1`. This adds no runtime dependency to the mesh.
