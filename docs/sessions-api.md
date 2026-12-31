# The session list: `GET /api/sessions`

`GET /api/sessions` answers from a session list the web server keeps in memory. One background round at
a time reads the PTY host's list, describes the sessions and writes the restart snapshot; a request never
runs a listing of its own, and never waits for the sessions to be described. A request with `since`
answers at once; one without waits at most for a read of the PTY host's list (see [Request](#request)).
A change (a new session, a rename, an agent that finished its turn) is listed by the next round. This
page is the contract for a client of that route.

## Rounds

A round starts when a request asks for one, or 10 seconds after the previous round; two rounds never
run at once, so the requests that arrive during a round share the next one. A round:

1. reads the PTY host's `list` and publishes it at once (below);
2. describes every session (agent, conversation, state, last message);
3. records the restart snapshot. The snapshot is never written from a row that is not described, and a
   session the host lists but the round did not describe keeps its previous snapshot entry: it is
   never offered for restore while it runs. A description made from an older host list than the one
   already recorded is not written over it;
4. publishes the described rows. Until then, a session the round's read newly listed stays a
   `ready: false` row, also while the snapshot is being written.

A request without `since` also asks for a read of the host's `list` apart from the rounds; requests
that arrive while one runs share the next. A request with `since` asks only for a round. Reads are
ordered by when they started, on a monotonic clock: a step of the wall clock changes nothing. Each read of the host's list, by a round or for a request, is published
at once: a session it newly lists gets a row with `ready: false`, built from the host's list, the
organisation (`mesh.json`) and the restart snapshot only, without reading `/proc` or any transcript, and
the sessions it no longer lists are removed. A round then describes the new rows. After the web server
starts, every row is such a row until the first round's description: the **skeleton**.

A host that does not answer `list` leaves the list and the snapshot as they were.

The fields read beside the list (`update`, `sessionRequests`, `agentMailConsent`, `forgeWatchRequests`) are read beside each
round, each on its own: one that fails keeps its last value and stops neither the list nor the snapshot.

## Interactive events

The local owner page also connects to `GET /ws/control/events`, one authenticated WebSocket per page.
It requires the owner credential and a same-origin WebSocket upgrade. Logout-all and server restart
close these connections along with the terminal sockets. The socket does not accept application
messages from the browser.

The server sends ordered JSON messages with `type: "control"`, a server `instance`, `now` (seconds)
and the available projection field (`opens`, `sessionRequests`, `agentMailConsent`,
`forgeWatchRequests`, `artifactChanges` or `artifactsUnrecorded`). Each field has an independently scheduled serial reader shared by every
connected page. The queue and the approval stores are read independently of the session list and of
one another. A successful relevant write requests fresh reads. A bounded periodic reconciliation also
covers changes such as request expiry. An unchanged field is suppressed for existing subscribers.
A new or reconnecting subscriber receives a fresh read of each field as it becomes available. An
unreadable store's field is omitted and the page retains its previous value for that field.

Open requests are ordered by `seq`. A session-scoped control open gives its incarnation in `identity`
(the session creation timestamp). The page handles eligible opens after its start, once the workspace
is restored, and deduplicates replayed entries. The queue retains at most twenty entries; transient
commands expire after twelve seconds. On return from the browser's page cache, the control socket
reconnects immediately so approvals can appear while the inventory is pending. With saved terminal
bindings, the first session-scoped open waits for fresh inventory and keeps later opens in order.
An open for a terminal with an unknown incarnation waits in sequence. A refused restore cannot
redirect an open to a replacement with the same name. Approval decisions and lease claims still
go through their existing HTTP routes.

`artifactChanges` says which session [artifact catalogues](session-artifacts.md) changed since the
server started: rows of `session`, `created` and an increasing `revision`, with a null `session` when
every catalogue may have changed. It holds no reference and no link. An open Artifacts panel reads its
catalogue again, through `GET /api/session-artifacts`, when the revision for its session changes. This
field is not in the inventory.

`artifactsUnrecorded` lists the sessions for which Notes confirmed an operation but Mesh did not
confirm the catalogue write: rows of `session`, `created` and `at`, the time of the last occurrence
in seconds. It is kept in memory, limited to the 64 most recent sessions, holds no reference and no
link, and is not in the inventory.

The inventory continues to include the legacy control fields. Once the page receives a control field
on the socket, that field's older inventory projection cannot override it, including during
reconnection. If a previously established WebSocket remains unavailable while HTTP works, control
fields await reconnection to obtain fresh values. The session list itself continues on its existing
polling schedule.

## Request

| Parameter | Meaning |
|---|---|
| `since` | A `generation` from an earlier answer: the answer then holds only what changed after it (below). Decimal, at most 16 digits; any other value, or a generation this server does not know, gives a full answer, never an error. |

Other parameters are ignored. A client may send `focus` (the sessions it wants described first): the
current round describes every session at once and does not read it.

A request **with** `since` answers at once. A request **without** `since` (a page load, or a client
that expects a session it just created to be listed) waits until a read of the host's list that started
after it is published, or until the round it asked for ends, at most `MESH_SESSIONS_WAIT` seconds
(default 2); while the host is known to be silent (its last read failed), at most 1 second. A read of
a host that is gone fails at once, so a session created as the host comes back is in the answer. A
session the host lists before the request arrives is therefore in its answer, with `ready: false` when
no round has described it yet, however long rounds last, except:

- when the host's `list` takes longer than `MESH_SESSIONS_WAIT`, or longer than 1 second while the host
  is known to be silent;
- with `MESH_SESSIONS_WAIT=0`, where every request answers from the list as it is.

## Answer

Once a round has described the sessions, the fields of the earlier answer are kept (`mesh`, `external`,
`folders`, `management`, `restorable`, `portfolio`, `opens`, `signals`, `update`, `sessionRequests`,
`agentMailConsent`, `forgeWatchRequests`, `forgeWatch`, `client_version`, and the others). Two cases have fewer:

- The skeleton has `mesh`, `external` (empty), `folders`, `home`, `restorable` (empty), `management`
  (`{"state": "pending"}`), `ptyhost` and `opens`; it has no `portfolio`, `signals`, `moved` or
  `hook_shadow`.
- An answer before anything is published (after a start, until the first read of the host's list
  succeeds or the first round ends) has only `mesh` (empty), `external`, `folders`, `management` and
  the fields every answer has.

When the first read fails (a silent or absent host after a start), the first round still publishes its
listing of no session: from then on the answer has the listing's fields (`home`, `portfolio`,
`signals`, ...), with an empty `mesh`, `complete: true` and `host: "silent"`.

Every answer has `now` (the time of the answer, in seconds), `update`, `sessionRequests`,
`agentMailConsent`, `forgeWatchRequests`, `forgeWatch`, `client_version`, `restore_guard` and the fields below. These are added:

| Field | Type | Meaning |
|---|---|---|
| `generation` | integer | Grows by one each time a row's content changes, a session ends, or `external` changes. It starts from the server's start time in milliseconds, so it does not go back when the web server restarts, unless the wall clock did (see `instance`). Send it back as `since`. It does not change when only the other fields change (`folders`, `management`, `restorable`, `portfolio`, `opens`, `signals`, the fields read beside the list): those are in every answer, a delta included, so a client must read every answer, also one whose `generation` did not change. |
| `instance` | string | 16 hexadecimal digits drawn at random when the web server process starts. `generation` values are meaningful only within one instance: when the wall clock went back across a restart by more than the earlier process ran, an old `generation` can fall inside the new process's range, and a `since` from it would get a delta of another list. A client that keeps a list across answers should drop it, and send no `since`, when `instance` changes. The server itself does not check it (a `since` carries no instance). |
| `full` | boolean | `true`: `mesh` holds every session. `false`: the answer to `since` holds only the changed rows. |
| `removed` | names | Only when `full` is `false`: sessions that ended after `since`. Kept 10 minutes; an older `since` gets a full answer. |
| `complete` | boolean | `false` while rows are not described yet (`ready: false`), or before the first listing. A client may poll sooner then. After a start with a silent host, the first round publishes an empty list with `complete: true` and `host: "silent"`. |
| `counts` | `{total, ready}` | Sessions listed, and those described. |
| `host` | `"ok"`, `"silent"`, `"restarted"` | `"silent"`: the PTY host did not answer the last `list` read, or a read started since has been pending for over 1 s; the rows are the last ones known. Any successful read ends it. `"restarted"`: the host's identity changed since the previous round. |

In an answer to `since`, `external` (terminals outside the mesh) is present only when it changed after
`since`; a full answer always has it.

## Rows

Every row of `mesh` has `ready`:

- `ready: true`: the row is a full description, as before.
- `ready: false`: a row not described yet. It has `id`, `name`, `kind`, `created`, `pid`, `cwd` (where the
  session started), `cmd` (the command the snapshot recorded, or empty), `attached`, `activity`,
  `known_agent`, `notice`, `label`, `folder` and `rank`. Its `agent`, when the snapshot knows the
  session, is `{type, session_id, provisional: true}`: the agent and conversation of the last
  recorded round, never its launch arguments. Until the first round's description, `management.state`
  is `"pending"`: the rows are not yet authority for actions that act on an observed identity.

A row's `agent.argv` is unchanged in this version.

A described row can carry `restart_capable: true` when a managed foreground agent and the PTY
host support stopping the agent in place. The menu also requires an exact conversation. The
restart route verifies that selection against the live session before stopping the process.

`attached` is a known limit: a read for a request publishes the host's current count at once, but a
round that read the host before it then publishes the count of its own, older read, until the next
read. The count can therefore go back for one round (1, 0, 1 across three generations).

## Forge watch requests

`forgeWatch` is `{"enabled": boolean, "autoApprove": boolean}`, in every answer. `enabled` is `true` when
the web server started forge watch: it initializes `<MESH_CONF_DIR>/forge-watch/tokens/` if absent; this is a
directory of the server's user and is not writable by its group or others. `autoApprove` is `true` when
an explicit account policy enables automatic following or the legacy environment setting
`MESH_FORGE_WATCH_AUTO_APPROVE` names any host (`*`, or a comma-separated list of host names). One
invalid item in that list, such as an IP address, a port or `*` beside host names, turns
the legacy setting off for every host, the valid names included, with one line in the log.
The environment setting is read at startup; `MESH_FORGE_WATCH_CONFIG` is ignored, with one line
in the log. Account policy changes update the listing's `autoApprove` indication in the running
server. The Mailbox indication reads it when the panel loads. The Configuration route reports
individual account policies, including named accounts.

When forge watch could not start, the owner listing includes `forgeWatch.startupNotice`.
The code is `credentials-directory` when initializing the private directories fails or an existing
directory is unsuitable, `credentials-missing` if a directory is found missing during the subsequent
validation, or `startup-failed` for a failure initializing forge watch.
The main Mesh page uses the code to show a localized notice. The field is absent when forge
watch starts successfully.

`forgeWatchRequests` lists the watch requests waiting for the owner's decision, oldest first; `[]` when
there is none or forge watch is off. A store that cannot be read keeps the last value, with one line in
the log. Each item:

| Field | Type | Meaning |
|---|---|---|
| `id` | string | 32 lowercase hexadecimal digits: the request, in the decision route below. A request made again after the owner stopped the watch has a new id, so a decision on an earlier request never applies to it. |
| `state` | `"pending"` | Only pending requests are listed. |
| `recipient` | `{id, created, agent}` | The session incarnation that asked: its name, its `created` stamp and its agent. |
| `request` | string | The forge object URL in its canonical form (`https://<host>/<path>`, lowercase host, no trailing `/`). |
| `host` | string | The lowercase forge hostname. |
| `account` | string, optional | The named credential selected for this watch. Omitted for the legacy implicit credential. |
| `repository` | string | `owner/repo` (GitHub) or the project path (GitLab). |
| `number` | integer | The object number or CI run ID. |
| `created` | number | When the request was first made, in seconds; for a request made again after a stop, when it was made again. |

A request stays listed until the owner decides it, or until it is pruned after its session
incarnation ends. A retained restore offer keeps the request and its account pin until the offer
is discarded or a verified restore transfers the decision to the new incarnation. A decision on
a request whose session is absent answers 404. Its owner routes
(browser cookie, same origin; a session token answers 401, another origin 403; `Cache-Control: no-store`):

| Route | Body | Answers |
|---|---|---|
| `POST /api/forge-watch/requests/{id}/decision` | `{"decision": "yes"}` for a default watch, `{"decision": "yes", "account": "<alias>"}` for a named watch, or `{"decision": "no"}` with an optional matching `account` | 200 `{"ok": true}`; 404 `{"error": "not_found"}` for an unknown request, one already decided, or one whose session incarnation is gone; 400 `{"error": "invalid_fields"}` for any other body. |
| `POST /api/forge-watch/grants/{id}/revoke` | exactly `{}` | 200 `{"ok": true}`; 404 `{"error": "not_found"}` for a grant that is not active; 400 `{"error": "invalid_fields"}`. |
| `POST /api/forge-watch/grants/{id}/resume` | `{}` for a default watch or `{"account": "<alias>"}` for a named watch | 200 `{"ok": true}`; 404 `{"error": "not_found"}` for a grant that is not stopped, a stopped watch no longer kept, a watch stopped at its event limit, or one whose session incarnation is gone; 409 `{"error": "limit"}` when the session or Mesh holds as many pending requests and approved watches, counted together, as allowed (32 per session, 128 in all); 400 `{"error": "invalid_fields"}`. |

"yes" grants the watch and starts its first read in the background. "no" refuses it and the
agent's next `register` reports the refusal once. A revocation takes effect at once. A retained
watch record stays listed in Session Info, stopped, until the owner resumes it or the session
incarnation ends. A retained restore offer protects this state until verification or discard. If the first baseline failed before Mesh saved a watch record, revocation still
succeeds, the grant disappears from Session Info, and Resume returns 404. The agent must register
again. Resuming a retained watch grants it again and starts a fresh baseline read in the background,
skipping events from the pause. While the watch is stopped, the agent's next `register` of the same
request is a pending request for the owner, never approved automatically. "yes" resumes the watch
the same way. "no" is reported once while the watch stays stopped, so the agent's following
`register` asks the owner again. Its retained row remains visible and **Resume watching** is
disabled until the decision. Mesh keeps at most 128 watch records. When eligible stopped watches
are removed to make room, Info no longer lists them. A new approved `register` brings them back.
An event-limit stop with unread notices the agent can still read keeps its watch record.

A watch also stops when the events of a poll, of its first baseline or of a resumed one would take its
history past 20,000 events: none of them is recorded, its grant is stopped as by a revocation, and a
`register` whose baseline hits the limit answers 409 `{"error": "limit"}`. On a poll, Mesh saves the
deliveries already queued before the stop notice in the same commit. This system notice takes no
space in the forge event history. The agent's `inbox` then returns one notice, `Forge watch stopped: event
history limit reached for <url>`, with the notices of the watch it has not acknowledged yet, until
it acknowledges them. The resume route refuses such a watch, since a resume would reach the same
limit; the agent's next `register` is a pending request for the owner, as after a revocation, and
the watch stops again, with a new notice, if the limit is reached again.

Session Info (`GET /api/session-info`) shows each approved forge watch of the session as a row, also
while its first or fresh baseline read is running or after it failed (the agent's next `register`
retries it), with
`"revoke": "<grant id>"` (the id of the revoke route), `"automatic": true` when it was granted by
the account's automatic-watch policy or the legacy startup setting, and `"notWatchingYet": true`
while its watch is not active: the page marks that row "not watching yet" and keeps its stop control. A stopped watch has
`"resume": "<grant id>"` (the id of the resume route) and omits `"automatic"`. If another restart
request is pending after a refusal, `"restartPending": true` replaces `"resume"` until the owner
decides. A watch stopped at its event limit is a row with
`"limitReached": true` and neither `"revoke"` nor `"resume"`: the page marks it "stopped: event limit
reached". Named watches also include `account` and retain the same bare forge URL. Rows of
other providers have none of these forge watch fields.

### Configuration and credential renewal

`GET /api/forge-watch/configuration` is the owner's Forges configuration read. It admits the
owner's browser cookie and uses `Cache-Control: no-store`. Its fields are:

| Field | Meaning |
|---|---|
| `hosts` | Array of supported configuration hosts (currently `github.com` and `gitlab.com`). |
| `accounts` | Array of account rows with `host`, `account`, opaque `revision`, `automaticWatch`, and `gitlab`. The account is an alias or `null` for the implicit credential. GitLab metadata contains `available`; when available, it also contains `active`, `expiresAt`, `scopes`, `selfRotate` and `dueReminder`. Dates and reminders may be absent as `null`. Other hosts have `gitlab: null`. |
| `defaults` | Host default rows with `host` and `account`. |
| `projects` | Supported forge project rows with `id`, `title`, `host` and `selection`. Selection is `{"mode":"inherit"}` or `{"mode":"account","account": <alias or null>}`. Projects are resolved against a native registry snapshot; an unavailable registry does not authorize an override. |

The following owner routes require a same-origin JSON POST, validate the supplied host and
account, and return `{"ok":true}` on success or a fixed error code. Credential creation also
returns the new account's host, alias and revision.

| Route | Body |
|---|---|
| `/api/forge-watch/accounts` | `{host, account, token}`; the alias cannot be changed or reused if still referenced. |
| `/api/forge-watch/accounts/default` | `{host, account}`; the selected credential must be configured. |
| `/api/forge-watch/accounts/policy` | `{host, account, automatic}` where `automatic` is boolean. |
| `/api/forge-watch/projects/account` | `{project_id, host, selection}` with the selection objects above. |
| `/api/forge-watch/credentials/replace` | `{host, account, revision, token}`; `account` may be omitted for the implicit credential. GitLab replacement requires an active old token without rotation scope. |

The older credential listing remains available at `GET /api/forge-watch/credentials`. Its
response is `{"credentials":[{"host":"github.com","revision":"<opaque>"}]}`; named accounts
also include `account`. Entries are limited to GitHub.com and GitLab.com.

`POST /api/forge-watch/credentials/renew` requires the owner's browser cookie, a same-origin
JSON request, and the exact `host`, `account` when named, and `revision` from the listing.
For GitHub.com add the replacement in `token`. For GitLab.com omit `token` so Mesh requests
rotation from GitLab. The response is `{"ok":true}` or a fixed error code. It never includes a
credential or a raw forge response. On a stale revision fetch the listing again. After an
uncertain GitLab rotation, follow the local recovery instructions in
[Forge watch configuration](configuration.md#renew-a-credential).

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `MESH_SESSIONS_WAIT` | `2` | The most seconds a request without `since` waits (above). `0`: every request answers from the list as it is. A value that is not a decimal number of seconds (digits, an optional point and decimals: `1e1`, `inf` or ` 1.5 ` are not) is replaced by 2, with one line in the log. The wait is checked every 50 ms, so a value under 0.05 can wait up to 50 ms. |

The test harness (`tests/mesh-server-lib.ts`) also sets
`MESH_TEST_SESSIONS_COMPLETE=1`, never set in production: a request without `since` then waits for the
whole round it asked for (at most `MESH_SESSIONS_WAIT`), also before the first listing and while the host
is silent, for tests that read a complete description right after a change.
