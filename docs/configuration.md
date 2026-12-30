# Configuring session-mesh

This page lists the command-line tools that the installer puts on your `PATH` and the environment
variables the web server reads. The installation itself is in [install.md](install.md); upgrades,
token replacement, a second mesh for testing and the other operations are in
[operations.md](operations.md).

## Command-line tools

The installer links these into `~/.local/bin`.

| Command | What it does |
|---|---|
| `mesh-open FILE` | Shows a local document in the interface (a web page is refused: open it in a browser). From a mesh session it opens next to that session's pane; `--watch` reloads it when the file changes. |
| `mesh-attach [NAME]` | Opens a new mesh session in the current terminal, or attaches to `NAME`; `-l` lists sessions. Closing the window only detaches. |
| `mesh-rename NAME` | Renames the current mesh session; `--folder FOLDER` files it, `-s SESSION` targets another one, `--clear` restores the default name. |
| `mesh-logout-all` | Logs out every browser at once. The token and the sessions are unchanged. A native program, not a Python script: a release links its own; a source install links the one `scripts/bootstrap.sh` installs in the opam switch, and when that switch lacks it, the installer warns and makes no link (a link of your own is left as it is). Build it with `MESH_OPAM_SWITCH=<switch> bash scripts/bootstrap.sh --install-only`, then run `MESH_OPAM_SWITCH=<switch> ./install.sh` again with the same switch. |

## Environment variables

The web server reads its settings from its environment. Set them with
`systemctl --user edit session-mesh` (lines `Environment=NAME=value` under `[Service]`), then
`systemctl --user restart session-mesh`; restarting the web server does not end sessions. On macOS,
see [macOS](operations.md#macos).

| Variable | Default | Effect |
|---|---|---|
| `MESH_PORT` | `7690` | Listen port. Set by the installer from its own environment; a rerun without it keeps the installed port. Sessions started by the web server receive it; another port needs extra steps for the command-line tools and `mesh-attach` sessions: see [Using another port than 7690](operations.md#using-another-port-than-7690). |
| `MESH_HOST` | `127.0.0.1` | Listen address. Anything other than `127.0.0.0/8`, `::1` or `localhost` is refused at startup. |
| `MESH_ALLOW_NON_LOOPBACK` | unset | `1` allows a non-loopback `MESH_HOST`, with a warning. The token and cookie then travel in clear unless a TLS proxy fronts every request. |
| `MESH_TRUST_PROXY` | unset | `1` declares a reverse proxy on this machine that sets `Host` to the server's own address (nginx's default): its `X-Forwarded-Host` and `X-Forwarded-Proto` are then believed, from local connections only, so the proxy must set both itself, overwriting any value the client sent (nginx: `proxy_set_header X-Forwarded-Host $host;` and `proxy_set_header X-Forwarded-Proto $scheme;`), never pass them through. Not needed with `--tailscale`, nor with the [Caddy setup](operations.md#https-on-a-vpn-address-with-a-reverse-proxy), which keeps `Host`. Without it behind a proxy that rewrites `Host`, the page loads but every action is refused (403). |
| `MESH_CONF_DIR` | `~/.config/session-mesh` | Token, cookie generation, session snapshot, names and folders, projects, runner settings (`settings.json`: the operator name of the Configuration dialog, the recent folders of the "New session" dialog). Absolute path. The command-line tools read the token there, so when you move it, export the same value in the shell where you run them outside a mesh session. |
| `MESH_CACHE_DIR` | `~/.cache/session-mesh` | Uploads and the history index, including the full-text database; the folder and id of recent Codex rollouts (`codex-rollout-meta.json`). Absolute path. |
| `MESH_OPAM_SWITCH` | written by the installer | Switch where agents find `mesh-board-mcp` in a source install. Unset, the server uses `OPAM_SWITCH_PREFIX`, then `_opam/` in the checkout ([Native PTY host](install.md#native-pty-host)). |
| `MESH_SESSIONS_WAIT` | `2` | The most seconds a `GET /api/sessions` without `since` waits for a fresh read of the PTY host's list before it answers from the list as it is; `0` never waits. The value is one to six digits, optionally followed by a point and decimals (`0.5`, `10`); any other value (`1e1`, `inf`, `-1`, ` 1.5 ` with spaces) is replaced by 2, with one line in the log ([The session list](sessions-api.md)). |
| `MESH_PUSH` | on | `0` turns push notifications off. |
| `MESH_ANSWER_BUTTONS` | off | `1` adds answer buttons to detailed notifications ([Answer buttons in notifications](operations.md#answer-buttons-in-notifications)). |
| `MESH_LAUNCH_SETTINGS` | unset | Absolute path of a JSON file that restricts the folders where sessions can be created and the agents offered ([Restricting folders and agents](operations.md#restricting-folders-and-agents)). |
| `MESH_CLAUDE_TUI` | `fullscreen` | The `tui` setting that the mesh puts in the inline `--settings` of a Claude command it builds, when that command has none. It governs new launches, and resumes whose recorded command has no `--settings`. A session already recorded keeps the renderer it was started with: its recorded command carries the `--settings` the mesh injected, and an existing `tui` key is never replaced, so sessions started before this default keep `default`, and sessions started after keep `fullscreen` even if the variable is set to `default` later. `default` selects Claude's classic renderer; any other value, or none, is the fullscreen one, whose selection is copied through OSC 52 (see copy on select in [Features](features.md)). Read by the web server at start. |
| `MESH_UPDATE_CHECK` | on | Read by the PTY host, not the web server, as the default of the file `update-notice` of the configuration directory, which overrides it and applies without a restart (`check=0`, `notice=minor`...: [Update notice](operations.md#update-notice)). `0` turns the update notice off: no request to GitHub, no banner, no log line ([Update notice](operations.md#update-notice)). |
| `MESH_UPDATE_NOTICE` | `all` | Read by the PTY host, as the default of the `update-notice` file (`notice=` line). Which newer releases the update notice announces: `all`, `minor`, `major`, `security` or `none` (no request). A security release is announced at every level but `none`; an unknown value counts as `all`. |
| `MESH_UPDATE_DEBUG` | unset | Read by the PTY host. `1` logs why an update check failed. |
| `MESH_PROJECT_HOOKS` | on | `0` (or `off`, `false`, `no`) stops adding the read-only project context hook to the sessions started or restored afterwards: at session start, Claude and Vibe receive the ids of the session's tracked tasks and the counts of its questions, Codex the ids of its folder's tasks once you have trusted the hook in Codex ([The project context hook](agent-hooks.md#the-project-context-hook)). |
| `MESH_CODEX_QUEUE_WAKE` | on | `0` (exactly; any other value, an empty one included, leaves it on) stops the mesh waking a Codex session with `codex queue` when agent mail arrives ([Waking Codex with codex queue](operations.md#waking-codex-with-codex-queue)). |

Extra arguments for an agent are not an environment variable: they live in
`~/.config/session-mesh/agent-launch-options.json`, written from "New session" or from
"Configuration" ([Extra options per agent](operations.md#extra-options-per-agent)).

`WL_HOME` is not a server setting, but the Projects view reads the project tracker with the web
server's `WL_HOME` (unset: `~/worklog-data`, else `~/worklog`). Sessions do not receive the web
server's value: when you set it, give the same absolute path to the web server here and to the
sessions in your login shell's startup file
([The Projects view and the project tracker](features.md#the-projects-view-and-the-project-tracker)).

The installer reads `MESH_OPAM_SWITCH`, `MESH_PORT` and `MESH_REQUIRE_ATTESTATION`.
It uses `MESH_PYTHON` only to validate an existing legacy Python job during
migration, rollback or macOS uninstall; see [install.md](install.md).

## The source code link

If you run a modified version for other people over a network, the AGPL requires you to offer them
its source code. The "Source code" link at the bottom of the sidebar is there for that: change its
`href` (the `#source-link` element in `static/index.html`) to the address of your modified source.

## Forge watch pilot

An agent can ask Mesh to watch a GitHub pull request, issue or workflow run, or a GitLab merge request, issue or pipeline. Mesh requires
the owner's approval, either in the page or through a configured automatic-watch policy,
before reading the object. Token validation and metadata checks are separate operations.

### Enable it

When the native web binary includes the GitHub and GitLab forge clients, forge watch is enabled
at start, creating an empty `<MESH_CONF_DIR>/forge-watch/tokens/` directory if needed. The directory
must be owned by the user running `mesh-web` and must not be group- or world-writable. The owner can
add credentials from Configuration. If the directory is unsuitable, the main Mesh page shows a setup notice
to the owner. If forge watch fails to start, the notice points to
the `mesh-web` startup logs.
Enabling or disabling it needs a restart of `mesh-web`. An MCP server started after that advertises the `watch` tools;
a session whose MCP server started earlier does not list them.

### Credentials

In **Configuration > Forges > Accounts**, choose **Add account** to enter a GitHub.com or
GitLab.com token. An empty alias selects the implicit credential. An alias cannot be renamed.
The host's default account and an individual account's automatic-watch policy can be changed
here. Under **Projects**, choose a configured account on the project's forge or inherit the
host default. Existing watch identities and explicit project selections are preserved when
changing a default. Other HTTPS forge hosts keep the private-file setup below.

Put each implicit credential in a private file under `tokens/`, named after the lowercase host, for example
`tokens/github.com` or `tokens/gitlab.example.org`. It holds one read-only token on a single
line. It must be a regular file owned by the user, with no group or other permissions. A
file that does not meet these rules is not used. Mesh reads the file at each forge read, so you
can add or rotate a token without a restart. Never put the token anywhere else. HTTPS uses the
OS trust store. The pilot supports GitHub.com, GitLab.com and HTTPS hostnames with the standard
GitHub Enterprise or GitLab API paths.

A token reads every repository it can reach. Use one restricted to the repositories agents may
watch: a fine-grained GitHub token, or a GitLab project or group token. On GitLab, `read_api` can
read approval and pipeline data where the account can see it.

On GitHub, set **Issues**, **Pull requests** and **Actions** to **Read-only**. The setup notice
and **Configuration > Forges > Accounts** both preselect these permissions and a 90-day expiration.
Select the repositories to watch on GitHub. For private issues, check that the token has access
to the repository as well as read access to Issues.

### Several accounts on one forge

Give each additional account an alias and put its read-only token in
`tokens/@<alias>/<host>`. For example, use `tokens/@work/github.com` and
`tokens/@personal/github.com` for two GitHub accounts, or `tokens/@work/gitlab.com`
for a GitLab account. Use directory permissions `0700` and file permissions `0600`.
An alias starts with a lowercase ASCII letter and contains up to 32 lowercase letters,
digits, underscores or hyphens. The alias `default` is reserved.

Tell the agent the alias to use. It passes the alias as `account` in `watch.register`.
The approval dialog names the selected account. With no alias, Mesh resolves any matching
project's configured account or the forge host's default, falling back to `tokens/<host>` when
no default is configured. When the host has project overrides, if several projects share the
repository, a unique live session membership must identify the project. An ambiguous project
or unavailable selected account requires correction in Configuration. The selected account stays attached to the request on retries.
With an explicit alias, Mesh uses only its file. A missing file leaves that selection unavailable.
Watches on the same URL can use different accounts and show their aliases in **Info**.
Use the same alias when renewing a token for the same account. Give a different account a
new alias and approve its watches separately. Quota pauses can still affect all watches on
the same API host.

### Renew a credential

In the local Mesh interface, open **Configuration** and choose **Forges**.
Select the row for the host and account you want to renew.

- **GitHub.com** opens the fine-grained token form with read-only access to **Issues**,
  **Pull requests** and **Actions** and a 90-day expiration. Mesh does not change existing tokens
  automatically. If your token lacks Issues read access, create a new token, select the repositories
  on GitHub and save the replacement in Mesh. Mesh checks that the new token and the current token
  belong to the same GitHub account.
  Use the private-file setup above to recover an expired token whose identity Mesh cannot verify.
- **GitLab.com** can rotate the current active token before expiration if it has the `self_rotate`
  or `api` scope. Use a token with `read_api` and `self_rotate` for this workflow. The new token is requested
  with a 90-day expiration, and GitLab revokes the old one immediately. Mesh checks that each
  token it rotates is dedicated to a single configured account. Any other tool using the old
  token loses access as well.
  For an active token without either rotation scope, Mesh allows manual replacement with a new
  active token belonging to the same GitLab account. The expiry date is shown in Configuration.
  Mesh shows the expiry warning in Configuration and sends reminders to subscribed devices
  when push is enabled, seven days, one day, six hours and one hour before the token expires
  at midnight UTC at the start of the displayed expiry date. If Mesh was offline when several
  thresholds passed, it uses the most urgent due reminder. A token with no expiry date has no
  scheduled reminders.

Mesh saves successful replacements privately and existing watches pick them up on their next read.
Finish any manual file edit before starting a browser renewal. If the section was already open,
close and reopen it to refresh the file revision. Mesh serializes renewals. A manual editor working
concurrently outside that lock can race with the final write.

If Mesh reports that it could not confirm the directory update, verify the configured credential
file on the server. The replacement is visible and its persistence after restart is unconfirmed.
For GitLab, complete recovery before trying another rotation. Attempting to rotate a revoked token
can revoke its replacement. Keep the old token out of every other alias during recovery.
See [GitLab token reuse detection](https://docs.gitlab.com/api/personal_access_tokens/#automatic-reuse-detection).

Check the configured file and the private `.gitlab.com.renewal` marker in the same directory.
If Mesh received the replacement, the marker may contain it. An unfinished reservation can contain
padding or partial data. Verify any recovered credential locally, or create a fresh token on
GitLab if the replacement was lost. After installing and verifying the credential, remove the
marker. If Mesh confirms installation and reports a cleanup problem, verify the installed
credential and check the marker before trying another rotation. Keep the token and the marker out
of chat and logs.

Other forge hosts continue to use the private-file setup.

### The flow

1. The agent calls `watch.register` with the request URL and the optional account alias.
   If its credential file is unavailable, the answer is `forge_unconfigured`.
2. If the account's automatic-watch policy grants the new request, the watch starts. Otherwise
   Mesh answers `pending`. The approval names the session, repository, number, host and account.
   A pending request does not read the forge object.
3. The owner approves or refuses. On a desktop, the dialog can return after 60 seconds if the
   owner chooses Later. On a phone, open **Sessions > Decisions** and select the request. Choosing
   Later or closing the dialog keeps the request in Decisions without answering it.
4. After approval the watch starts at once, with no restart. The first successful poll
   establishes the baseline. Mesh adds notices for later comments and state changes, observed
   pushes and target branch changes, approvals, and available CI results. If the baseline
   read fails, the approval stays and the agent's next `watch.register`
   retries it.
5. The agent reads notices with `watch.inbox` and dismisses them with `watch.ack`.
   `watch.register` returns the ID of an existing active watch even during a forge outage.
   An approval whose baseline has yet to succeed still needs a forge read and returns
   `forge_unavailable` while that read fails.

A refusal is reported once, as `refused`. A later `watch.register` for the same request asks
again. An agent can have 8 pending requests, and Mesh holds 64 in total. An agent can also
have at most 32 requests pending or approved, automatic approvals included, and Mesh holds
128 in total. Beyond these limits `watch.register` answers `limit`.

An approval is bound to the session incarnation. A session that uses a name again needs
new approvals, except when an owner-authorized and verified restore transfers the existing
watch approvals to the new incarnation of that same conversation. The owner can stop a watch
from the session's **Info**, with **Stop watching**: polls, notices and wakes stop. An existing watch record stays listed in **Info**, marked
stopped, with **Resume watching**. Resuming takes a fresh baseline and skips events from the
pause. If the first baseline failed before Mesh saved a watch record, Stop still revokes the
approval and the agent must register again to start watching. A `watch.register` for a stopped
watch asks the owner again even when that account has automatic following enabled. Approval resumes the watch the
same way. After a refused restart, another request keeps the row marked stopped and disables
**Resume watching** while the approval is pending. Requests and approvals of sessions that
no longer exist are removed, except while a retained restore offer protects their watch state. A verified restore
transfers this state; discarding the offer lets it be removed.

Mesh checks open requests after one minute. Each unchanged check doubles the delay
up to one hour. A change returns an open request to one minute. Closed and merged
requests are checked hourly, so a comment or reopening may take an hour to appear.
The schedule survives a restart. Checks run on the next polling pass after the delay.

Push and target branch notices report the difference between successive observations of
the head commit and target branch. Several intermediate changes may be combined or missed
if they occur between two polls. An existing watch establishes its first baseline for any
newly available event type without replaying its history. Access to CI and approvals depends
on the configured token and forge. When an optional signal is unavailable, the watch can
still deliver other events.

Mesh revalidates each page with its ETag when available. It keeps up to 32 MiB of
response bodies in memory. A restart clears this cache. Low remaining quota pauses
requests to that API host until the reported reset or retry time, with a one-minute
fallback. Local delivery of queued notices continues during the pause.
On hosts with small quotas or a recent pause, Mesh reads one request at a time.
The available quota must cover a full read of at least one watched request,
including all pages, after reserving up to 16 calls for concurrent activity.
Failed reads can consume part of that quota. A repeatedly failing request may
delay other watches on a host whose quota barely covers one read.

Upstream polls run in batches of at most 16, earliest deadline first. Checks with the
same deadline follow the rotating batch order. Each poll has a 45-second bound,
limiting how long a slow request can delay later batches. The pilot keeps at most 128 watch
records and 20,000 forge event identities per watch. It removes the oldest eligible stopped
watches to make room. **Info** then no longer offers to resume them. The agent can register
again. Watches stopped at the limit keep their row while they have unread notices the agent can
still read. When the events of a poll, a first baseline or a resumed one would exceed the event
limit, Mesh discards the new events and stops the watch. On a poll, Mesh saves any deliveries
already queued in the same commit, before the stop notice. The web server logs the stop against
the watch ID. The agent receives one notice,
`Forge watch stopped: event history limit reached for <url>`, which it reads with
`watch.inbox` like any other. **Info** marks the watch "stopped: event limit reached", without
**Resume watching**, since a resume would reach the same limit. A `watch.register` that hits
the limit answers `limit`. A later one is a request for the owner, as for any stopped watch,
and the watch stops the same way if the limit is reached again.

The session's **Info** disclosure links each approved watch, also while its first read is pending
or after it failed (marked "not watching yet"), and each stopped one, by repository and request number. Its tooltip shows the last observed PR or MR title. A new watch gains a title after
a successful poll. Opening **Info** uses the local watch data.

### Approve automatically

`MESH_FORGE_WATCH_AUTO_APPROVE` makes Mesh approve requests without a dialog. Its value is `*`
for every host, or a comma-separated list of hosts, for example `github.com,gitlab.example.org`.
Unset or empty keeps it off. An invalid item turns the whole setting off, and the log says so.
Mesh reads it at start. This legacy setting supplies an implicit account's policy when no
account-specific policy is configured. Named accounts require approval by default. In
**Configuration > Forges > Accounts**, enable or disable automatic following individually
for each account, including named accounts. The account policy applies to new requests.

Automatic approvals are marked in **Info**. When opened or reloaded, the Mailbox panel indicates
that automatic approval may apply if the legacy startup setting or an explicit account policy
is enabled. Existing approvals stay valid
if you later remove the setting or disable the account policy. A refusal
is reported to the agent before any automatic approval, and a request for a watch you stopped
is never approved automatically: you decide it in the dialog or in the phone's Decisions view.
If you refuse it the watch stays stopped.

### Removed setting

`MESH_FORGE_WATCH_CONFIG` and its JSON file are removed. Mesh ignores the variable, never
opens the path, and logs a line saying so. Move each credential to `tokens/<host>`. Watches
that existed before the upgrade end (they cannot be resumed), and agents must request them again.
