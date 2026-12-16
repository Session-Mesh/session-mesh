---
name: roster-spec
type: spec
status: live
feature: Forge watch requests approved from the page, with optional auto-approve and per-host credentials
brief: briefs/forge-watch-approval-653-intake.md
date: 2026-12-12
version: 1.0.0
---

# Spec — Forge watch requests approved from the page (#653)

Owner direction: reuse the existing approval mechanisms (agent-mail consent pattern); remove
`MESH_FORGE_WATCH_CONFIG`; grants stored by mesh-web; credentials per forge host, operator-side.

## Clarifications

| Q | A |
|---|---|
| Canonical form of a request (binding)? | `https://<host>/<path>` with the host lowercased and validated as a DNS name (labels of `a-z0-9-`, no empty label, no trailing dot, no IP literal), no port, query, fragment or userinfo, path as accepted by `Forge_watch_provider.target` with a trailing `/` removed. The same string keys the request row, the grant, the watch and selects the credential file `tokens/<host>`. |
| Lifecycle after refusal and stop? | A refusal is reported once: the next `register` for the pair answers `refused` and clears the row, so a later `register` asks again (as agent-mail "no" drops the message). Stopping a watch (state `revoked`) is not final: the stopped watch stays listed in Session Info and the owner may resume it. A `register` for a stopped pair becomes a pending request for the owner, never granted automatically, even with auto-approve on; approving it resumes the watch; refusing it is reported once as `refused` and the watch stays stopped, so a later `register` is again a pending request for the owner. A resumed watch takes a fresh baseline. A new incarnation starts with nothing. (Owner direction after review: a stop may be temporary or a mistake.) |
| Auto grants when auto-approve is later turned off? | They stay granted; the setting only affects new decisions. It is read at mesh-web start. |
| Baseline read failure at approval? | The decision (grant) is stored first; mesh-web then tries the baseline at once; if it fails the grant stays and the agent's next `register` retries it (existing register path). |
| Key of `watch_titles` without a per-watch token file? | The grant id. Migration deletes existing title rows. |
| Caps? | Pending requests: 8 per incarnation, 64 in total. Pending and granted rows together: 32 per incarnation, 128 in total, automatic grants included, whether or not a watch baseline was stored. A `register` that would create a pending request (a new manual request, or a request made again after a stop) answers `limit` (HTTP 409) at either cap; a new automatic grant and an owner resume check only the combined cap (pending rows count against it), so a full pending cap does not block them; turning a request already pending into an automatic grant checks neither, its row being already counted. Nothing is evicted. Refused and stopped rows are not capped: each one costs an owner decision. Active watches keep the existing store limit. |
| Rows of dead incarnations? | Hidden from the page (the page shows a request only when its session is in the current listing) and deleted by the poll loop, only after a successful session list from the PTY host (a failed list deletes nothing); their watches are revoked. |
| Enablement? | At mesh-web start, when the forge clients are built in and `<MESH_CONF_DIR>/forge-watch/tokens/` exists, is a directory owned by the running user and is not group- or world-writable. Enabling or disabling needs a restart; MCP servers discover `watch` when they start. Credentials and approvals need no restart. |

## User Stories

### US-1: Agent requests a watch, owner approves it in the page (Priority: P0)
As an agent that just opened a pull request, I want to call `watch.register` with its URL and have the owner approve it from the page, so that I receive its comments and status changes without anyone editing a file or restarting anything.
**Why this priority**: the acceptance scenario of #653.
**Scope**: This story does NOT cover auto-approve, refusal or revocation.
**Independent Test**: with forge watch enabled and `tokens/github.com`, a live session registers a PR, the listing shows one pending request, the owner posts `yes`, the next `register` returns a watch id and the poll loop polls it.
**Acceptance Scenarios**:
1. **Given** forge watch enabled with `tokens/github.com` and session `review` (created 123.5, agent codex) live, **When** it calls `watch.register` with `https://github.com/example/project/pull/42`, **Then** the reply is `pending` with a request id, no forge request is made, and `/api/sessions` field `forgeWatchRequests` lists one request naming the session incarnation, the URL and host `github.com`.
2. **Given** that pending request, **When** the owner's browser posts `{"decision":"yes"}` to its decision route, **Then** the request leaves `forgeWatchRequests`, a grant is stored, and mesh-web takes the baseline and stores an active watch, with no restart of mesh-web or of the MCP server.
3. **Given** the approved watch, **When** the agent calls `watch.register` again with `https://GitHub.com/example/project/pull/42/`, **Then** it gets `{ok, watch_id}` of the same watch, and a later comment appears in `watch.inbox` exactly once.
4. **Given** a pending request, **When** the agent registers the same URL again, **Then** it gets the same request id and no second request is created.

### US-2: Owner refuses a watch request (Priority: P0)
As the owner, I want to refuse a watch request from the page, so that the agent is told and nothing is polled.
**Why this priority**: a decision needs both answers, and the agent must learn the outcome.
**Scope**: This story does NOT cover revoking a granted watch.
**Independent Test**: pending request → `no` → `register` answers `refused`; no watch row; no forge call.
**Acceptance Scenarios**:
1. **Given** a pending request for (review@123.5, PR 42), **When** the owner posts `no`, **Then** it leaves `forgeWatchRequests` and no watch is stored.
2. **Given** that refusal, **When** the agent registers the same URL (any spelling with the same canonical form), **Then** the reply is `refused` and no request is created; **When** it registers it once more, **Then** a new pending request is created.
3. **Given** a request already decided in another tab, **When** a second decision is posted for its id, **Then** the route answers 404 and the state is unchanged.
4. **Given** a pending request, **When** the owner chooses "later" in the dialog, **Then** nothing is posted and the request is asked again no sooner than 60 seconds later.

### US-3: Auto-approve mode (Priority: P1)
As an operator who trusts the agents on this machine, I want every `watch.register` granted automatically, so that agents watch their requests without prompts, while each grant stays visible and revocable.
**Why this priority**: part of #653, optional.
**Scope**: This story does NOT cover per-repository patterns or a page toggle.
**Independent Test**: with `MESH_FORGE_WATCH_AUTO_APPROVE=*`, `register` returns a watch id immediately; the grant is marked automatic; the listing says auto-approve is on.
**Acceptance Scenarios**:
1. **Given** `MESH_FORGE_WATCH_AUTO_APPROVE=*` and `tokens/github.com`, **When** a live session registers PR 42, **Then** it gets `{ok, watch_id}` with no pending request, and the grant is marked automatic.
2. **Given** `MESH_FORGE_WATCH_AUTO_APPROVE=gitlab.example.org`, **When** a session registers a github.com PR, **Then** a pending request is created.
3. **Given** auto-approve on, **When** the page reads the listing, **Then** `forgeWatch.autoApprove` is `true` and the Mailbox panel says that forge watch requests are approved automatically; Session Info marks automatic grants.
4. **Given** a stopped pair and auto-approve on, **When** the agent registers it again, **Then** the reply is `pending` and the owner decides; a refusal not yet reported is reported as `refused` before any automatic grant.

### US-4: Operator configures a credential per forge host (Priority: P0)
As the operator, I want one private token file per forge host, so that forge watch works for every request on that host without per-request JSON.
**Why this priority**: the owner decision removes `MESH_FORGE_WATCH_CONFIG`; the feature cannot be enabled otherwise.
**Scope**: This story does NOT cover editing credentials from the page or a keyring.
**Independent Test**: create `tokens/`, start mesh-web, add `tokens/github.com`: `status` is available; `register` for github.com is accepted for approval; for a host without a file it answers `forge_unconfigured`.
**Acceptance Scenarios**:
1. **Given** no `tokens/` directory at start, **When** mesh-web starts, **Then** no forge watch route is registered and MCP servers do not advertise `watch`.
2. **Given** `tokens/` without `gitlab.com`, **When** a session registers a gitlab.com MR, **Then** the reply is `forge_unconfigured` and no request is created.
3. **Given** a granted watch whose `tokens/github.com` is group-readable, **When** the watch polls, **Then** no forge request carries that token and the log names only the watch id.
4. **Given** `MESH_FORGE_WATCH_CONFIG` set, **When** mesh-web starts, **Then** it logs that the variable is ignored and never opens the path.

### US-5: Owner stops and resumes a watch from Session Info (Priority: P1)
As the owner, I want to stop a watch from the session's Info disclosure, and resume it later, so that a grant I no longer want ends without editing files, and a stop made for a while or by mistake can be undone.
**Why this priority**: makes automatic grants safe.
**Scope**: This story does NOT cover bulk stopping or clearing a refusal.
**Independent Test**: granted watch → Info shows a stop control → stop → the row is marked stopped with a resume control, polls and notices stop → resume → fresh baseline, watch active again; re-registration while stopped is pending for the owner.
**Acceptance Scenarios**:
1. **Given** an active granted watch for review@123.5, **When** the owner opens Info, **Then** its row shows a "Stop watching" control.
2. **Given** that row, **When** the owner confirms the control, **Then** the grant becomes revoked (stopped), the watch inactive, the row is marked stopped with a "Resume watching" control on the next Info refresh and `watch.inbox` returns none of its notices.
3. **Given** a stopped watch, **When** the agent registers the same URL, **Then** the reply is `pending` for the owner, also with auto-approve on; approving it resumes the watch.
4. **Given** a stopped watch, **When** the owner uses "Resume watching", **Then** the grant is granted again (manual), mesh-web takes a fresh baseline without a restart, and comments made during the pause are not delivered.
5. **Given** a stopped watch removed to make room for a new watch, **When** the owner opens Info, **Then** it is no longer listed and cannot be resumed; a new `register` of the agent is pending for the owner.
6. **Given** a watch whose poll, first baseline or resumed baseline would take its history past 20,000 events, **When** mesh-web records them, **Then** the watch stops, the agent reads one notice saying the event history limit is reached, and Info marks the row "stopped: event limit reached" without "Resume watching"; a new `register` of the agent is pending for the owner.

## Challenges

| ID | Story | Challenge | Resolution |
|---|---|---|---|
| C-1, C-2, C-38 | US-1, US-5 | Can an agent or a foreign web page approve, stop or resume? | Decision, revoke and resume routes are `Owner_browser` (owner cookie; bearer session tokens refused) and pass the existing same-origin gate for non-GET (`auth.ml:128-190`). Request and grant ids are 128-bit random hex. |
| C-3 | US-1 | What does an approval apply to? | The request row, whose (incarnation, binding) never changes; another URL is another request. |
| C-4, C-33, C-44, EC-3, EC-33 | US-1 | Incarnation binding, name reuse, dead sessions | Rows are keyed on `{id, created, agent}`; liveness is required at register, at decision (a dead incarnation's request answers 404) and at each poll. The poll loop deletes rows of dead incarnations and revokes their watches. A new creation stamp inherits nothing. |
| C-5, C-26, C-50, EC-7, EC-18 | US-1, US-3 | Spam and caps | 8 pending per incarnation, 64 pending in total; pending and granted rows together 32 per incarnation, 128 in total, a grant counting whether or not its baseline succeeded; `limit` (409) at a cap, no eviction; refused and stopped rows uncapped (each needs an owner decision). Active watches keep the store limit (409 `limit` as today). |
| C-6, C-20, C-28, C-56 | US-1, US-3, US-4 | A host token reads every repository it can | Accepted and documented: the dialog names the repository and number; SECURITY.md tells the operator to use a token restricted to the repositories agents may watch (fine-grained GitHub token, GitLab project or group token). Per-repository narrowing is out of scope. |
| C-7, C-19 | US-1, US-2 | Forge reads before approval | None. Order: validate and canonicalize the URL → check that `tokens/<host>` exists as a regular file (no read) → look up the grant/request row → answer. The forge is read only for a granted pair. |
| C-8, C-9, EC-11 | US-1 | Approval-time failures and ordering | The decision commits the grant; then mesh-web runs the existing register (authorize → baseline → authorize → store) in a background fiber. On failure the grant stays and the agent's next `register` retries. |
| C-10, EC-30 | US-1, US-5 | Dedup across stop/resume or restart | A resumed grant keeps its id and reactivates its own watch row; the fresh baseline is inserted without replacing earlier events, so nothing of the pause is delivered and nothing is delivered twice; each grant counts its activations, and a baseline read or a poll started before a stop and a resume commits nothing into the resumed watch; dedup across restarts is the existing store's events. |
| C-11 | US-1 | The agent knows the request id | Harmless: the decision route requires the owner browser (C-1). |
| C-12, C-29, EC-1, EC-13, EC-19 | US-1, US-4 | Canonical URL and host as file name | Canonical binding (Clarifications). The host is validated before any file lookup, so no path separator, `..`, NUL or IP literal can reach the file name. Invalid URLs answer `invalid_request` and create nothing. |
| C-13, C-37, EC-24 | US-1, US-4 | Renames, redirects | Unchanged: `scoped_execute` only allows the exact host and API paths of the binding. |
| C-14, C-15, C-41, C-25, C-40, C-51 | US-2, US-3, US-5 | Re-asking after refusal or revocation; auto-approve override | A refusal is reported once, then cleared (mail precedent); a stop (revocation) beats auto-approve but is not terminal: only the owner ends it, by resuming the watch or approving a new request for it, and a refused request after a stop leaves the watch stopped; rows disappear with the incarnation. "Later" is client-only (60 s deferral, as mail). Prior art (deny beats allow) adopted for this scope; an editable rule list is out of scope. |
| C-16, EC-5, EC-14 | US-2 | Concurrent decisions, invalid bodies | Decision is a compare-and-set from `pending` inside one `BEGIN IMMEDIATE` transaction; anything else answers 404 (the page treats it as "answered elsewhere", as mail). Body must be exactly `{"decision":"yes"\|"no"}`, else 400. |
| C-17, C-31, EC-22 | US-2, US-4 | What error codes reveal | Agents only learn about their own requests: `pending`, `refused`, `forge_unconfigured` (host has no credential), `limit`, `invalid_request`; forge failures stay the generic `forge_unavailable`; poll failures are logged by watch id only. |
| C-18 | US-2 | Request on an already granted pair | `register` returns the watch (or retries the baseline); no request is created. |
| C-21, C-27 | US-3 | Visibility of automatic grants | Listing carries `forgeWatch: {autoApprove: bool}` (no host list). Mailbox panel shows a line when on; Session Info marks each automatic grant. |
| C-22, C-49 | US-3 | Same-uid processes | Threat model stated in SECURITY.md: the approval protects against agents acting through Mesh's interfaces; a process of the same user that writes the private store or the environment was equally able to write the old file. |
| C-23, EC-15, EC-16, EC-17 | US-3 | Value syntax | Split on commas, trim, lowercase, drop empty items; `*` alone means every host; any invalid host item disables auto-approve with one log line. A listed host without a credential answers `forge_unconfigured` (credential check first). Without forge watch the variable has no effect. |
| C-24, C-48 | US-3 | Pending rows and auto grants across restarts | A pending pair registered again while auto-approve covers its host is granted automatically. Auto grants stay valid when the setting is removed. |
| C-30, C-36, EC-20, EC-21 | US-4 | File rules | The existing `private_read` rules (regular file, owner = effective uid, no group/other bits, size cap 4096, re-checked on the open descriptor), token trimmed, non-empty, printable ASCII, single line; otherwise the read fails closed. The `tokens/` directory must be owned by the user and not group/world-writable, else the feature stays off with a log line. |
| C-32, EC-34 | US-4 | Enablement signal | One log line at start says whether forge watch is enabled. An empty `tokens/` enables the feature; every register answers `forge_unconfigured` until a credential is added. A session whose MCP started before enablement does not list `watch` (documented). |
| C-34, C-45, C-47, EC-25, EC-31, EC-32 | US-4 | Old file and store migration | `MESH_FORGE_WATCH_CONFIG` is never opened; one log line. Store `user_version` 2 → 3 adds the grants table and deletes `watch_titles` rows; existing watches have no grant and are revoked by boot reconciliation (their notices are hidden, as for any revoked watch). A downgrade fails on the unknown version, as before. The changelog fragment says agents must request again and credentials move to `tokens/<host>`. |
| C-35 | US-4 | Titles shared between agents | Titles are stored per watch, keyed on the grant id; a watch belongs to one incarnation. |
| C-39, EC-28 | US-5 | Revoke vs in-flight poll | Revoke commits the grant state and `Store.revoke` in one critical section; the poll re-authorizes before delivery (existing dispatch), so at most a delivery already past its last check completes. |
| C-42, C-43, EC-26, EC-27, EC-29 | US-5 | Which rows, failures | "Stop watching" is on rows of active granted watches and asks for confirmation; "Resume watching" is on rows of kept stopped watches. A failed action keeps the row and shows an error line; a 404 reloads Info. Revoke of an unknown or non-granted id answers 404; resume of an unknown id, a grant that is not stopped, a stopped watch no longer kept or a dead incarnation answers 404. |
| C-46 | US-1 | Notices and wakes | A grant allows notices and wakes (replaces `allow_notices`); the dialog says the agent will receive the request's comments and status events. |
| C-52 | US-1 | Prior art: MCP elicitation | Divergence kept: the owner direction is to reuse Mesh's consent pattern, whose pending answer and polling the agents already know from `mail.read`; MCP clients' elicitation support varies across agents. |
| C-53 | US-1 | Prior art: once/session/always, TTL | A grant lasts as long as the incarnation (a session-scoped grant in VS Code's terms); closed or merged requests keep being polled until stopped or the session ends, as today. |
| C-54, C-55 | US-3 | Prior art: patterns, page setting | Host list only, as an environment variable like the other `MESH_*` operator settings (issue allows either); a page toggle is out of scope. |
| C-57, C-58 | US-4 | Prior art: keyring, helpers, path | Private files, as the existing pilot; port is already rejected; self-hosted instances under a sub-path are out of scope. |

## Functional Requirements

#### Enablement and credentials (US-4)
- **FR-001** [US-4]: mesh-web MUST enable forge watch at start only when the forge clients are built in and `<MESH_CONF_DIR>/forge-watch/tokens/` is a directory owned by the running user and not group- or world-writable, and MUST log one line saying whether it is enabled.
- **FR-002** [US-4]: mesh-web MUST NOT read or open the path named by `MESH_FORGE_WATCH_CONFIG`; when the variable is set it MUST log one line saying it is ignored.
- **FR-003** [US-4]: The credential for a request MUST be read from `tokens/<host>` of its canonical host, under the existing private-file rules, at each forge read; a failing read MUST fail closed without a forge request.
- **FR-004** [US-4]: `register` for a host without a credential file MUST answer `forge_unconfigured` and MUST NOT create a request.
- **FR-005** [US-4]: `status` MUST report `available:true` for every live session whenever forge watch is enabled.

#### Requests and decisions (US-1, US-2)
- **FR-006** [US-1]: `register` MUST canonicalize the URL (Clarifications) and answer `invalid_request` without side effects for a URL that has no canonical form.
- **FR-007** [US-1]: `register` on a live incarnation's unknown pair MUST create one pending request with a random 128-bit id and answer `pending` with that id, without any forge request.
- **FR-008** [US-1]: `register` on a pending pair MUST answer the same request id and MUST NOT create another request.
- **FR-009** [US-1]: The sessions listing MUST carry `forgeWatchRequests`, the pending requests with id, incarnation, canonical URL and host, and `forgeWatch.autoApprove`.
- **FR-010** [US-1]: The decision route MUST accept only an owner-browser request (same-origin) with body exactly `{"decision":"yes"|"no"}` (else 400), MUST change only a pending request of a live incarnation (else 404) in one transaction, and MUST store `granted` or `refused`.
- **FR-011** [US-1]: After a `yes`, mesh-web MUST take the baseline and store the watch without a restart; if that fails, the grant MUST remain and the next `register` MUST retry it.
- **FR-012** [US-1]: `register` on a granted pair MUST answer `{ok, watch_id}` as today.
- **FR-013** [US-2]: `register` on a refused pair MUST answer `refused` once and clear the refusal; on a stopped (revoked) pair it MUST turn the row into a pending request, subject to the caps, with a new request id and the time it was made again (the grant id stays), and MUST NOT grant it automatically, whatever the auto-approve setting.
- **FR-014** [US-1]: At 8 pending requests for an incarnation or 64 in total, a `register` that would create a pending request MUST answer `limit` (409) and MUST NOT evict any row.
- **FR-015** [US-1]: The poll loop MUST delete request and grant rows of incarnations absent from a successful PTY host session list and revoke their watches; a failed list MUST delete nothing.
- **FR-016** [US-1]: Authorization of a forge read, a notice read and a wake MUST require a granted row for (incarnation, binding) and a live incarnation.
- **FR-017** [US-1]: The page MUST show each pending request of a listed session in a modal dialog naming the session, repository, number and host and saying that the agent will receive its comments and status events, with answers refuse, approve and later; "later" MUST post nothing and defer the request for 60 seconds; a 404 answer MUST be shown as answered elsewhere.

#### Auto-approve (US-3)
- **FR-018** [US-3]: mesh-web MUST read `MESH_FORGE_WATCH_AUTO_APPROVE` at start: unset or empty is off; `*` covers every host; otherwise a comma-separated host list (trimmed, lowercased, empty items dropped); any invalid item MUST turn auto-approve off with one log line.
- **FR-019** [US-3]: When auto-approve covers the canonical host, `register` on an unknown or pending pair MUST store a grant marked automatic and proceed as for a granted pair.
- **FR-020** [US-3]: Automatic grants MUST remain valid when the setting is later removed.
- **FR-021** [US-3]: The page MUST show in the Mailbox panel that forge watch requests are approved automatically when `forgeWatch.autoApprove` is true, and Session Info MUST mark automatic grants.

#### Stop and resume (US-5)
- **FR-022** [US-5]: Session Info rows of granted watches MUST carry the grant id and the automatic flag, and the page MUST offer a confirmed "Stop watching" control on them; rows of kept stopped watches MUST carry the grant id as `resume`, be marked stopped and offer a "Resume watching" control.
- **FR-023** [US-5]: The revoke route MUST accept only an owner-browser request (same-origin) for a granted id (else 404) and MUST mark the grant revoked (stopped) and make the watch inactive together.
- **FR-024** [US-5]: After a stop, `watch.inbox` MUST NOT return the watch's notices, polls MUST stop, and no wake MUST be reserved for it.
- **FR-029** [US-5]: The resume route MUST accept only an owner-browser request (same-origin) with body exactly `{}` (else 400) for a stopped grant of a live incarnation whose watch row is kept (else 404), MUST move it to granted (not automatic) within the grant caps (else 409 `limit`) in one transaction, and mesh-web MUST then take a fresh baseline and reactivate the watch without a restart; events of the pause MUST NOT be delivered.
- **FR-030** [US-5]: Approving a pending request made after a stop MUST resume the watch as FR-029 does. Refusing it MUST be answered `refused` once (FR-013) and MUST keep the watch stopped. The next `register` is a pending request for the owner, never granted automatically. A retained stopped row stays in Session Info with its resume control. While that new request is pending, the control MUST be disabled and the owner decides through the approval dialog (AC-16).
- **FR-031** [US-5]: When a stopped watch row is removed to make room, Session Info MUST no longer list it and the resume route MUST answer 404 for it; its grant row MUST stay stopped, so that a new `register` is a pending request for the owner.
- **FR-032** [US-5]: When the events of a poll, of a first baseline or of a resumed baseline would take a watch's history past its cap (20,000 forge events), mesh-web MUST discard the new events and durably stop the watch. It MUST mark the watch inactive and stopped at the limit, keeping a row even for a first watch, and stop its grant. `register` MUST answer `limit` when its baseline hits the cap. A later `register` is a pending request for the owner, never granted automatically (FR-013). On a poll, the stop transaction MUST finalize the deliveries already queued in the mailbox before recording the stop notice. The agent MUST receive exactly one system notice per stop, `Forge watch stopped: event history limit reached for <binding>`, through `watch.inbox`. It MUST be readable and acknowledgeable alongside the watch's previously accepted notices, with a wake reserved for the same live incarnation. This exception to FR-016 and FR-024 ends on manual Stop or session expiry. Unread notices available under the exception MUST survive watch eviction pressure. The system notice MUST NOT count against the forge event cap. Session Info MUST show `limitReached: true` and the "stopped: event limit reached" label without a resume control. The resume route MUST answer 404. A resume or approval MUST never leave a granted pair whose watch stays inactive after a baseline past the cap. The store MUST migrate from `user_version` 4 to 5 to add the mark.

#### Agent and documentation surface
- **FR-025** [US-1]: The MCP `watch` tools MUST describe the approval flow, and a `pending` answer MUST reach the agent as a structured result telling it to call `watch.register` again later and not to ask in chat.
- **FR-026** [US-4]: The store MUST migrate from `user_version` 2 to 3, adding the grants table and deleting `watch_titles` rows; boot reconciliation MUST revoke watches without a granted row.
- **FR-027** [US-4]: Docs (`docs/configuration.md`, `SECURITY.md`, `docs/features.md`, both agent guides, `docs/sessions-api.md`, `ocaml/README.md`) MUST describe the new flow and MUST NOT mention `MESH_FORGE_WATCH_CONFIG` except as removed; a changelog fragment MUST say the variable is ignored, credentials move to `tokens/<host>` and agents must request again.
- **FR-028** [US-1]: Every new interface text MUST exist in `static/i18n/en.json` and `fr.json`.

## Acceptance Criteria

- AC-1 [US-1 happy path]: register → pending (no forge call) → listing shows it → owner `yes` → watch stored and polled, no restart; re-register (other spelling) → same watch id; one comment → one inbox notice.
- AC-2 [US-1, C-8]: repeated register while pending → same id; failed baseline after `yes` → grant kept, next register stores the watch.
- AC-3 [US-2 happy path, C-16]: `no` → next register `refused`, the one after creates a new pending request; no watch; second decision → 404; invalid body → 400.
- AC-4 [US-1, C-1]: decision, revoke and resume routes refuse a session-token caller and a cross-origin request.
- AC-5 [US-1, C-5]: caps 8 / 64 answer 409 `limit` without eviction.
- AC-6 [US-1, C-4]: decision for a dead incarnation → 404; poll loop removes its rows and revokes its watch; a failing session list removes nothing.
- AC-7 [US-3 happy path]: `*` → immediate `{ok, watch_id}`, grant automatic, listing `autoApprove:true`; host list excluding the host → pending; invalid item → off.
- AC-8 [US-3, C-25]: a stopped pair registered again under auto-approve is `pending` for the owner; an unreported refusal is reported before any automatic grant.
- AC-9 [US-4 happy path]: no `tokens/` → no route; empty `tokens/` → `forge_unconfigured`; `MESH_FORGE_WATCH_CONFIG` set → log line, path never opened.
- AC-10 [US-4, C-30]: group-readable credential → no forge request with it.
- AC-11 [US-4, C-12]: invalid hosts (IP, `..`, trailing dot, port) → `invalid_request`, no file lookup outside `tokens/`.
- AC-12 [US-4, C-45]: a v2 store migrates to v3; its watches are revoked at boot; titles cleared.
- AC-13 [US-5 happy path]: Info row of a granted watch shows the control; confirmed stop → row marked stopped with "Resume watching" on refresh, inbox empty for it, re-register `pending` for the owner.
- AC-16 [US-5, C-10]: resume → 200, fresh baseline read, same watch active again, a comment made during the pause is not delivered; unknown, active, pending or dead-incarnation id → 404; beyond the grant caps → `limit`; approving a request made after a stop resumes the watch the same way.
- AC-17 [US-5]: a stopped watch evicted to make room leaves Info and cannot be resumed; its grant stays stopped; a new request is pending even under auto-approve, and its approval brings a new active watch.
- AC-18 [US-5, FR-032]: a first baseline, a resumed baseline and a poll past the event cap each stop the watch: grant not granted, watch inactive, Info row `limitReached` without resume, resume route 404; one stop notice in `watch.inbox`, acknowledgeable, after the notices pending before a poll; `register` answers `limit`, and the next one is pending for the owner even under auto-approve; approved and past the cap again, it stops again with a new notice.
- AC-14 [US-1, US-2 page]: the dialog shows session, repository#number and host; refuse/approve post the decision; later defers 60 s; 404 → answered elsewhere.
- AC-15 [US-1, C-52]: MCP `register` pending result is structured and tells the agent to retry later and not ask in chat; the real-MCP lifecycle test runs without `MESH_FORGE_WATCH_CONFIG`.

## Edge Cases

- EC-1 [US-1]: invalid URL → `invalid_request`, nothing stored.
- EC-2 [US-1]: concurrent registers of the same pair → one row (unique key, one transaction).
- EC-3 [US-1]: approval of a dead incarnation's request → 404.
- EC-4 [US-1]: restart with pending rows → rows survive; same id on next register; dialog shows them again.
- EC-6 [US-1]: listing provider failure → last value kept, as mail; a stale decision answers 404.
- EC-9 [US-1]: same PR from two sessions → two independent requests.
- EC-10 [US-1]: closed or merged request → still polled until stopped or the session ends.
- EC-12 [US-2]: "later" or dialog closed → asked again after 60 s.
- EC-21 [US-4]: empty, multi-line or oversized token → fail closed.
- EC-32 [US-4]: older binary on a v3 store → storage error, as for any unknown version.

## Runnable Checks

- CHECK-1 [AC-1, AC-2, AC-3, AC-5, AC-6, AC-7, AC-8, AC-9, AC-10, AC-11, AC-16, AC-18] (authentic-success-path, fail-closed-path): `cd ocaml && dune build @web/test/runtest` → exit 0 (forge watch route tests extended).
- CHECK-2 [AC-12, AC-16, AC-17, AC-18]: `cd ocaml && dune build @forge_watch/runtest` → exit 0 (store migrations, grants, stop, resume, eviction and event limit tests).
- CHECK-3 [AC-4]: `cd ocaml && dune build @server_auth/test/runtest` → exit 0 (route inventory and auth classes).
- CHECK-4 [AC-15]: real-MCP lifecycle tests in `ocaml/web/test/forge_watch_route_test.ml` (part of CHECK-1) → exit 0 with no `MESH_FORGE_WATCH_CONFIG` in their environment.
- CHECK-5 [AC-14]: `scripts/test-local.sh test-node tests/forge-watch-request-prompt.test.ts` and the browser test for the dialog → exit 0.
- CHECK-6 [AC-13, AC-18]: `scripts/test-local.sh test-node tests/session-info-browser.test.ts` → exit 0 (stop and resume controls, event limit mark).
- CHECK-7 [AC-1, AC-7]: `scripts/test-local.sh test-node tests/web-front-listing-forge-watch.test.ts` → exit 0 (listing fields).
- CHECK-8 [all]: `LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh` → exit 0; `npm run check:pane-actions` → exit 0; `node --experimental-strip-types tools/changelog/changelog.ts check` → exit 0; `node --experimental-strip-types tools/leak-guard/cli.ts worktree` → exit 0.

## Claims Metadata

```claims
{"record":"claims-header","schema_version":1,"namespace":"forge-watch-approval-653","spec_lifecycle":"draft"}
{"record":"requirement","id":"FR-001","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-002","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-003","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-004","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-005","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-006","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-007","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-008","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-009","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-010","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-011","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-012","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-013","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-014","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-015","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-016","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-017","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-018","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-019","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-020","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-021","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-022","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-023","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-024","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-025","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-026","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-027","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-028","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-029","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-030","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-031","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"requirement","id":"FR-032","lifecycle":"draft","external_sources":[],"depends_on":[]}
{"record":"acceptance-criterion","id":"AC-1","for":["FR-007","FR-009","FR-010","FR-011","FR-012","FR-006"]}
{"record":"acceptance-criterion","id":"AC-2","for":["FR-008","FR-011"]}
{"record":"acceptance-criterion","id":"AC-3","for":["FR-010","FR-013"]}
{"record":"acceptance-criterion","id":"AC-4","for":["FR-010","FR-023","FR-029"]}
{"record":"acceptance-criterion","id":"AC-5","for":["FR-014"]}
{"record":"acceptance-criterion","id":"AC-6","for":["FR-010","FR-015","FR-016"]}
{"record":"acceptance-criterion","id":"AC-7","for":["FR-018","FR-019","FR-020","FR-009"]}
{"record":"acceptance-criterion","id":"AC-8","for":["FR-013","FR-019"]}
{"record":"acceptance-criterion","id":"AC-9","for":["FR-001","FR-002","FR-004","FR-005"]}
{"record":"acceptance-criterion","id":"AC-10","for":["FR-003"]}
{"record":"acceptance-criterion","id":"AC-11","for":["FR-006"]}
{"record":"acceptance-criterion","id":"AC-12","for":["FR-026"]}
{"record":"acceptance-criterion","id":"AC-13","for":["FR-022","FR-023","FR-024","FR-021"]}
{"record":"acceptance-criterion","id":"AC-14","for":["FR-017","FR-028"]}
{"record":"acceptance-criterion","id":"AC-15","for":["FR-025","FR-027"]}
{"record":"acceptance-criterion","id":"AC-16","for":["FR-029","FR-030"]}
{"record":"acceptance-criterion","id":"AC-17","for":["FR-031","FR-013"]}
{"record":"acceptance-criterion","id":"AC-18","for":["FR-032","FR-013"]}
{"record":"check","id":"CHECK-1","for":["AC-1","AC-2","AC-3","AC-5","AC-6","AC-7","AC-8","AC-9","AC-10","AC-11","AC-16","AC-18"]}
{"record":"check","id":"CHECK-2","for":["AC-12","AC-16","AC-17","AC-18"]}
{"record":"check","id":"CHECK-3","for":["AC-4"]}
{"record":"check","id":"CHECK-4","for":["AC-15"]}
{"record":"check","id":"CHECK-5","for":["AC-14"]}
{"record":"check","id":"CHECK-6","for":["AC-13","AC-18"]}
{"record":"check","id":"CHECK-7","for":["AC-1","AC-7"]}
{"record":"check","id":"CHECK-8","for":["AC-1","AC-2","AC-3","AC-4","AC-5","AC-6","AC-7","AC-8","AC-9","AC-10","AC-11","AC-12","AC-13","AC-14","AC-15","AC-16","AC-17","AC-18"]}
```

## Entities

- `Binding`: the canonical `https://<host>/<path>` string of one GitHub pull request or GitLab merge request.
- `Incarnation`: a session identified by `{id, created, agent}`; a new creation stamp is a new incarnation.
- `Watch request`: a pending ask by one incarnation to watch one binding, with a random id.
- `Grant`: the decided state of (incarnation, binding): `granted` (manual or automatic), `refused` or `revoked` (a watch the owner stopped, which can be resumed).
- `Host credential`: the private file `<MESH_CONF_DIR>/forge-watch/tokens/<host>`.
