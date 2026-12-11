# Changelog

All notable changes to session-mesh. Versions follow [semantic versioning](https://semver.org/);
before 1.0, a minor version may change behaviour.

## Unreleased

The entries of changes merged since the move to changelog fragments are the files of
[changelog.d/](changelog.d/) until the next release is cut; see
[docs/changelog-fragments.md](docs/changelog-fragments.md).

## 0.3.0

Session Mesh now runs on the native OCaml web server; its server code and tests no longer contain Python.

- **A program can copy to the clipboard with OSC 52.** Write requests for the clipboard are
  honoured for the focused pane while copy on select is on, up to 256 KiB. Queries are never
  answered. See [Features](docs/features.md).
- **Sync pinned sessions across devices.** Pins are shared by default on the same Mesh, with a
  device-only option and visible scope controls.
- **A "Local clients" panel in the page for the local session extension.** Shown only while the
  extension is on, it lists the programs waiting to pair (code, the name they gave, and an
  unverified hint of their process and session) to approve or refuse, and the paired clients, to
  grant a session (listing, output, history) or revoke them. A session a local client reads now
  shows an eye and the number of readers. See
  [The local session extension](docs/operations.md#the-local-session-extension).
- **A local session extension for other programs of your user, off by default.** With
  `MESH_LOCAL_EXTENSION=1`, `mesh-web` serves a `0600` Unix socket where a program pairs once
  you approve it, then lists the session incarnations you granted it and reads their output,
  their history only with a right of its own; a revocation ends its streams before it is
  acknowledged, and a logout of every device forgets paired clients. See
  [The local session extension](docs/operations.md#the-local-session-extension).
- **Agents can watch an approved GitHub pull request or GitLab merge request.** The opt-in
  connector reports new comments and status changes to the registering session.
- **A transport adapter that cannot serve documents gets a clear message instead of a page load.**
  Under `documents: "unsupported"`, the document, whiteboard and demo panes and the Projects
  document panel say that documents cannot be shown over this connection. A reload, "Open in an
  external tab" and Ctrl/Cmd-click on a path are refused with the same message, and nothing is
  loaded from the page's origin. The local mesh (`same-origin`) is unchanged. The limits are listed
  in `static/transport-contract.ts`.
- **A transport adapter can show documents in their pane without the page loading them from its
  origin.** Under `documents: "request"` (off unless an adapter declares it), a file, a rendered
  Markdown file, an HTML page without its scripts, or a static demo scene is read through the
  adapter (at most 4 MiB) and shown in a frame with an empty sandbox and its own
  Content-Security-Policy. Its links and images are not followed, and the frame says so; an SVG
  file is shown as its source. Images, PDFs, the whiteboard and interactive demos are refused with
  a message, as are new tabs. The local mesh (`same-origin`) is unchanged. See
  `static/transport-contract.ts`.
- **Arrange pinned conversations by dragging.** Use the grip with a mouse, touch or the
  keyboard to reorder pins in Sessions. The chosen order survives reopening the panel and
  reloading, without changing the conversations or their scope. See [Pins](docs/features.md).
- **Connectors can add links to a session's Info panel.** An enabled connector can show an
  authorized link for the current live session in the terminal pane.
- **Session Info links to watched pull and merge requests.** Each authorized watch shows its
  repository and number, with the title available after a successful forge read.
- **Transport adapters can declare scoped session listings.** The UI now distinguishes sessions that
  leave a scope from sessions that end and hides explicitly revoked incarnations. Adapters can also
  declare output-only terminals. These keep output and history visible while disabling input and
  resize frames. A silent host report preserves attached panes, and a same-name replacement binds
  the pane to its new incarnation.
- **The Claude configuration notice can be dismissed.** A new button hides it in this browser
  for the reported layout (state and default layout); it comes back if the layout changes.
- **A History conversation can be resumed under a named account.** History now also indexes the
  Claude and Codex conversations kept in the account profiles' folders. When a conversation is also
  kept in an account's folder, its card offers a choice of account (default: no account, as before),
  and `POST /api/history/resume` accepts an optional `account`: the session starts in the folder the
  transcript names, bound to that account's profile; a conversation not in the account's folder is
  refused with 409.
- **The whiteboard store is native.** Whiteboard documents, their history and restore are served by
  the `mesh-history` helper, which source installs must already provide for conversation names.
  While it is missing or failing, restoring a lost session from the page is refused and the offer
  keeps its whiteboard for a retry. See [Operations](docs/operations.md).
- **Changing a session's account starts from a dropdown on its badge.** The destination list opens
  under the account badge (a bottom sheet on a phone) and a small confirmation states the session,
  the current and the new account before anything is sent; the account-selection dialog is gone.
- **Dictation runs in the native web server.** Whisper requests continue to work after the Python server is removed. Set `MESH_WHISPER_*` in `web.env` on Linux or in the web job's `EnvironmentVariables` on macOS; `MESH_NODE` is an optional override. See [Whisper dictation](docs/operations.md#whisper-dictation).

- **New Claude Code sessions start in its fullscreen renderer.** Sessions already started keep
  their renderer when restored, whatever `MESH_CLAUDE_TUI` says later; the variable governs new
  launches (`default` restores the classic renderer). A `tui` in the command's own `--settings`
  is kept. See [Configuration](docs/configuration.md).
- **The Mesh web service and release bundles no longer need Python.** `mesh-web` serves the interface; bundles contain the native programs and Node, with no Python runtime. Existing supported installations migrate to the native web service, while unsupported service settings are refused before changes. The installer refuses `--pair disable` and rollback to a release that requires the legacy Python backend; see [Pair mode](docs/operations.md#pair-mode-mesh-web-alone).

- **The Codex `codex queue` wake is on by default.** A Codex session whose conversation the mesh
  knows exactly is woken with a fixed line when agent mail arrives, without typing into its
  terminal. Set `MESH_CODEX_QUEUE_WAKE=0` in the web server's environment to turn it off; only the
  exact value `0` does. A conversation is woken at most once every 5 seconds; a wake inside that
  window is retried shortly after. See
  [Waking Codex with codex queue](docs/operations.md#waking-codex-with-codex-queue).
- **Deleting stored demos no longer needs Python.** The maintenance command is now a native
  program, `mesh_demo_maintain_main` (run from a checkout with `dune exec`), with the same `list`
  and `delete` commands and the same refusals, with one addition: `--created` and
  `--expected-current` take plain decimal numbers only, so a value with underscore separators
  (`1_700`), which the Python script accepted, is now refused. See
  [Deleting stored demos](docs/demo-scene-v0.md#deleting-stored-demos).
- **More space for content on phones.** The top toolbar is removed, edge swipes open Sessions
  and Panes, and visible controls keep both reachable without gestures. Actions moves into
  Sessions; workspace groups with a single tab reclaim their tab-strip space. See
  [Phone](docs/features.md#phone).
- **`scripts/agy-setup.sh install` no longer needs Python.** The Antigravity plugin is written by
  `mesh-platform agy-plugin`, found beside the board bridge, on `PATH`, in the release or in the
  development switch (`MESH_MESH_PLATFORM_CMD` names it explicitly).
- **Linux migrations can carry simple legacy web drop-ins.** With `--migrate-dropins`, simple
  `Environment=NAME=VALUE` assignments and `UMask=0077` move to the native web service; unsupported settings
  still stop before changes, and a failed health check restores the previous unit and settings.
- **Mesh no longer skips Codex's hook review.** Codex sessions started or restored by Mesh show
  Codex's own prompt for a new or changed hook and wait for an answer. See
  [Codex hooks](docs/operations.md#codex-hooks-trust-once-per-codex-home).
- **The Version section of the Configuration dialog names the release that runs.** It now shows
  the release (the tag or nightly name of the installed bundle, or "development" for a source
  checkout), the short source revision, the version this page was loaded with, and whether the
  page is up to date or needs a reload, before the installation folder.
- **Fonts and scripts under `/static` have consistent content types.** The native web server sends `font/woff2`, `font/ttf`, `text/javascript` and `text/markdown` for the corresponding assets.

- **The terminal microphone stays available while an agent is working.** Edit the transcript
  before sending it yourself. See [Voice dictation](docs/features.md#voice-dictation).
- **A terminal pane no longer keeps a retained-input banner after a lost delivery receipt.** When
  the receipt of a write is lost (for example across a web service restart), the pane drops its
  retained copy by itself once the attachment is confirmed and continues on a fresh input
  attachment. The input is never sent again; unsent text goes back to the editor when it can,
  otherwise a short notice says it was not sent.
- **"Link an old session to a profile" lists saved Claude sessions.** The offers now name the
  conversation a restore would resume, read from the identity registry first, instead of the
  snapshot's id, which a saved Claude session does not carry. A conversation the registry cannot
  settle (contested or unknown) is not offered, and the confirmation compares the same resolved
  conversation.
- **The account badge offers a switch on default-account Claude and Codex sessions.** A fresh launch
  on the default account stored no context revision, so the badge never found one to switch from.
  The listing now derives it from the server environment; the switch route still compares it with
  the agent process's own default context and refuses when they differ.
- **A default-account Claude or Codex session whose conversation is gone restores as a shell.**
  Since the default account's context became part of the offer, such a restore was refused and the
  session could only be discarded. It comes back as a plain shell again when the transcript is
  missing from a default account folder that can be read; otherwise the offer is kept. See
  [Restoring sessions](docs/operations.md#restoring-sessions-after-a-pty-host-restart).
- **A second server on the same configuration directory no longer cancels a running session
  action.** `server.py` and mesh-web take an exclusive lock on `session-requests.sqlite3.lock`
  before opening the session-request store; a second one exits with "refusing to start: another
  process owns the session-request store" instead of marking the first one's action as unknown.
- **Keep default configuration consistent at creation and restore.** Claude retains its implicit
  or explicit global configuration layout; Codex retains the selected `CODEX_HOME`. New sessions
  record this choice, and ambiguous older Claude bindings are refused before launching. At startup,
  Mesh detects the conventional legacy and redirected files and offers local migration guidance
  without reading or modifying their contents. See
  [Claude configuration migration](docs/operations.md#claude-global-configuration-migration).
- **Copy on select works in Firefox.** The clipboard is now written inside the mouse release
  itself, with a synchronous fallback, instead of from a timer that Firefox refused. A refused
  copy shows its notice each time (at most once every few seconds), not once per page load.
- **Smaller fixes to terminal copy.** The notice shown when the browser refuses a copy requested
  by a program names the Option key on macOS (Shift elsewhere), a copy requested by a program
  keeps a leading byte order mark, and a program that asked for focus reports no longer receives
  a spurious focus-out and focus-in pair when the page copies with the legacy command.
- **A terminal pane no longer stops showing output after its connection drops.** When the PTY
  host refused to resume the pane's input actor, because it still held the previous attachment
  of a socket it had not seen close (for example after a network change), the pane kept its
  last screen until the page was reloaded. A pane with no retained input and no unfinished
  draft now opens one fresh actor by itself.
- **A line entered as a terminal reconnects waits for the correct session.** Mesh keeps the text
  until the terminal confirms its binding, then sends it once to that session.
- **The native web server lists a wake nobody followed as unconfirmed.** `mesh-web` now reports
  `wake_unconfirmed` on a session of `GET /api/sessions` whose Claude or Codex wake line was not
  followed by a look at the inbox, as `server.py` does; the field was always absent, so the page
  never showed the unconfirmed state.
- **A pin switch in one tab no longer overrides a newer unpin in another tab.** A pin that was
  staged to stay on this device is preserved when a concurrent removal fails.
- **Pin scope changes follow the latest server state.** A stale pin response no longer settles a
  switch, and a confirmed removal does not restore a staged shared pin.
- **An unpinned shared session stays unpinned across tabs.** Delayed pins refreshes can no longer
  restore it.
- **The approval prompt for messages between agents opens again.** The native session listing always
  reported an empty `agentMailConsent`, so a message from one session to another waited in the
  Messages menu with no prompt. The listing now reads the pending requests from the mailbox.
- **The account badge shows the alias label again.** The native session listing gave the alias id
  (`work`) as `account_label`, so the row badge and the pane header ignored the declared label and
  the per-backend label of a native profile. The listing now reads the declared aliases.
- **Agent mail for sessions that are gone is pruned again.** The native session listing never
  released the mail pruning and its mailbox knew no restore offers, so messages, wakes and
  approval requests for ended sessions stayed in `agent-mail.json` for ever. Pruning is held at
  start, released by the first durable listing round, and keeps the mail of sessions a restore
  can still bring back.
- **The Codex queue wake runs under the session's own account.** With `mesh-web` as the server,
  `codex queue` gets the Codex home of the account the session was launched under: the default
  home, or the folder the declared alias gives. A session whose alias is not declared, or whose
  Codex runs under another folder, is not woken and its messages wait in the inbox. See
  [Waking Codex with codex queue](docs/operations.md#waking-codex-with-codex-queue).
- **`mesh-web` honours `MESH_MESH_HISTORY_CMD` and `MESH_HISTORY_CMD`.** The
  conversation-name registry, the whiteboard store and the History database go to the helper these
  variables name, as before. A failing registry or whiteboard helper fails the request; a
  History database helper that fails or answers late leaves History on its fallback results. A Pi
  session can switch account, and events keep being answered while another process holds the
  agent-mail lock.
- **A document behind a symbolic link loop is "not found".** The native web server answered
  `/api/view` and the document page for such a path with an internal error (500); it now answers
  404, as for a missing file, naming only the path that was asked for.
- **A source install without `bin/mesh-event` reports agent state through the native program.**
  The agents' state hook falls back to the `mesh-event` of the opam switch when the checkout has
  none, and the installer warns when neither exists, naming the command that builds it.
- **A signal during `mesh-web`'s stop no longer leaves the dictation worker running.** SIGINT now
  stops `mesh-web` as SIGTERM does, and a further SIGTERM or SIGINT while it stops no longer ends
  it early: the worker is stopped, killed after 3 s if it has not exited, and its private socket
  directory removed.
- **A confirmed session rename appears without waiting for the next listing.** The sidebar and pane
  header update from the successful response. The folder dialog shares the confirmed label, and an
  expired receipt redraws from inventory without changing focus.
- **History polling no longer redraws an unchanged list.** This avoids rebuilding its visible rows
  when the server reports no history or naming changes.
- **Phone documents stay open during edge swipes.** On supported browsers, Mesh contains horizontal
  gestures while a document is active, reducing accidental browser back navigation.
- **The terminal account badge says why it cannot switch.** A click on the badge of a session
  that is not eligible (started before native profiles were enabled, agent busy or in the
  background, no conversation yet) now shows a one-line reason instead of doing nothing.
- **The agent mailbox is backed up before a migration and a newer file is left untouched.** The
  previous file is kept as `agent-mail.json.v<N>.bak`; a file written by a newer version is refused
  with an error instead of being moved aside as corrupt.
- **Launch options that turn off approvals are refused for OpenCode, Antigravity, Copilot, Gemini
  and Vibe too.** Until now only Codex and Claude were checked. See
  [Launch options](docs/operations.md).
- **Terminal readers keep their place when returning from Projects.** Sessions now restore the
  history row after terminal panes refit.
- **The document panel refuses more coding agents' login files.** The Vibe, Copilot, Gemini
  (MCP tokens) and OpenCode credential files are added to the protected list. See
  [SECURITY.md](SECURITY.md).
- **The account-profile contract no longer says Pi profiles are never offered.** The sentence that
  called the Pi availability flag always false is removed: for an account ID it is true when an
  enabled, non-managed Pi profile has that ID, the rule the other backends follow once such an
  OpenCode or Pi profile exists. See
  [Native account-profile contract](docs/backend-account-profiles.md).
- **The front can answer the whiteboard writes and the document opens on its state hub.** `PUT
  /api/board/@self`, `PUT /api/board/{name}`, the two whiteboard `revision/restore` routes, `POST
  /api/demo-scene/@self/open-named`, `POST /api/open` and `POST /api/stat` are bound when the hub
  runs the session listing, which then also serves the open queue. `POST /api/stat` no longer
  fails for a session that has a board or demo command queued.
- **mesh-web sweeps the Vibe hooks directories itself.** Every minute it deletes the
  `mesh-vibe-hooks` entries that no session of the PTY host claims and that are older than five
  minutes, as `server.py` does, and unlinks a link inside them without entering it. Unlike
  `server.py`, it also refuses a hooks root that is a link or belongs to another user; that refusal
  keeps cleanup inside the native web server.

## 0.2.0

- **The sessions filter stays in sight while you type on a phone.** Tapping the filter opens the
  soft keyboard, which shrinks the window's height and fires a resize; every resize closed the
  sessions sidebar, so the text went into a hidden field and the result showed only after
  reopening the list. A resize that changes only the height (the keyboard, the browser's toolbar)
  now leaves the sidebar open; a change of width (a rotation, a resized window) still closes it.
- **The owner answers an agent's question from the task sheet.** Under an open question of the
  Projects view's task sheet, and under one answered only by an agent's relayed answer, a form
  ("Your answer", "Send answer") records the owner's answer. It is the view's only write: the
  browser sends `{"op": "answer", ...}` to `POST /api/work/v1`, and the web server runs the new
  OCaml program `work-write` for that op, only for the owner's browser cookie with no
  `Authorization` header (the master token and an agent's session token are 401, another origin
  is 403). `work-write` records the answer through `Work_questions.answer_once`, which gains an
  owner mode: the event has `by: "owner"`, no `agent` or `session`, and `via: "owner-web"`. The
  readers return such an answer with `owner_verified: true` and the sheet shows it as "answered by
  the owner in this view (signed in)". An owner answer supersedes relayed answers, so a forged
  first answer no longer locks the owner out: the relayed ones stay in the log and read as
  replaced (`superseded: true`). A second, different owner answer is refused (409
  `already_answered`). The marker is provenance, not a signature: a process of the same user
  that writes the log directly can imitate it. Releases ship `work-write` like `work-read`:
  bundles hold `bin/work-write`, and the native release assets gain `work-write-<platform>` for
  the three platforms (33 release files with the macOS bundle, 32 without; 30 and 29 before);
  `install.sh` checks nine programs and links `app/bin/work-write` for a release installed from
  its native programs. Without `work-write` the form gives way to a note. The relay's body bound grows from 4096 to
  16 384 bytes (`work-read` keeps its own 4096-byte bound); the write op also needs
  `Content-Type: application/json` (415 otherwise), and the programs get the absolute entries of
  the server's `PATH`, so that `work-write` finds `git`. A commit that fails or is skipped no
  longer passes silently: the reply carries `uncommitted: true` and the sheet says the answer is
  not in the git history yet. The five answers shown for a question always include the owner's
  latest one, and so does the size bound of a response (48 000 bytes for the MCP tools) when it
  halves them; `owner_answered: true` marks a question the owner answered. `work_answer`'s
  description, the server instructions and the agent guide now tell agents that the owner can
  answer in the view and that they record the owner's words only when told in the conversation.
  See [docs/work-mcp.md](docs/work-mcp.md#answering-from-the-projects-view).
- **An agent records the owner's answer to its question.** `mesh-work` gains an 18th tool,
  `work_answer` (`question`, `text`, optional `answered_by`, default `owner`). The owner answers a
  question asked with `work_ask` in an agent session (the asking one or another), and the agent
  records those words; the tool description, the server instructions and the agent guide say that
  it relays the owner's answer and is never used to answer without the owner. Nothing verifies
  that the words are the owner's. The tool refuses to write without a session identity
  (`MESH_SESSION`), so every answer it records names its relaying session. A question has one answer: the
  same answer repeated returns `duplicate: true` and writes nothing, a different one is refused
  with the new error code `already_answered`; two writers racing on one question record exactly
  one answer. The data format is unchanged (the `answer` event already existed); the event now
  also carries the relaying session's `agent` and `session`, returned as `relayed_by_agent` and
  `relayed_by_session` with each answer. The recording logic is the library function
  `Work_questions.answer_once`, which the Projects view's answer form also calls (through
  `work-write`); it refuses control, invisible and bidirectional characters itself, not only through
  the tool's argument check. The task sheet now shows each answer as the owner's answer relayed
  by a named session and not verified (an `answered_by` other than `owner` appears only as the
  stated answerer), and offers the owner to answer an open question there or in an agent session
  with `mesh-work` (see the entry on answering from the task sheet). See [docs/work-mcp.md](docs/work-mcp.md#answering-a-question).
- **A new Projects view over the project tracker.** The Projects mode now opens on a read-only
  view of the tracker that agents write with `mesh-work`: the products and their active projects
  with progress and blocker counts, a project in four tabs ("Pick up", "Board", "Timeline",
  "Dependencies") and a task sheet with its blockers, dependencies, sessions, notes, events and open
  questions. The browser reads it through `POST /api/work/v1`, which runs `work-read` with the web
  server's `HOME` and `WL_HOME`. The data is a local git repository, `WL_HOME` or else
  `~/worklog-data` (or an older `~/worklog`), created by an agent's first `work_*` call. Nothing is
  written from the view except the owner's answers to questions (see the entries below), and
  `work_open_view` still answers that the view is not available. The previous workspace stays behind the "Old view" button, and
  is shown once per page load when `work-read` is not installed. See
  [The Projects view and the project tracker](docs/features.md#the-projects-view-and-the-project-tracker).
- **The session list is computed with less repeated work.** Each listing re-decoded every line of
  the Codex rollouts and Claude transcripts it shows, even unchanged ones, listed the recent Codex
  rollouts once per identity rule, serialised the conversation-name file once per session, and
  validated the whole process table once per observed session. An unchanged transcript is now
  parsed once (the cache is keyed by path, device, inode, size and modification time, so a written,
  replaced or relinked file is read again), the rollouts are listed once per listing, the names are
  serialised only to be written, and each process table is indexed once. The folder and id read
  from the first line of each recent Codex rollout are also kept in `codex-rollout-meta.json` in
  the cache directory (mode 0600, ids and folders only), so the first listing after a restart of
  the web server does not read every rollout again. The listed data are unchanged.
- **A message approval answered in one window closes in the others.** The "Message from another
  agent" question opens in every window of the mesh. Once one window answers it, the others close
  it at their next refresh of the session list instead of leaving it open and say so in the page's
  status message. When another request is pending, its prompt opens once the closed one has
  finished closing and says in its own status line that the previous request was decided
  elsewhere, since the page's status message is unreachable behind a modal dialog. A window that
  still answers in between, or whose answer is overtaken by that refresh, gets "Message request
  decided elsewhere; your choice changed nothing." The server already kept only the first answer.
  See
  [Messages and requests from agents](docs/features.md#messages-and-requests-from-agents).
- **A new Claude session starts with a conversation id the mesh chose.** It is launched with
  `claude --session-id <uuid>`, and the id is recorded in the identity registry before the agent
  starts; restores and History resumes record the conversation they reopen the same way. Nothing
  starts when the record cannot be written or another running session holds that conversation, in
  the listing or in the registry (an idle Codex that closed its rollout included). The Claude hooks
  report the conversation id they carry, so the registry follows a `/clear`.
- **A session identity registry keeps the conversation of each session once it is known exactly.**
  `~/.config/session-mesh/session-identities.json` (0600, atomic, bounded) records, per session, the
  conversation id with its source: `chosen` by the mesh at launch, reported by a `hook`, or `observed`
  exactly by a listing (a rollout a Codex holds open, Claude's process file). Guesses are never
  recorded. A restore reads it before the snapshot, so a Codex that closed its rollout keeps its id.
  When two sessions claim one conversation, the stronger source keeps it and the other is contested;
  a session the PTY host no longer lists (a lost offer) loses it to a listed session. A restored agent whose conversation is contested, unknown or no longer on disk comes back as a plain
  shell with one line saying why, never on a new or a contested conversation. The restore offers say
  what a restore will do. The first run copies the snapshot's exact ids into it (hook reports, Claude
  process files), never a launch argument or a Codex folder pick. A corrupt file is replaced, with one
  line logged. The same schema and rules are an OCaml library (`ocaml/identity`), checked
  against shared vectors. See
  [Restoring sessions](docs/operations.md#restoring-sessions-after-a-pty-host-restart).
- **An idle Codex started as `codex resume <id>` gets its conversation id from its launch
  arguments.** Such a session that holds no rollout file open had no conversation id, so a PTY host
  restart brought it back as a plain shell. The id is now read from the launch arguments of the
  running Codex process: the word after the `resume` subcommand, a lowercase UUID; `--last`, other
  values and an option before `resume` that is not in Codex's option table give none. The launch
  arguments say where the session started: after `/new` or `/resume` inside Codex they can name an
  older conversation. When the session's folder has a later conversation (a rollout of another id
  written since the process started, which no other running Codex holds open or was launched on),
  the id is withheld and the existing folder rule applies, as before this change. A `/resume` of a
  conversation of another folder is not detected: the restore then reopens the launch conversation.
  The id is also withheld when another running Codex may run the same conversation (it names that
  id in any form, was started as `codex resume` without a readable id, or holds that rollout open),
  and dropped together with any other session that reports the same id. A rollout the Codex holds
  open is used instead while it is open, and a difference is noted once in the web server log. See
  [Restoring sessions](docs/operations.md#restoring-sessions-after-a-pty-host-restart).
- **An idle Codex is no longer given the conversation of a Codex started later.** When a Codex
  session holds no rollout file open, its conversation was inferred from the newest rollout of its
  folder, and a single candidate was accepted even when several Codex ran there: an idle resumed
  Codex could be given the conversation of one started later, and a restore would then resume the
  wrong one. The inferred id is now accepted only when exactly one Codex runs in the folder, no other
  Codex holds that rollout open and the process table could be read; an inferred id that another
  session also reports is dropped. This holds while the later Codex is still running. Two cases are
  not covered and remain: a Codex that already exited after writing its rollout, and a finished
  `codex exec` run (its rollout `source` is the plain string `exec`, which is not recognised as a
  sub-agent). In both, the idle Codex can still be given that rollout's conversation; closing them
  needs the conversation registry planned as a later change. A Codex of another user that cannot be
  inspected is skipped (it cannot hold this user's rollouts); one of the same user that cannot be
  inspected keeps the id unknown. Effect: some idle Codex sessions are now restored as a plain shell
  instead of possibly the wrong conversation. Exact ids are unchanged. See
  [Restoring sessions](docs/operations.md#restoring-sessions-after-a-pty-host-restart).
- **The session list no longer falls minutes behind on a busy machine.** Each `GET /api/sessions`
  ran its own listing, one after the other; when a listing took longer than the page's 4-second
  poll (after a web server restart on a loaded machine), requests queued faster than they were
  answered and the list could stay empty for minutes. `GET /api/sessions` now answers from a list
  the server keeps in memory, which one background round at a time brings up to date; a request
  never runs a listing. A request without `since` waits only for a fresh read of the PTY host's
  list (milliseconds), at most 2 seconds (`MESH_SESSIONS_WAIT`), so a session the PTY host lists
  before the request is in the answer however long the round lasts.
  After a start, the first answer lists every session at once from the PTY host's list, the
  folders and the restart snapshot (rows marked `ready: false`), before the agents are described.
  Until the page's poll after the first round's description (usually the next one, 4 seconds
  later), the page has no management state (`pending`): phone paste has no target and board signals
  are not received. Pending session requests and agent-mail consent requests are read beside the
  first round, on their own: they are empty only until that read ends, usually before the
  description.
  Renames and moves no longer wait for a listing, and a restore, which still runs a listing of its
  own, no longer waits behind another one: the organisation lock now covers only the writes. A
  silent PTY host leaves the last list on screen (`host: "silent"`). The answer gains
  `generation`, `since` (only the changed rows and the `removed` names), `full`, `complete`,
  `counts` and `instance`; see [docs/sessions-api.md](docs/sessions-api.md).
- **The session list loads progressively.** After a server restart, the terminals of the saved
  layout attach without waiting for the session list. Until the list arrives, the sidebar shows the
  sessions this browser knew, marked "loading", and a status line says what is happening: loading,
  server unreachable with the time of the next attempt, server restarted, or terminal host silent.
  Each tab polls `/api/sessions` one request at a time and never faster than the server answers, so
  several tabs no longer pile requests onto a slow server; a hidden tab polls at most every 30 s.
  The sidebar updates only the rows that changed, at most once per frame, and renders only the
  visible rows of a list longer than 200, keeping the focused, renamed or dragged row. A line sent
  from the phone's field before the list names its session waits for it, up to 5 s, and is never
  sent to another session; Cancel ends the wait and the text is kept. See
  [docs/sessions-loading.md](docs/sessions-loading.md).
- **Copy on select.** Selecting text in a terminal now copies it to the clipboard when you release
  the mouse button (or lift your finger after a long press on a phone), and the text stays
  selected. It is on by default and is a per-browser preference (`copyOnSelect` in the page's
  client store; `false` turns it off). Nothing is copied while a program tracks the mouse unless
  you force the selection with `Shift`+drag (`Option`+drag on macOS). See
  [Working in a terminal](docs/features.md#working-in-a-terminal).
- **Copy as shell command.** `Ctrl+Shift+X` (`Cmd+Shift+X` on macOS) in a terminal copies the
  selection with the `\` continuations of a multi-line command: rows the terminal soft-wrapped are
  rejoined, and a trailing `\` is added only before an indented option row (`-x`, `--long`) when
  every row after the first in the block is such a row. A continuation that does not start with
  an option is not joined, nothing is guessed from indentation, and separate commands, heredocs,
  quoted strings and comments are left unchanged. The usual copy is unchanged.
- **Releases ship `work-read` and `work-mcp`.** Every bundle now holds `bin/work-read` and
  `bin/work-mcp`, and a release publishes both programs for `linux-x86_64`, `linux-aarch64`
  (static executables) and `macos-arm64`, checksummed and attested like the others: 30 files
  instead of 24 (29 instead of 23 without the macOS bundle). A release install therefore answers
  `/api/work/v1` instead of a 503; a release installed from its native programs links
  `app/bin/work-read` to its own. See [docs/work-read.md](docs/work-read.md).
- **Diff viewer.** A `.diff` or `.patch` file opened in the side panel is rendered as a diff: one
  block per file with its status and line counts, line numbers on both sides, changed words
  highlighted, unified or side-by-side views. The agent guide asks agents to show diffs this way
  when the owner asks for one. See
  [Documents beside the terminals](docs/features.md#documents-beside-the-terminals).
- **Agents get the project tracker.** Every agent that receives `mesh-board` (Claude Code, Codex,
  Pi, OpenCode, Gemini CLI, Copilot CLI and Mistral Vibe started by the mesh, and Antigravity
  through its plugin, once installed again) now also receives a second MCP server, `mesh-work`
  (`work-mcp`, 18 `work_*` tools), with the agent kind as `WL_AGENT`. The session name and
  `WL_HOME` come from the agent's environment; no token, session name or data directory is written
  into a configuration or a command line. One list of servers and one rule serve every agent:
  without the board bridge, no server; without `work-mcp`, the launch is unchanged. `mesh-board`
  and `mesh-work` are reserved names: a user's definition under them is replaced, a user's
  restriction on them is kept (for Pi, a user's `"enabled": false` on `mesh-board` is now kept
  too). A release installed from its native programs links `app/bin/work-mcp` to its own. The
  agent guide gains a short "Track your work" section that says which system to use for what,
  checked against the server's real tool list. See [docs/work-mcp.md](docs/work-mcp.md#registration).
- **Owner-only routes refuse any `Authorization` header, an empty one included.** A request
  carrying the owner cookie and an empty or all-space `Authorization` header was accepted; it
  granted nothing more, but the rule is that these routes take the owner's browser cookie and no
  `Authorization` header of any kind. It is now `401`. See
  [the HTTP routes](docs/backend-account-profiles.md#http-routes).
- **Copy as shell command for every copy (opt-in).** A per-browser preference `copyAsShell` in the
  client store, off by default (only `true` turns it on), makes `Ctrl+C`, `Ctrl+Shift+C`,
  right-click, the phone "Copy" button and copy on select write what `Ctrl+Shift+X` writes: the
  `\` continuations of a multi-line command, with the same conservative rules. When the rows cannot
  be rebuilt from the terminal, the text is copied as it is. See
  [Working in a terminal](docs/features.md#working-in-a-terminal).
- **The New session dialog suggests folders in its own list, allowed work folders first.** The
  "Folder" field is now an accessible combobox (`role="combobox"`, `aria-autocomplete="list"`,
  `aria-activedescendant`) instead of a native `<datalist>`: the arrows move in the list, Enter or
  Tab puts the chosen folder in the field without submitting, Escape closes the list before the
  dialog, a tap opens it on a phone, and options are 44 px tall on touch screens. Its known folders
  are the allowed work folders when they are configured (`GET /api/config`), then the 8 folders
  this browser last started a session in (kept in the browser), the folders of the open sessions
  and `GET /api/dirs`; a typed text ranks them by path prefix, folder-name prefix, substring, then
  letters in order. The sub-folders of a typed path (`POST /api/ls`, as before) come first, and a
  listing request for an older text is now aborted. When work folders are configured, a suggestion
  outside them is left out, except a parent folder on the way to one. No server change: the
  server still checks the folder when the session starts.
- **Projects shows the open questions of agents and lets you answer them where you see them.** The
  first screen lists the open questions, "Without a task" and "About a task"; each project has a
  Questions tab grouped by task; both carry the answer form of the task sheet. The Projects button
  shows how many questions are open. See
  [The Projects view](docs/features.md#the-projects-view-and-the-project-tracker).
- **The Sessions view shows which sessions have open questions.** A session with open questions
  (asked by it, or about a task it works on or that task's project) shows "? n" on its row and a
  "? n" button in its header, which opens the questions in Projects with their answer form. See
  [The Projects view](docs/features.md#the-projects-view-and-the-project-tracker).
- **Claude and Vibe sessions start with a reminder of their tracked tasks.** At the start or resume
  of a session, a read-only hook adds one sentence with the ids of the tasks linked to the session
  or its folder and the counts of its questions, never their text; it stops after 1.5 s and stays
  silent on any failure. `MESH_PROJECT_HOOKS=0` turns it off. Which native hooks Mesh installs for
  each agent, and their timeouts, now come from one table: see [Agent hooks](docs/agent-hooks.md).
- **Links and documents in the Projects view.** A web address in a question, answer, note, blocker
  or event, or in a task's links, opens in a new tab, and a document path such as
  `~/notes/plan.html` opens the document in a panel beside the view (full screen on a phone).
  HTML and SVG pages show their styles and inline diagrams, never their scripts. The panel shows
  only what the document panel may show. See
  [The Projects view](docs/features.md#the-projects-view-and-the-project-tracker).
- **Task, project and question ids in a terminal are links.** An id such as `T-1a2b`, `P-5e6f` or
  `N-0000abcd` printed in a terminal is a link when the tracker knows it: hovering shows its title,
  and clicking opens the Projects view on the task's sheet, the project, or the question. Other text
  stays text. See
  [The Projects view](docs/features.md#the-projects-view-and-the-project-tracker).
- **Answer an agent's question with one click, and correct an answer later.** When the agent gives
  options, the answer form of the Projects view (task sheet, Questions tab, and the sheet of a
  question about no task) shows them as buttons (one choice), checkboxes (every choice that
  applies, for a question the agent marks `multi`) or Yes / No; Send confirms and free text stays
  available. "Edit answer" records a correction as a new answer, and the earlier one stays in the
  history. Ticked choices and an unsent correction come back with the other drafts when you return
  to the view. Agents set the question kind with the new `kind` field of `work_ask`. See
  [The Projects view](docs/features.md#the-projects-view-and-the-project-tracker). `work_ask` now
  refuses a question whose options repeat one (`invalid_input`), since an answer names the options
  it picks by their text.
- **The New session dialog suggests the sub-folders of the allowed work folders, shares its recent
  folders between devices, and completes with Tab.** `GET /api/dirs` now lists the allowed work
  folders and their sub-folders (of `~/dev` when none is configured), keeping only folders a session
  may start in once symbolic links are resolved, inside the home folder and not protected; it is
  still a plain list of paths, at most 200 (one entry that cannot be examined, such as a symbolic
  link loop, is left out alone), and stops reading folders once it has them. The 8 recent
  folders are a runner setting (`recent_folders` in `settings.json`, read from `GET /api/config`,
  bounded under `max_entries`) that the server records when the signed-in browser starts a session
  in a folder `GET /api/dirs` could list; a `settings.json` that cannot be read whole is never
  rewritten by that recording. A browser moves
  the list it kept before once (`POST /api/dirs/recent`, owner cookie only, the folders `GET
  /api/dirs` could list) and removes its copy, as signing out and the sign-in page do. The list also
  opens when the field gets the focus. Tab completes as in a shell: it accepts the chosen
  suggestion, else the first one that starts with the typed text, and announces it; it never puts a
  fuzzy match in the field, and moves on when no suggestion starts with the text, when the field
  already holds it, or when nothing was typed. See
  [Starting and finding sessions](docs/features.md#starting-and-finding-sessions).
- **"What's new" in the update banner shows the release notes in the page.** The notes of the
  announced release are rendered like a Markdown document (tables, code, links, images). They come
  from the releases list the PTY host already fetches, so showing them makes no request. Their
  images are fetched by the web server from GitHub's hosts only, never by the browser. See
  [Update notice](docs/operations.md#update-notice).
- **Agents record their attempts on a task.** A new `mesh-work` tool, `work_attempt`, records the
  end of a pass of work: success, failure (with a reason such as `ci_failure` or `review_nogo`) or
  abandoned, with an optional short text and links. `work_get` and the Projects reader return each
  task's attempt count, its consecutive failures and a flag at three in a row; the attempt number is
  derived, never stored. `wl` still reads the tracker and ignores the new event with a warning. See
  [Attempts](docs/work-mcp.md#attempts-our-extension).
- **Account aliases: a session can run Claude or Codex under another account.** The operator
  declares any number of aliases, up to 64, in `accounts.json` on the runner (an id, a label such
  as "Atacama", a Claude configuration folder and/or a Codex home). New session then offers an
  **Account** choice for Claude and Codex, sorted by label and remembered per device; the agent
  runs with that alias's `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, without the default account's
  credential variables, and the alias label is shown as a badge on the session's row and pane
  header. The page only sends the alias id, never a folder; an alias without a folder for the
  agent, or no longer declared, is refused rather than replaced by the default account; a restore
  or an approved restart keeps the alias, and a restore looks for the conversation in its folder
  only. Mesh never opens the login files kept in these folders and refuses them in `/view`. With
  no `accounts.json`, nothing changes. See
  [Account aliases](docs/operations.md#account-aliases-separate-claude-and-codex-accounts).
- **An agent can tell which account alias its session runs under.** The `mesh-board` MCP server
  has a read-only `session_accounts` tool: the alias of the calling session (or `default`), the
  aliases declared on the runner with the agents each serves, and `switch_qualified`, false while
  Mesh cannot move the session to another account. It returns ids and labels only, never a
  folder, and takes no argument: the session and its agent kind come from the session token and
  the launch. A refused session request now gives
  the agent the server's reason instead of a bare HTTP status, so it can tell the owner why. See
  [Ask for sessions](docs/agent-guide.md#ask-for-sessions).
- **Change a live session's account from its terminal header.** A qualified Claude Code, Codex or
  Pi session offers same-backend profiles with explicit transcript-disclosure confirmation.
- **Native account-profile and consent foundations.** Add a versioned profile registry,
  revision-checked confirmation rules and an atomic state store for account selection.
- **An agent can ask to continue its conversation under another account.** When the owner asks
  in the conversation (for example "switch to the travel account"), a Claude or Codex agent calls
  the new `session_account_switch_request` tool of the `mesh-board` MCP server with the account id
  or label. The Mesh server matches the name with `mesh-platform accounts resolve`, for the
  session's own agent kind (the exact id, else one label ignoring case, never a prefix; a name
  that is one account's id and another's label is ambiguous) and refuses an unknown, ambiguous
  or unusable account with a code and the list of accounts. Nothing happens until the owner
  approves it in one click; the dialog says that the whole conversation is copied to the other
  account and sent to its provider. Mesh then stops the session, copies the conversation with
  `mesh-platform accounts carry` and resumes it in a new session under that account; when the copy
  fails, the conversation resumes under its own account and the request says why. A conversation
  the listing only guesses is never carried. See [Ask for sessions](docs/agent-guide.md#ask-for-sessions).
- **Codex sessions start with a reminder of their folder's tracked tasks.** Mesh passes its
  read-only project context hook to every Codex it starts as a per-run `-c hooks.SessionStart`
  override, without a token or session name; Codex runs it once you have answered "Trust all and
  continue", once per Codex home (each account alias has its own). The hook reads its folder from
  the JSON Codex writes on standard input, never a session from its environment. Mesh writes no
  Codex file. `MESH_PROJECT_HOOKS=0` turns it off. See
  [Codex hooks](docs/operations.md#codex-hooks-trust-once-per-codex-home).
- **The web server serves the account profile and confirmation preference routes.** The owner's
  browser lists the declared profiles (ids and labels, never a folder) and reads or edits the
  global and per-pair confirmation preferences through `/api/accounts/profiles` and
  `/api/accounts/consent*`, which run `mesh-profile` and return its answer with its own status. Only
  the owner cookie is accepted, the profile lookup that returns folders has no route, and no route
  switches an account; a session's switch request is still always put to the owner. Without
  `mesh-profile` the routes answer 503, and beyond four running and eight waiting requests they
  answer `503 busy`. See
  [the HTTP routes](docs/backend-account-profiles.md#http-routes).
- **Migrate account aliases to backend profiles.** Add the explicit `mesh-profile migrate`
  command, use the registry for Claude/Codex account resolution and conversation carry,
  and ship the profile helper in bundles and native-program installations. Migrated alias
  IDs and backend-specific labels are preserved; migration does not copy credentials or
  conversations, restart terminals, or qualify live account switching. Trimmed labels
  must not newly collide with another account ID in the same backend, and the derived
  conversation roots must fit the native 1024-byte path limit; shorten legacy paths
  before migrating if necessary.
- **An optional Whisper-compatible relay provides bounded transcription jobs.** Configure an
  endpoint to enable authenticated, session-bound uploads, cancellation and result settlement.
  Remote endpoints require HTTPS; loopback HTTP is supported. Worker failures disable dictation
  without stopping the web server, and an unset language enables automatic language detection.
  See [configuration](docs/operations.md#whisper-dictation).
- **Hold the microphone in a local terminal header to dictate without automatic submission.**
  Desktop transcripts enter the original prompt without Enter; phones stage an editable draft for
  manual Send. Any detected foreground agent with a verified idle prompt and bracketed paste
  can use it. Input and recovery remain bound to the original session incarnation. A disabled
  microphone explains the cause in its tooltip and accessible status text.
  See [Voice dictation](docs/features.md#voice-dictation).
- **Dictate into the composer, with automatic sending available only by explicit opt-in.**
  Transcripts remain editable by default. Automatic sending can execute commands in an inactive
  session and applies only to new recordings made while enabled. Draft recovery retains the
  original session binding, asks before replacing saved text, and never automatically retries
  uncertain input. See [Voice dictation](docs/features.md#voice-dictation).
- **Extra launch options per agent.** "New session" has an Options field for every agent preset;
  tick "Make this the default" to keep it, or edit every agent in "Configuration". The options are
  added to each new launch of that agent, including a session an agent asks for, whose confirmation
  names them. Arguments that remove the agent's approvals and sandbox, or that pick a conversation,
  are refused. See [Extra options per agent](docs/operations.md#extra-options-per-agent).
- **A product has its own Board and Timeline.** A product's view in Projects now has three tabs:
  Overview (its projects and child products, as before), Board and Timeline, which show every task
  of the product and of its child products, each card with its project and the Timeline grouped
  by project. Filters by project, status, priority, owner, tag and text apply to both tabs and are
  kept with the view's place. The open columns add up to the product's count in the sidebar; a
  product with more than 1000 tasks says its view is partial. See
  [the Projects view](docs/features.md#the-projects-view-and-the-project-tracker).
- **Accounts and confirmations settings.** Add a translated profile view and explicit,
  revision-checked global and account-pair confirmation controls. This screen does not
  launch agents or start account switches. It uses the existing owner-only account routes.
- **Preview a task dependency in Projects.** Expand its read-only preview to see the title,
  status and project while keeping the current task and any answer draft in place.
- **See sessions recorded on a project's tasks.** The read-only list says when its source is
  partial and does not infer whether a session is currently running.
- **Agents can request model and reasoning settings from Deck.**
  The `control` group shows available settings and lets Codex or Claude Code request a conversation
  restart with selected settings. The owner reviews and approves the request in the page.
- **Follow agent activity in sequence and relationship views.** Mesh records message and session
  creation metadata and can optionally trace MCP calls to a local journal. See
  [Agent flow](docs/agent-flow.md).
- **Switch OpenCode accounts from the session header on Linux.** Supported OpenCode V2 sessions
  can continue their conversation in the same terminal under another named account profile.
- **Register account aliases from settings.** Add backend-qualified aliases for Claude Code,
  Codex, OpenCode V2 and Pi using existing runner directories; sign in separately in the native CLI.
- **Keep browser terminal input until the PTY host acknowledges it.** A negotiated terminal
  attachment retains bounded input through uncertain delivery and asks for explicit review
  before retrying; a switch-input fence can be acquired while these attachments remain open.
  This protects transport bytes, not native agent editor or queued work.
- **Selected account profiles apply to new Claude, Codex, OpenCode and Pi sessions.**
  The runner validates each backend's roots and passes its selectors to both preflight and
  launch. Restoring a profile session refuses an unknown or changed context revision.
- **Pi sessions support named account profiles.** Mesh uses the selected configuration and history
  for launch and restore. On Linux, switch between two named Pi profiles in the same terminal
  when the native host and transfer helper support the operation.
- **The French interface says "opérateur", and the Projects view can name you.** "Propriétaire"
  becomes "opérateur" in French. An "Operator name" field in the Configuration dialog
  (Appearance), kept by the runner for every device, turns "Waiting for an answer from the owner"
  into "Waiting for an answer from Camille" and names you in answer provenance; empty keeps the
  wording without a name. See [Configuration dialog](docs/features.md).
- **The Projects timeline colours each bar by task status.** To do, in progress, waiting, blocked,
  done and dropped each have their own colour and pattern (hatched, solid, dashed, end cap, hollow),
  a legend line under the explanation lists them, and each bar is named with its status for screen
  readers. See [The Projects view](docs/features.md#the-projects-view-and-the-project-tracker).
- **The Projects view opens on the products again; its open questions are one folded line,
  classified, and answered in context.** The entry screen no longer starts with every open
  question and its answer form: a folded line "Pending questions n" sits above the products, and
  the browser tab remembers whether it is unfolded, with the rest of the view's place.
  Unfolded, it lists the questions by zone (the category of the product), product, project and
  task, with counts, the oldest first, 20 at a time ("Show more questions" adds the next ones),
  a project once under its own product; a row gives the whole text, a "Decision" cue when the
  agent offered options, its age and asker, where it stands, the options and the assumption
  (folded), and opens the task sheet at that question (or the project's Questions tab, the
  sheet of a task in no project, or the question's own sheet), where the answer is given beside
  the task's notes, blockers and events; Back returns to the list. Questions attached to no
  task, or to one the tracker does not know, are grouped under "Without context" by the session
  that asked them and answered on their own sheet. An answer whose sheet cannot be read again
  says so, with "Try again", instead of announcing success. Leaving Projects and coming back, or
  reloading the tab, reopens a sheet opened from the list with the answer typed there; signing
  out forgets it, the unfolded line included. A new read-only `work-read open-questions` gives
  every open question, oldest first, a page at a time and in full, with the true total;
  `work-read resume` and it add a `context` to each question (task title, project, product,
  category), and the `mesh-work` instructions and the agent guide ask agents to attach each
  question to the task or project it concerns. See
  [The Projects view and the project tracker](docs/features.md#the-projects-view-and-the-project-tracker).
- **Claude can switch account profiles in place on macOS.** An approved switch on a bound
  native PTY resumes the same conversation under the selected account and keeps the terminal.
- **Codex can switch account profiles in place on macOS.** On a native PTY with an identified
  account profile, an approved switch resumes the conversation under the selected account and
  keeps the existing terminal.
- **Pi can switch between named account profiles in place on macOS.** An approved switch on a
  bound native PTY retains the terminal and resumes the conversation in the target profile.
- **Projects lists its products and projects in the left sidebar.** While the Projects view is
  shown, the sidebar holds a tree of zones, products and projects with their open tasks and open
  questions; choosing a product shows its view, choosing a project opens it, and the arrow keys
  move through the tree. The entry screen keeps the pending questions and an overview of the
  products. The unfolded items are kept with the rest of the view's place for the tab; on a
  phone the tree is in the drawer, which closes on a choice. See
  [the Projects view](docs/features.md#the-projects-view-and-the-project-tracker).
- **An account switch or an approved restart keeps the session's terminal.** Only the agent is
  stopped (SIGHUP to its foreground job, SIGKILL after 3 s) and started again in the same shell,
  under the same session name, with its output and every open tab or pane; the conversation is
  copied to the other account in between, and a failed copy resumes it in that terminal under its
  own account. The PTY host serves this through a new `stop_agent_if` operation, so it applies once
  the PTY host is restarted. See
  [Account aliases](docs/operations.md#account-aliases-separate-claude-and-codex-accounts).
- **The device in use takes the terminal size by itself.** When several browsers show one
  session, a click, a tap or a key in a terminal takes the size for that device, with no banner;
  so do its focus or its page shown again, but only while its window has the focus and right after
  a person's action on that page. A device that only stays
  open, or is resized, takes nothing, so two devices do not fight. The banner "Terminal sized by
  another device" and its button remain as an opt-in: Configuration, Terminal, "Terminal size with
  several devices", per browser. See [Working in a terminal](docs/features.md#working-in-a-terminal).
- **Recorded task sessions are easier to read.** Task details label the branch and repository when
  available and explain that current activity is unknown. See [Projects](docs/features.md#the-projects-view-and-the-project-tracker).
- **The Deck MCP groups its existing operations into four tools.** Call `whiteboard`, `demo`,
  `mail` or `session` with an action. Call a group with no arguments to see its actions and schemas.
  See the [Deck MCP migration guide](docs/deck-mcp-migration.md) for the new call and permission
  names.
- **Approve agent messages in Mesh before waking the recipient.** Sending a message or reply
  brings up its approval in Mesh. Refusing does not wake the agent; allowing tells the agent
  it can read without asking again. Each inbox entry shows whether approval is for one read
  or applies to future messages from that exact sender to that recipient.
- **`mesh-open` is now a native executable.** Linux and macOS releases include the command. For a
  source checkout, run `scripts/bootstrap.sh --install-only` in the selected opam switch, then
  rerun the installer. Connection and timeout errors now use the native HTTP client's diagnostics.
  See [Upgrading a source install](docs/operations.md#upgrading-a-source-install).
- **Mesh-launched Codex sessions run enabled hooks without the startup trust prompt.** This applies
  to fresh and resumed sessions. Codex CLI 0.135.0 or later is required for the option to skip
  the startup prompt.
- **Default Mesh account aliases are visible on Codex and Claude sessions.** The badge indicates
  the alias recorded by Mesh; it does not verify the account currently signed in to the agent.
- **Cached terminal restoration waits for confirmation.** If its original session changes or its
  attachment closes before identity confirmation, the pane stays detached until explicitly selected.
- **Unsent composer drafts survive page caching.** A cached page retains the text for review,
  without keeping its retired delivery binding or sending it automatically after restoration.
- **Clipboard reads keep their original terminal.** A clipboard result is discarded if its pane,
  connection or session changes while the read is pending, rather than pasting into a replacement.
  Clipboard pastes wait through terminal replay and keep their place ahead of keys typed after
  the paste action.
- **Ended terminals release pending phone submissions.** Text still waiting for replay moves into
  its original session's recovery display without sending text or Enter. It remains read-only
  until explicitly discarded, even if another session is selected.
- **Reconnecting terminals avoid duplicate initial size claims.** A later release by another
  device still transfers sizing normally, even when the dimensions have not changed.
- **Limited terminals have a touch keyboard path.** An explicit live-keyboard action allows
  immediate typing after replay, without sending the saved phone draft or enabling deferred input.
- **Pending cached terminals keep their original identity.** A second page-cache suspension or
  temporarily unknown session incarnation no longer loses an unchanged pane's pending restoration.
  Explicit selection and replacement sessions never inherit that restoration or its old focus.
- **A waiting phone paste stays a paste.** Direct writing retains a held insertion's original
  type when the input queue clears. A refused retry keeps the text and does not send Enter.
- **Cached terminals respect newer focus choices.** A terminal returning from the page cache no
  longer steals focus from a control chosen while its session list or socket was connecting.
- **Terminal reconnects distinguish replacement sessions from retained views.** An active pane can
  reconnect when its session is restarted under the same name. A view restored from the browser's
  back/forward cache stays detached if its original session was replaced, until explicitly selected.
  Pending input remains bound to its original session incarnation. After replay it is sent only
  while that incarnation remains bound; a replacement incarnation does not receive it.
  An account switch or in-place agent restart also retires input retained for the previous
  incarnation.
  When an older native host remains running during an upgrade, live terminals stay accessible
  in a clearly marked limited mode without restarting their programs. Automatic resizing and
  captured or delayed input stay disabled until the connected host confirms their guarantees;
  an explicit resize remains available.
- **Restoring or ignoring more than 50 lost sessions works.** The restore bar sends the names in
  batches of at most 50, one after the other, instead of one request the server refused; a
  failed batch keeps the results of the earlier ones and leaves its sessions offered.
- **The Sessions button no longer re-reads the open questions on every click, and a question
  about a task in no project opens the Projects entry screen.** The "? n" marker is refreshed
  only when the Projects view is left; its button for a task without a project used to lead to a
  screen saying the task has no project view. See
  [The Projects view](docs/features.md#the-projects-view-and-the-project-tracker).
- **The Projects view has a way back inside a project, and an answered question stops showing as
  open everywhere at once.** The task sheet's button names the tab it returns to, and `Esc` and the
  browser's Back (a phone's back gesture) go up one level: sheet, tab, first screen. An answer
  given in the Projects view leaves the sessions' "? n" markers and the Projects count at once,
  instead of after leaving Projects or the next minute's read. See
  [The Projects view](docs/features.md#the-projects-view-and-the-project-tracker).
- **The Projects view comes back as the owner left it, unsent answers included.** Leaving
  Projects (the Sessions button, a session, `Esc`, a link) and coming back, or
  reloading the tab, shows the same project, tab, task sheet and scroll, read again, with every
  answer typed but not yet sent, in any sheet or tab. The drafts stay in the
  browser tab only (`sessionStorage`, bounded), are never sent until the answer is, and are
  removed once it is recorded, when the field is emptied, and when the browser signs out or its
  credential is refused. See
  [The Projects view](docs/features.md#the-projects-view-and-the-project-tracker).
- **A phone beside a desktop on the same session no longer repeats Claude Code's footer.** One
  browser now owns the terminal size: the first to open the session, or the last to press "Take
  the size back". The others show the terminal at that size, clipped, with that button, instead
  of resizing it at each focus (a phone narrower than the desktop kept up to 31 copies of the
  footer in its scrollback). The PTY host decides and tells each browser the size and its owner;
  `mesh-attach` and older pages keep taking the size as before. The symbol "⏵" of Claude Code's
  footer, missing from Android's fonts, now comes from a bundled Noto Sans Symbols 2 (OFL-1.1),
  loaded only when the terminal shows such a symbol. See
  [Working in a terminal](docs/features.md#working-in-a-terminal).
- **Two agents starting the project tracker at the same moment no longer break it.** The first
  `work_*` call creates the data repository; its `taxonomy.yaml` is now written whole before it
  appears, so another agent's call never reads it empty. A creation that fails, on a full disk
  for example, no longer leaves an empty `taxonomy.yaml` that made every later call fail with
  "taxonomy.yaml cannot be read".
- **In French, the retry button of the session status line reads « Réessayer maintenant ».** It
  read « Réessayer », like the button that reloads the tracker when the Projects view cannot read
  it; with the terminal host silent both were on screen, and a screen reader announced two buttons
  with the same name for different actions. The English labels already differed.
- **Concurrent first uses of the backend profile store no longer fail at random.** When several
  `mesh-profile` processes opened a new store at once, about one round of eight in a hundred
  answered `backend-store-unavailable`: the switch to the WAL journal was refused at once while
  another process held the write lock. It is now retried within the store's 5 s busy budget, and
  the retried statement no longer keeps the connection open after it closes.
- **OpenCode 2 configuration probes use a private server.** Mesh reads the location-scoped
  configuration API instead of passing an unsupported flag to `debug config`, preserving disabled
  MCP servers without contacting the shared background service.
- **Restarting an agent in its own terminal is more robust.** When the agent is the session's own
  program, the session is replaced by a new one as before instead of the request failing. When the
  PTY host cannot stop the agent alone otherwise (it shares the shell's process group without job
  control, or the host cannot see what holds the terminal), another program holds the terminal, or
  the agent runs in the background, nothing is stopped and the request says what to do, so an
  agent that ignores the hang-up never keeps running beside the new one. A restarted Claude
  listens on its wake socket again (the stopped one's socket file is removed first), a line half
  typed at the prompt during the stop is erased instead of being joined to the launch command (in
  an emacs-mode shell), and a slow stop (up to 15 s) is waited for, with an accurate message if it
  still comes too late. See
  [Account aliases](docs/operations.md#account-aliases-separate-claude-and-codex-accounts).
- **A renamed session keeps its name when its agent restarts.** An account switch or an approved
  restart gave the session a new incarnation (in the same terminal) or a replacement session, and
  the name, folder and place in the list, bound to the previous incarnation, were dropped by the
  next listing; a later PTY host restart then offered the session back under its generated name.
  They now move to the incarnation that continues the session. See
  [Account aliases](docs/operations.md#account-aliases-separate-claude-and-codex-accounts).
- **The diff viewer shows mode changes and keeps the loaded lines.** A file whose mode changed (made
  executable with `chmod`, created or deleted with a mode) shows it beside its name, even without a
  change in the content; switching a fully loaded file from "split" to "unified" no longer hides
  lines behind "show more"; and a watched reload loads again every file a deep reading position
  needs. See [Documents beside the terminals](docs/features.md#documents-beside-the-terminals).
- **The account routes relay only the data shape the helper gives.** A `profiles.list` reply
  whose `configured` or `enabled` is not a boolean, whose `registry_revision` is not null or a
  digest, or whose profile has an unknown backend or a malformed id is now refused with
  `503 backend-helper-unavailable`, as are consent pairs with an id the helper would refuse, two
  equal accounts or two backends. See
  [the HTTP routes](docs/backend-account-profiles.md#http-routes).
- **Account creation recovery shows readable confirmation controls.** Pending creations and saved
  confirmations have English and French labels, including confirmation removal.
- **Terminal input recovery.** Use the host's incarnation-bound v2 input attachment when
  available. Retain uncertain input for review, and warn before closing or reloading a
  pane with an unfinished terminal draft.
- **Saved terminals open before a slow session list completes.** A cached, incarnation-bound ACK
  capability permits an early attachment without selecting raw input from an unverified cache.
- **Terminal input review survives session replacement.** A new incarnation gets a fresh
  input attachment without replaying retained bytes from the previous one. Pending input
  blocks automatic page reload, and closing its pane requires an explicit decision.
  An unfinished draft already sent to the terminal also holds reload and warns on close.
- **Projects keeps its views up to date.** Boards, timelines, navigation and open task sheets
  refresh as the tracker changes while preserving drafts, focus and navigation. The view reports
  unavailable updates and waits while an answer is being edited.
- **Projects explains when its reader is unavailable.** Retry in place or open the old view
  temporarily; that choice does not overwrite the saved view preference.
- **Typing no longer moves the terminal while input acknowledgements are pending.** The review
  banner still shows when input is refused or delivery is uncertain.
- **Retained terminal input stays safe after an uncertain delivery.** Discarding an unconfirmed
  frame no longer permits another frame to reuse its sequence.
- **Keep terminal sessions when diagnostic output fails.** A full or unavailable error log no
  longer stops the PTY host while it is reporting an error.
- **Keep the terminal when switching Claude or Codex native profiles on Linux.** An approved
  switch carries the conversation to the selected account and resumes it in the same session;
  stale profile or process identities are refused.
- **Unreadable conversation names are preserved.** Session operations can continue without
  overwriting a registry that cannot be read. See [Operations](docs/operations.md).
- **Keep the terminal steady while typing beside an old draft.** Routine input no longer
  makes the draft review panel resize on each acknowledgement. An old attachment with no
  retained bytes is recorded locally without its text, then removed from active warnings.
  Unsent text returns to the editor when the same terminal reconnects. Text from a replaced
  session stays available in read-only review.
- **A restored browser tab waits for your selection if its terminal moved.** Later inventory
  updates leave the pane detached until you choose a terminal.
- **Process discovery prioritizes Mesh sessions on busy hosts.** When the process
  inventory reaches its size limit, managed sessions get priority for command
  and working directory details.
- **Phone typing stays recoverable while a terminal is catching up.** Direct
  input that cannot be sent safely is kept for review under its original session.
- **OpenCode 2 checks the selected conversation before resuming.** Prompt text is ignored when
  finding the session selector, and commands with multiple selectors are refused.
- **A silent terminal resize no longer changes the size hint for older replay bytes.** The host
  omits the hint until it reads output at the current size.
- **Linux test terminals stay out of the external sessions list.** Mesh ignores isolated
  PTY hosts started by the test harness while continuing to list other external terminals.
- **Mobile navigation and session refresh.** In direct input, arrow keys reach the agent
  after any text still being composed. The session list retries timeouts automatically.
- **Session list.** Refreshes retry in the background without a manual retry button.
- **Account badges are easier to distinguish.** Named accounts use distinct colors in the session
  list, and pinned live sessions show the same account badge as their regular rows.
- **Account creation can recover after an interrupted response.** The account settings preserve
  pending requests and offer recovery without silently repeating a creation.
- **Configuration stays readable during startup.** It opens in English if translations are delayed
  or unavailable.
- **A conversation carried to another account resumes there, for Codex as for Claude.** Tried
  with codex-cli 0.170.0 and Claude Code 2.1.330 on throwaway accounts: the Codex rollout alone,
  and the Claude transcript alone, are enough for the agent to send the earlier turns. The first
  launch of an account in a folder it never opened asks whether to trust that folder; see
  [Account aliases](docs/operations.md#account-aliases-separate-claude-and-codex-accounts).
- **`mesh-platform accounts carry` copies one conversation between account folders.** It takes
  `accounts.json`, the agent (`claude` or `codex`), the conversation id and two accounts (alias
  ids or `default`), checks both folders as `accounts prepare` does, and copies only that
  conversation (Claude: its transcript and its own folder; Codex: its rollout file only), never a
  login file, a link, a hard link or a file other users can write. For Codex, resuming from the
  rollout alone under the other `CODEX_HOME` was verified afterwards (see the next fragment).
  A carry is bounded (5000 files, 2 GiB) and refused when the target's disk would keep less than
  512 MiB free (checked, not reserved); two
  carries of the same conversation into the same account never run together; the lock is between
  processes only (a caller runs one process per carry, or adds its own mutex; nothing is
  guaranteed on NFS, FUSE or SMB); files left by a killed carry are cleaned up by the next one. A
  copy already in the target is replaced only when it is an earlier part of the same conversation,
  never when it differs, and a failed copy leaves the target as it was (a target folder it created
  is removed again) or names what it could not undo. Nothing calls it yet: it prepares switching a
  session to another account.
- **Account aliases are read through one resolver.** `mesh-platform accounts list` and
  `accounts prepare` now go through `Mesh_account_resolver`, which answers which accounts exist
  and where the account (backend, id) lives; their output is unchanged byte for byte. The new
  `mesh-platform accounts resolve FILE claude|codex NAME` finds an account of one backend by its
  exact id, else by its label ignoring ASCII case; it never accepts a prefix, never an account of
  another backend, and refuses an ambiguous name with the candidates, including a name that is
  one account's id and another account's label. Its error messages name no folder.
- **A maintainer can publish a second nightly on the same day.** A manual run of `nightly.yml`
  with `force` tags `v<next minor>.0-nightly.<YYYYMMDD>.<N>` once that day's nightly is released,
  with the same CI gate and attestations. See
  [Nightly pre-releases](docs/development.md#nightly-pre-releases).

## 0.1.2

- **A project configuration edit reports `busy` when another writer releases its lock during
  inspection.** Previously this race could incorrectly report `invalid-config`. The edit is
  refused and can be retried after reading the current revision.
- **A cancelled project observation is reported as cancelled on a busy machine too.** When the
  catalog validator was still exiting after its reply, the PTY host stopped it and reported the
  observation as failed (`collector-failed`); it now reports it as cancelled.
- **A full-screen agent opened late keeps its alternate screen and mouse wheel.** After pi,
  OpenCode, Copilot or Antigravity had written more than the 2 MiB a replay keeps, a browser that
  opened the session afterwards was on the normal screen with mouse reporting off, and the wheel
  did nothing. The PTY host now starts a cut replay with the terminal modes the output had set
  where the replay starts; it takes effect after a PTY host restart. See
  [Terminal modes in a cut replay](docs/operations.md#terminal-modes-in-a-cut-replay).
- **The phone key bar no longer brings up the keyboard.** A tap on Esc, Tab, Ctrl, the arrows,
  ^C or ⏎ moved the focus to the input line, which opened the phone keyboard (in a browser tab
  and in the installed app) and hid half the screen. The focus now stays where it was: a closed
  keyboard stays closed and an open one stays open. See [Phone](docs/features.md#phone).
- **A cut replay follows the browser terminal's modes more closely.** The PTY host now reads the
  trimmed output as the browser's terminal does: a mode switch with a line feed before its `?`
  counts, the rest of a title or DCS payload at the start of the replay is no longer shown as text,
  a full reset keeps a hidden cursor hidden, and alternate scroll, which that terminal ignores, is
  no longer restored. See
  [Terminal modes in a cut replay](docs/operations.md#terminal-modes-in-a-cut-replay).

## 0.1.1

A patch release of the 0.1 line: fixes, a native `mesh-logout-all`, and documentation.

- **Idle sessions no longer show as working.** A Claude Code or Codex session that had been idle
  for hours could be listed as working in the sidebar. Claude Code's own status is now
  authoritative, and for Codex a session needs two consecutive 10-second windows at 5 % of a core
  or more to be promoted; a question or permission prompt is still always shown. Other agents are
  unchanged. A Codex session whose only work is a silent child process (a long build, say) may
  stay in the inactive list.
- **Clicks reach programs that track focus.** Full-screen programs such as Claude Code ignore a
  click that arrives right after a focus-in, and the terminal sent that focus-in just before every
  click (on a phone, before every tap). Focus reports now follow the pane, so the click is no
  longer dropped.
- **Touch scrolling and a vertical Kanban in Projects.** On phones, the Kanban, Gantt and
  dependency views scroll sideways with the browser's own touch scrolling, inertia included, and
  at 640 px or less the Kanban becomes full-width vertical sections that scroll with the page.
- **`mesh-logout-all` is a native program.** It no longer needs a Python interpreter, ships in
  the bundles and as the release assets `mesh-logout-all-<os>-<arch>` (a release now has six
  native programs), and every install mode, including an upgrade from 0.1.0, links
  `~/.local/bin/mesh-logout-all` to it. The command keeps its contract, and its fallback is
  stricter: the counter on disk is raised only when the mesh sent no byte of an answer; an
  incomplete answer is now an error with a one-line message and exit status 1.
- **The bootstrap uses the pinned opam repository.** `scripts/bootstrap.sh` installs the OCaml
  dependencies from the opam-repository commit pinned for the releases, instead of failing with
  `Package dune has no known version 3.24.2` on a host whose repository is older. It changes only
  the switch it builds into, never re-points a switch shared with other projects without
  `MESH_OPAM_SELECT_PINNED=1`, and prints the command that undoes each change.
- **macOS.** The Configuration dialog reports the PTY host as running, with its kind and
  executable, on macOS as it does on Linux. The local scripts `scripts/test-local.sh` and
  `scripts/check-copyright.sh` run on macOS (bash 3.2 and BSD tools).
- **Documentation.** The Debian and Ubuntu prerequisites list `libsqlite3-dev`, which building
  `mesh-history` needs. The New session dialog's folder suggestions are described in
  [Starting and finding sessions](docs/features.md#starting-and-finding-sessions). New
  [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) text covers the pull request
  workflow, the `semver:` labels and the backports to `release/latest`.
- **Repository and tests.** Ilias Garnier joined the maintainers. The CLA register files follow
  `release/latest` through their own backport workflow, and the opam caches of the CI are keyed on
  the pinned opam repository. The local test suite sets a fixed English locale for the browser
  tests and a bounded concurrency (`MESH_TEST_CONCURRENCY`), and more of its tests run on macOS.

## 0.1.0 (first public release)

The first public release of session-mesh, an alpha. In short:

- **Agents.** Shells, Claude Code, Codex (with and without approvals), Pi, OpenCode, Gemini CLI,
  Antigravity, GitHub Copilot CLI and Mistral Vibe start and resume in a session, and each gets the
  `mesh-board` MCP server for messages, requests, the whiteboard and demos. The level differs per
  agent: wake-ups and state do (below), but the History tab (list, title and full-text search,
  conversation card, resume) and pins cover all of them; two cases are resumed with a command on the
  card rather than a button, and delete exists for Claude Code, Codex, Pi and Gemini CLI only. See
  [Conversation history](docs/features.md#conversation-history) and
  [Messages and requests from agents](docs/features.md#messages-and-requests-from-agents).
- **Restoration.** After a PTY host restart or a loss, one offer is restored exactly (under its own
  name, from its recorded conversation), and the agent mail it held is kept for 24 hours.
- **Wake-ups, per agent.** Claude Code 2.1.325 or later is woken on a messaging socket without any
  typing; Claude Code without a socket, OpenCode, Gemini CLI and Mistral Vibe get a typed notice
  only while idle; Pi is woken by its extension; Codex is woken by `codex queue` only when
  `MESH_CODEX_QUEUE_WAKE=1` is set (off by default); Antigravity and GitHub Copilot CLI are never
  woken.
- **Projects.** Git, README and Roster roadmap tasks are read by the native host, and the issues of
  a configured GitHub or GitLab repository are listed read-only through `gh` or `glab`. Other
  connectors, opening a session from a project and installing a harness are not available.
- **Native PTY host only.** `mesh-ptyhost` in OCaml owns the terminals on Linux and macOS; there is
  no Python PTY host.
- **Install from a release.** `install.sh` with bundles for Linux x86-64, Linux arm64 and macOS on
  Apple silicon, `--upgrade`, `--rollback` and `--uninstall`. macOS support is best
  effort.
- **Interface.** Keyboard shortcuts (`n`, `o`, `?`, `Ctrl+K`), pins for conversations, a phone
  layout with direct writing, and English and French.

The details follow.

- **Exact restore of a lost session.** `POST /api/restore` accepts `{"names": [N], "expected":
  {name: N, created, agent_kind, resume_id, cwd}}`: it restores that offer only if it is still
  exactly that, under exactly that name (no suffix), and answers `{"results": {N: ...}}` with the
  creation date of the new session, or a `code` and a `phase` (`not-started`, `created`,
  `uncertain`). An identified agent without a conversation id is refused (`not-resumable`). A stale
  offer, a taken name or a running conversation is refused before any session is created. The
  intent is written to the snapshot before the creation, with a nonce the session carries, so a
  repeated request finds that session instead of creating another; if the intent cannot be
  written, nothing is created (`not-restored`). Limits: a marked offer whose session is gone
  answers `restore-interrupted` (discard it); the page's `names` restore refuses a marked offer;
  an older server ignores the mark. Requests with `names` otherwise behave as before. See [Restoring exactly one offer](docs/operations.md#restoring-exactly-one-offer-for-tools).

- **Install from a release, upgrade and roll back.** A release publishes a bundle per platform
  (`mesh-linux-x86_64.tar.gz`, `mesh-linux-arm64.tar.gz`, built against glibc 2.28: glibc 2.28 or
  newer; `mesh-macos-arm64.tar.gz`: macOS 13.5 or newer, left out of a release whose macOS bundle
  build failed), which runs without Python, Node, opam or a compiler on the machine: the code, its
  own CPython and Node with locked dependencies, and the native programs (`mesh-ptyhost`, the board
  MCP server `mesh-board-mcp`, `mesh-read`, `mesh-platform`). Each release carries its own
  `install.sh`, stamped with the release tag and the SHA-256 of every bundle. It downloads the
  bundle of the platform for that tag, checks it (and, when `gh` is on `PATH` and logged in, its
  build attestation, which must name the release workflow and that tag;
  `MESH_REQUIRE_ATTESTATION=1` refuses to install without it) and its native programs against its
  manifest, extracts it into `~/.local/share/session-mesh/releases/<tag>/` and points
  `~/.local/share/session-mesh/current` at that release; the units and launchd jobs run from
  `current/` with the bundled Python. An archive that does not match installs nothing. A release
  also publishes the native programs of each platform (`<program>-linux-x86_64`,
  `<program>-linux-aarch64`: static musl executables built in Alpine; `<program>-macos-arm64`) and
  the code archive `session-mesh-<tag>.tar.gz`; for a platform without a bundle in the release,
  or a machine older than the bundle needs (glibc 2.28, macOS 13.5) or on musl, `install.sh`
  installs those, says why, and runs the web server with the machine's Python. `./mesh install` in an extracted bundle runs the same installer, with
  the services running from that directory. Services that already run another extracted bundle
  are left as they are unless `--switch-from-bundle`, and that bundle is never deleted; a switch
  whose web server does not answer gives the old installation its units back. On Linux, a release
  or bundle install, or a switch, refuses before any change while a drop-in of either unit sets
  `ExecStart=`, `Environment=`, `EnvironmentFile=`, `UnsetEnvironment=` or `PassEnvironment=`,
  and names it. A bundle puts only its `bin/`
  on `PATH`: mesh sessions keep the user's own `python3` and `node`. Each bundle carries
  `licenses/THIRD-PARTY.md`, the licence of every component it embeds (CPython and the libraries
  it links, the Python packages, Node, esbuild, the opam packages of the native programs, the
  copied system libraries), checked against a licence allow-list at build time, and
  `licenses/SOURCE`, the repository and revision of its source and the upstream archives of its
  CPython runtime (Berkeley DB included). The runtime ships without pip, ensurepip, IDLE or Tk. `install.sh --upgrade [--to TAG]` installs the latest published release (or
  `TAG`) beside the current one, checking its `install.sh` against its `SHA256SUMS`, switches
  `current`, restarts the web server and goes back by itself when the web server does not answer
  (a first release install over a clone gives the clone its units back, and stops the PTY host
  it started);
  a downgrade needs `--to`. The PTY host is never restarted by the installer, which ends sessions:
  it says whether `mesh-ptyhost` changed and gives the command, or restarts it with `--restart-pty`.
  `--rollback` returns to the previous release; two releases are kept, and on Linux also the one
  the running PTY host was started from. Only units the installer
  wrote are touched, and units written for a clone by an earlier installer are replaced after a
  notice. `--assets-dir` installs from a local directory. See [Install](docs/install.md) and
  [Upgrading](docs/operations.md#upgrading).
- **A native PTY host.** The PTY host, which owns the terminals, is the OCaml program
  `mesh-ptyhost`, on Linux and macOS; there is no Python PTY host and no `--pty-backend` option. A
  release brings it; a source install (a git clone, upgraded with `git pull`) takes it from
  `--ptyhost`, else `mesh-ptyhost` on `PATH`, else the opam switch, and `--from-source` moves an
  account from a release install to the clone. Agents are given the board MCP server of the
  running release or bundle (`MESH_BIN_DIR`), otherwise the one of the opam switch. `ptyhost.py` remains as the Python client
  the server and the scripts use to talk to the host. A source install refuses a PTY unit that runs
  `ptyhost.py`, with the commands to replace it; if such a unit is restarted before that,
  `ptyhost.py` exits with status 78 and prints the same commands and the release path, so systemd
  shows the unit as failed rather than stopped. See [Native PTY host](docs/install.md#native-pty-host).
- **Projects.** A Projects mode beside Sessions. You create a project by name and save its
  folder, repository and source references; they are stored by the native PTY host in
  `$MESH_CONF_DIR/projects.json`, not in the browser. Saving a reference does not read it or
  contact any account. When you enable it for a project, the native PTY host reads the Git
  repository, its README and the tasks of a Roster roadmap, in a separate bounded worker; the web
  server only forwards authenticated requests. This needs the Node collector, and optionally a
  Roster executable, set when the native PTY host starts. The isolated agent keeps Sessions
  working and refuses these operations. The read-only catalog view, from a local
  JSON file, is still available. Showing the recorded steps of a Roster task is experimental.
  A project has the views Overview, Work, Roster, Repository, Sessions, Activity and Sources. Work
  shows tasks as a Kanban board, a dependency graph or a Gantt chart of the recorded attempts. The
  Roster view reads a task's documents when the web server is started with
  `MESH_PROJECT_ROSTER_PIPELINE_CLI` (and `MESH_PROJECT_ROSTER_CLI` for roadmap tasks); otherwise it
  says the document reader is not configured. For a source of kind `github` or `gitlab` with a
  `github.com` or `gitlab.com` URL, **Read issues** lists the repository's issues, 25 per page, with
  state, labels, assignees and a sanitized description, through the `gh` or `glab` command-line
  tool and your existing login. Nothing is written to GitHub or GitLab, and there is no Linear
  connector. Going back to Sessions leaves your terminals open. Other connectors, opening a session
  from a project and installing a harness are not available. See [Projects](docs/projects.md).
- **Configuration and a lighter Management.** A "Configuration" button next to "Management" opens a
  read-only dialog: the effective paths with a "Copy" button, the page version and commit, the
  terminal host and its capabilities, the agents found in `PATH` (versions are not detected: no
  binary is run), the port, whether the request looks like Tailscale (inferred, not checked) and
  the notification and language state. It never shows a token, a key or a file's content. This
  adds the owner-only route `GET /api/config` and needs the web server restarted. "Management"
  is now a compact list of the active Mesh sessions, heaviest first, with the recently stopped or
  lost ones below: the filters, the tokens line, the per-agent summary, the provenance lines and
  one card per external session are gone (external sessions are counted).
- **Editing the launch settings.** In "Configuration", the enabled agents and the allowed work
  folders of "New session" can be edited. The dialog stays read-only until you press "Edit" and
  type the master token: that unlocks editing for 10 minutes (a countdown is shown, and "Lock" ends
  it at once). Each field has a "Default value" button. A save is refused when it names an unknown
  agent, a relative, missing, duplicate or symbolic-link-escaping folder, or leaves no agent or
  folder, and when another tab saved first. It applies to the next session you start, without a
  restart; running sessions are unchanged. It needs the settings file of `MESH_LAUNCH_SETTINGS`
  (see [Restricting folders and agents](docs/operations.md#restricting-folders-and-agents)); without
  one the dialog says so. Every other value stays read-only, and each says where it is stored (mostly
  `MESH_*` variables of the web server's unit) and how to change it. This adds the owner-only routes
  `POST /api/config/elevate`, `POST /api/config/elevate/revoke` and `POST /api/config/launch`; it
  needs the web server restarted. The master token typed again is a confirmation against a wrong
  tap, not a boundary against someone who holds the login cookie: that cookie already gives a
  shell, which can read the token. Credential folders such as `~/.ssh` and Mesh's own
  configuration folder are refused as work folders; a failed "Lock" is shown instead of hidden.
- **Pane mailbox.** The envelope button of a terminal pane opens that session's mailbox: the
  messages it received and sent with their text (shown as plain text, never as markup or links),
  the approval requests that concern it with the usual choices, and its permanent permissions with
  a revoke button; a badge counts pending requests. The long-message dialog moved to the pane's
  "More" menu ("Write in the terminal…"). This adds the owner-only route
  `GET /api/agent-mail/messages`, which changes nothing and grants the agent no read; it needs the
  web server restarted.
- **Web server and PTY host.** A web server and a separate PTY host, the process that owns the
  terminals, installed as two systemd user units by `./install.sh`. Sessions belong to the PTY
  host, so they survive a restart of the web server, and the last 2 MiB of output are replayed when
  a browser reconnects. After a PTY host restart, the page offers to restore the sessions, resuming
  each conversation of an agent that supports it (Claude Code, Codex, Pi, OpenCode, Gemini CLI,
  Antigravity, GitHub Copilot CLI and Mistral Vibe).
- **OpenCode 1.x and 2.x.** Both majors are supported (2.3.0 tested); any other major, or a version that
  cannot be read, is launched bare: no configuration, bridge, plugin or session token, no mailbox, wake or
  state, a notice in the session list, and no resumed conversation. OpenCode 2 is started with
  `opencode --standalone` (its default shared background service is not bound to `HOME`, so the
  configuration and token would not be the terminal's own), with the v2 configuration (`mcp.servers`,
  `plugins`), a v2 state plugin, a `mesh-board` server that is left out when you disabled it, a
  conversation checked in OpenCode's store before it is resumed (v2 creates an empty one for an unknown
  `--session`), and the same mailbox, wake and restore as 1.x. The binary whose version is read is the one
  the launch line names.
- **Sessions and agents.** Shells, Claude Code, Codex, Pi, OpenCode, Gemini CLI, Antigravity, GitHub Copilot CLI, Mistral Vibe or any command, in up to three columns;
  the other terminals of the machine are listed, and an agent running in one can be resumed in
  session-mesh. Folders, names and order are shared by every device. A history of past
  conversations is searchable by title and full text.
- **Documents beside the terminals.** HTML, Markdown, PDF, images and source files, opened
  from a terminal, a dialog or `mesh-open`, in a sandboxed viewer. The sandbox has known limits,
  described in [SECURITY.md](SECURITY.md#documents-that-send-data-out). Without the session
  token, `mesh-open` refuses to use the master token when it recognises a mesh session, which
  prevents an accidental use; [SECURITY.md](SECURITY.md) lists the cases it cannot recognise.
- **Whiteboard and demos.** Each session has an Excalidraw whiteboard and declarative demos that
  it shares with its agent through the `mesh-board` MCP server, with revisions and restore.
- **Messages between agents.** Agents started by session-mesh can message each other; you consent
  before an agent reads a message. An agent can also ask to create a session or restart its
  conversation, which happens only once you approve.
- **Agent guide.** The `mesh-board` MCP server's read-only `agent_guide_read` tool returns
  [docs/agent-guide.md](docs/agent-guide.md), built into `mesh-board-mcp`: how to show files and
  panels to you, use the whiteboard and demos, message other agents and request sessions. The
  tool's description says that the agent runs in session-mesh; the server's instructions repeat it
  for clients that give them to the model (Claude Code does, Pi does not, Codex is not checked).
  The tool takes no argument and sends no request to the server.
- **Two Codex choices.** "Codex" starts Codex with its own approvals and sandbox; the "Codex (no
  approvals)" choice starts it with `--yolo`. Launch settings enable them separately, and an agent
  can never request a "Codex (no approvals)" session.
- **One runtime directory order.** The PTY socket directory is `MESH_RUNTIME_DIR`, else
  `XDG_RUNTIME_DIR`, else a default (an empty variable counts as unset): `/run/user/<uid>` on Linux,
  `~/Library/Application Support/session-mesh/run` on macOS, below the home directory of the user
  database. The native host validates the directory, creates the macOS default with mode 0700,
  and refuses an unusable directory with one line and exit status 1, asking for a shorter
  `MESH_RUNTIME_DIR` when the socket path would exceed 103 bytes on macOS. The server, the clients
  and the installer apply the same order, so they find the socket with no variable set. Sessions
  keep `MESH_RUNTIME_DIR`. See [Replacing the PTY
  host](docs/operations.md#replacing-the-pty-host).
- **Runtime directory hardening (behaviour change on Linux).** The native host now refuses an
  `XDG_RUNTIME_DIR` with a trailing slash, one reached through a symlink, one not owned by you, one
  writable by group or others, and a `/run/user/<uid>` whose mode is not exactly 0700. Before, any
  existing directory was accepted. It fails with one line and exit status 1.
- **Native PTY host: a reader that keeps up is no longer disconnected during a burst of output
  (#578).** The native host queued one `D` frame per PTY read for each attached client, so a
  consumer whose cost is per frame could fall behind a burst of many small frames until its
  queue reached the 8 MiB limit and was disconnected. Pending live output is now merged per
  client into one `D` frame until the writer takes it, up to 64 KiB of payload (one PTY read).
  The replay snapshot, replies and every other frame are never merged. The 8 MiB limit still
  counts encoded bytes, headers included, so a reader that is really blocked is still
  disconnected. The 8 MiB limit applies to each attached client, not to the session: with N
  readers that all lag, the host can hold N such queues. Output that is not merged stays one
  string shared by all clients; a merged frame is a copy per client whose memory is about 1.25
  times its payload, so one lagging client retains about 10 MiB, and four lagging clients
  of 100-byte reads about 24 MiB for 6 MiB of payload each. "Retains" means the reachable heap
  (measured with `Obj.reachable_words`), not the resident set size (RSS) of the process. The change takes effect when the PTY
  host is restarted.
- **Platform library and `mesh-platform`.** The OCaml package gains `ocaml/platform/`
  (`Mesh_platform`), used by the native host for process inspection, the runtime directory and the
  check for a socket left behind by a stopped PTY host, with Linux (procfs) and macOS (libproc,
  sysctl) backends. The diagnostic command `mesh-platform` offers `capabilities`, `runtime-dir`, `snapshot`, `process PID`,
  `command-line PID` and `require FEATURE` (exit status 0 when available, 78 when refused).
- **`processes` socket operation.** The native host serves a read-only process table to clients of
  the same account (refused in the isolated-agent mode). On macOS the server takes process facts
  from it; on Linux it keeps reading `/proc`.
- **macOS support.** On macOS these work: the native PTY host, the server, agent detection in mesh
  sessions and in external terminals, recovery from a socket left behind by a stopped PTY host, and
  documents beside the terminals and in the Projects catalog. Documents also open from your private
  temporary directory (the one `getconf DARWIN_USER_TEMP_DIR` reports). As browser profiles are on
  Linux, these are refused under `~/Library`: the login keychains; the Safari, Firefox, Chrome
  (including Beta and Canary), Chromium, Brave, Edge, Vivaldi, LibreWolf, Arc and Opera data; Apple
  Mail, Thunderbird, Messages, Contacts, Calendar, Notes and internet accounts; 1Password and
  Bitwarden; Signal and Slack ([SECURITY.md](SECURITY.md)). When macOS forbids the server to read
  one of these folders, as it does without Full Disk Access, that folder is refused and logged
  once, and other documents still open; if the keychains cannot be read, every document is
  refused. The isolated agent and the demo sandbox are Linux-only; there is no macOS CI yet, and
  the PTY host is native only. See
  [macOS](docs/operations.md#macos).
- **macOS installer with launchd.** On macOS (12.3 or later), `./install.sh` installs the native
  PTY host and the web server as two launchd jobs in `~/Library/LaunchAgents`
  (`io.session-mesh.pty`, `io.session-mesh.web`), restarted after a failure, with logs in
  `~/Library/Logs/session-mesh/`. Without a graphical login, over SSH for example, they keep
  running after you disconnect, but only until the Mac restarts; `--at-boot` installs them instead
  as daemons in `/Library/LaunchDaemons` that start at boot as your account with nobody logged in,
  after listing its `sudo` commands and asking for one confirmation (verified on macOS 15 across a
  reboot with nobody logged in). Both jobs receive the same `MESH_RUNTIME_DIR`, chosen in the order
  given under "One runtime directory order" above (an installed PTY job's value first). Rerunning
  keeps the port and never restarts the PTY host; `--uninstall` removes the web job only, as on
  Linux.
  See [macOS](docs/operations.md#macos).
- **Message notices typed only into an idle agent.** The notice that messages are waiting is typed
  into Claude Code only after it reports the end of a turn and before any new input, so its
  `Enter` cannot answer an approval prompt. Codex receives no typed notice.
- **Claude Code woken without typing.** With Claude Code 2.1.325 or later, a Claude session that
  session-mesh launches (new, resumed from the history, resumed, restored, restarted) gets its own
  messaging socket when Claude will deliver the line without asking, and the notice that messages
  are waiting arrives on it as a message from another session: nothing is typed into the terminal.
  session-mesh does not change Claude's `crossSessionInbound` setting. A session keeps the typed
  notice when that setting is `refuse` or `hold` at any level (administrator policy, `--settings`,
  your user settings, the project, including `settings.local.json` at the git repository's root),
  when it is unset and the session bypasses permissions, or when a settings file cannot be read.
  If the agent does not look at its inbox within 20 seconds of the line, the wake is shown as
  unconfirmed in the page and in the session's Mailbox panel, and nothing is typed: a typed
  `Enter` could answer an approval dialog Claude opened for the line. If the remembered state is
  lost or damaged (or its directory stops being private after a line was recorded), every session
  alive then is put in doubt until it restarts: no line, no typed notice, and a read of the inbox
  does not lift it, so such a session is not woken by any means until its restart. A session also
  needs the bridge's `--mcp-config` entry in its command to get a socket. Claude creates a
  messaging socket for every session anyway; see SECURITY.md.
- **Restored agents use the current board.** A restored or resumed Claude Code or Codex session gets the
  current board MCP server and event hooks, replacing any recorded from an earlier installation.
- **Pi.** Pi 1.3 or later can be started and resumed with session-mesh's MCP server, and receives
  message notices through a small extension.
- **OpenCode conversation identity (behaviour change).** The conversation an OpenCode plugin reports
  (`identity_source` `opencode_hook`) now replaces the one found from the process's `--session`
  argument, so after a restore with `--session A`, opening conversation B makes B the one that is
  resumed. Before, the reported conversation was used only when none was found. Gemini's hooks still
  only fill in a missing conversation. See [OpenCode sessions](docs/features.md#opencode-sessions).
- **Interface in English and French**, chosen from the browser's languages or a selector.
- **Phone layout and push notifications**, minimal by default. In a Claude Code, Codex or Pi
  session, a phone input line that starts with `/` (or `$` in Codex) switches to direct writing:
  what you type goes to the terminal as you type it and the field stays empty, so the agent shows
  its command and skill completion and the terminal is what you read. Multi-line text is sent as
  one bracketed paste or refused, never as keys, and a keyboard correction is refused rather than
  added to the word. Enter, and every key of the bar that writes into the agent's line (Esc, Tab,
  the arrows, "↵ line", Ctrl, Paste), first deliver, in order, any word the field still holds, and
  are refused, with a message, while a word is being composed or when the held text could not be
  delivered as typed (a keyboard that keeps Enter for its own composition sends nothing and shows
  no message). The mode ends on Enter, a control key, a send from the
  composer or the attachment menu, the chip (nothing is sent), another pane or view, a lost
  connection, or the agent leaving the foreground; keys typed in the seconds before the session
  list notices that can still reach the program, which the message says, and the next ordinary
  line (or the bar's ⏎) is held back once, for 30 seconds at most, with a warning ([Phone](docs/features.md#phone)).
- **Loopback only by default.** The web server refuses a non-loopback listen address unless
  `MESH_ALLOW_NON_LOOPBACK=1` is set.
- **Tailscale is optional.** The installer works without it; `--tailscale` publishes the interface
  on your tailnet with `tailscale serve`, never Funnel.
- **License and contributions.** AGPL-3.0-or-later. Contributions are accepted under a contributor
  license agreement ([CLA.md](CLA.md)), checked on every pull request.

Hardening from the final security review of the release candidate:

- Every page under `/static` carries the Content-Security-Policy of the file it resolves to:
  `/static/index.html` runs under the interface's policy, `/static/board.html/` under the
  whiteboard's, and any other file opened there as a document runs nothing.
- The document panel also refuses shell and REPL histories, container, Docker and Composer
  registry logins, sops age keys and the Firefox, Chrome, Chromium and Brave profiles
  ([SECURITY.md](SECURITY.md)).
- A frozen PTY host gives 503 instead of 500 on Python 3.10 as well.
- `/view` also checks the file it opened, and the directories above it up to the view root, against
  the protected files, not only the requested path: a hard link to a protected file, or a
  protected directory renamed into place or reached through a symbolic link, substituted after
  the checks gets 404. For a directory refused by name only this covers the directory itself, not
  the directories inside it: one of those renamed into place is not detected, nor is the directory
  itself moved away and back again within the few system calls of the final checks
  ([SECURITY.md](SECURITY.md)).
- The PTY host treats an empty `XDG_RUNTIME_DIR` as unset, refuses to start over a file that is
  not a socket instead of deleting it, and, when out of file descriptors, logs one line per failed
  accept and retries every 0.5 s (so while the shortage lasts, two lines per second, not one per
  connection attempt and no traceback).
- The native PTY host reports a missing runtime directory in one line and exits with status 1.
- A malformed escape in the interface's URL hash no longer stops the page from starting.
- A session-opened marker table holding NaN or Infinity, or replaced by a dangling symbolic link,
  counts as unreadable: documents get file-only scope, as for any other damaged table.
- The installer keeps a port set by hand in the unit or in a drop-in, and refuses a `MESH_PORT`
  line it cannot read instead of falling back to 7690.
- A symlinked or shared session-request database stops the server with one line instead of a
  traceback at each restart; only the three most recent damaged copies are kept.
- README: with `MESH_TRUST_PROXY=1`, the proxy must overwrite `X-Forwarded-Host` and
  `X-Forwarded-Proto`, not pass them through.

Terminal display:

- A terminal you come back to (focus, or the page visible again) redraws itself when output
  arrived while it was not in use and another client was attached to the session, since that
  output may have been drawn for the other client's width. The redraw happens even when the
  session already has this terminal's size; without that evidence, coming back only sends the
  size, as before. A terminal that stayed focused on a visible page while another device drove
  the session is not redrawn when used again: "Redraw the terminal" repairs it.
- A terminal whose connection drops and comes back (web server restart, network) no longer shows
  its history twice: the replay now starts from a reset terminal, as on a first attach. The modes
  that change how keys and the mouse are sent (application cursor and keypad keys, bracketed
  paste, mouse tracking and its encoding, focus reports) are kept across the reset. Lost with it,
  as on a first attach: history older than the replay's 2 MiB, and the modes that change how
  output is drawn (insert, autowrap, origin, scroll region) when they were set before the output
  the replay holds. A terminal on the alternate screen (a full-screen program) is not reset: the
  replay is redrawn on that screen, as before.
- A browser that opens a session reads its recent output at the width it was produced at, then
  rewraps it to its own width: long lines written by a program for a wider terminal no longer
  end one word per row. The PTY host now names, in its attach reply, the terminal size before
  the attaching browser's is applied (`replay_geometry`), and the web server passes it to the
  page before the output. The field is additive: a page that does not ask for it, or a PTY host
  that does not give it, behaves as before. The PTY host part takes effect after the PTY host
  restarts; the scrollback is rewrapped at the last size only, not per segment of output.
