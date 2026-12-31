# Session Artifacts and Notes

The **Artifacts** button inside a live session's **Tools** menu opens a
scrollable workspace pane beside the terminal. On a phone, use **Panels** to
switch between the terminal and the catalogue of confirmed connector references.
The catalogue does not copy note contents, scan conversations, fetch share links
or widen the separate Projects/Roster artifact permissions.

An open panel is told of changes over the page's
[control socket](sessions-api.md#interactive-events): when Mesh records or revokes a reference, the
panel reads the catalogue again, without polling. A change made while the socket is disconnected
appears once it reconnects. Only operations made through Mesh's own Notes tools
are recorded: a share minted by a Notes server configured directly in the assistant never reaches
Mesh and does not appear here.

If Notes confirms an operation but Mesh fails to save its reference, or cannot confirm that it did,
the panel says so with the time of the last occurrence. A link may then be missing or out of date:
check in Notes, and do not have the operation repeated. The warning contains no title or link. It
concerns that exact session, stays until the session ends or the server restarts, and does not follow
a restored session.

## Attach session tools to a Work project

**Tools → Project attachment** lists the same canonical project and product IDs as
the current **Projects** view. Select the explicit product/project pair, then attach
the exact live session. Duplicate titles are labels only. A registered project's
current Projects page also exposes **Attached session tools**. This is Mesh-owned
metadata: it never writes tracker events or grants Notes access.

### Explicit work-instance registration

The server environment must set `MESH_WORK_INSTANCE_REGISTRATION` to an absolute
path outside the tracker, naming a private user-owned regular JSON file (0600,
one hard link, no symlink, at most 4096 bytes). Its exact schema is:

```json
{"version":1,"instance_id":"64_LOWERCASE_HEX_DIGITS","root_dev":"DECIMAL_DEVICE","root_ino":"DECIMAL_INODE","git_dev":"DECIMAL_DEVICE","git_ino":"DECIMAL_INODE"}
```

This is a schema illustration, not a usable registration. A trusted operator
assigns a fresh random 256-bit instance ID and records the current device/inode
values of the resolved tracker root and its `.git` directory. Neither a path,
Git commit, title nor filesystem fingerprint creates an instance ID. There is
no automatic enrollment or registration writer. Missing taxonomy, non-exact
project IDs, wrong products and missing/unsafe/mismatched registration refuse.
Paths and filesystem guards are not returned to the browser.

The operator contract is essential: a clone or replacement is a **new instance**,
even if it has identical content. Do not copy its registration or reuse its ID.
Root/`.git` object replacement invalidates the guards; re-register a new identity
deliberately rather than updating guards to revive an old identity. The guards
do not detect an in-place content replacement retaining both objects, inode
reuse, or an operator copying and editing a registration. Such replacement
requires retiring the old registration and assigning a new ID. This is an
explicit local trust contract, not cryptographic provenance of tracker data.
Ordinary tracker edits retain instance identity; project creation time is an
additional project-replacement fence, not a tracker revision or snapshot lock.
Concurrent external tracker edits are revalidated, not transactionally locked
with Mesh's separate metadata file.

Mesh stores these associations in private `work-session-tools.json`, separate
from the tracker, legacy registry and Notes catalogue. It contains a random
local machine identity, exact session name/creation pair, registered work
instance, project/product IDs, project creation time, monotonic revision and
the latest 128 request receipts. Limits are 2000 bindings and 2 MiB total.
Writes are locked, synced and atomically renamed. A first successful read
initializes this Mesh-only store; malformed existing data stays unavailable.
Back up the file privately; copying it to another host is not enrollment of
that host and must not be used to impersonate its machine identity.

Only the signed-in owner's cookie admits this relay, including reads and receipt
checks; master bearer/session credentials do not. Attach verifies the live
session before and after awaited native work. Saved metadata does not prove
liveness, and a post-save liveness failure leaves an uncertain receipt to check.
CAS rejects stale revisions; a lost response is not replayed automatically.
**Check uncertain save** confirms the exact intent and rereads current bindings.
An absent/evicted receipt remains unknown, not evidence that nothing happened.
Pending browser intent is in-memory only: closing/reloading loses the automatic
receipt check, so inspect the current exact association before another change.
Restart preserves the store; restore never automatically rebinds associations.

Confirmed saves and recovered receipts emit a per-document invalidation hint,
shared by the pane Tools and Projects bundles. The hint carries no identity or
authority: mounted controls re-resolve their own canonical scope and reread with
the owner's credentials. Hints received during a read or save coalesce into one
queued reread after it completes. An uncertain intent blocks that reread until
its receipt is checked; it is never cleared or replayed by a hint. Detached or
stale controls remove their subscription. A late response can refresh another
mounted control, but cannot change the project selected in the originating dialog.

## Legacy local project attachments (separate registry)

Choose **Tools → Project attachment → Legacy local projects (separate registry)**,
select a **local Mesh project**, then explicitly
attach or detach the session. This uses the native project registry, not tracker/worklog
projects; names or IDs from those separate registries are never matched implicitly.
The native workspace (**Projects → Old view**) shows the attached session Tools menus without requiring a Roster
observation. The reference records the project, machine ID, exact session name and creation
time. It contains no share capability or Notes grant.

Attachments are owner-authored metadata, not evidence that a terminal is live. Opening
Artifacts still resolves the exact live incarnation through Mesh. An offline host or a
same-name replacement cannot turn the recorded reference into access to another session.
Missing machine identity and incomplete owner reads stay unavailable, never an empty or
live-session claim. References are not rebound automatically after restore; explicitly
reattach the restored incarnation when appropriate. Artifact catalogue transfer itself
continues to use the separate restore completion proof described below.

Attachment changes use the existing native revision checks and request receipts. A lost
save response is uncertain: **Check uncertain save** reads its receipt without replaying
the mutation. Confirmed changes and recovered receipts invalidate and reread the owning
workspace projection; a detached row is not left active until navigation. Valid legacy
projects with no session field can receive their first attachment. Bounded omissions stay
unavailable rather than being interpreted as an empty field.
Changing the selected project discards old read results, and changing the
workspace project invalidates a dialog opened from its old context. Session/project
attachment never transfers, creates or broadens Notes permissions.

## Configure Notes explicitly

Set these variables in the **web server's** user-managed environment, not in an agent's
project configuration:

- `MESH_NOTES_MCP_URL`: the exact Notes MCP endpoint, for example
  `https://notes.example.invalid/mcp`. HTTPS is required except for literal loopback
  HTTP endpoints. URL credentials, queries, fragments and redirects are not accepted.
  Use the public Notes MCP address ending in `/mcp` (including any deployment prefix)
  so Mesh can construct the corresponding authenticated Note page links.
- `MESH_NOTES_TOKEN_FILE`: absolute path of a private, user-owned, regular file containing
  the separate Notes bearer credential (mode 0600; no symlinks or hard links).

Mesh does not obtain credentials from an assistant-side MCP connection, perform OAuth
enrollment, or configure the Notes service. Notes remains independent. Do not place these
credentials in agent MCP definitions. Configuration alone grants **no Notes authority**.

Set `MESH_NOTES_ADAPTER=1` explicitly in the web server's environment to inject the
separate **mesh-notes** server for newly launched agents. It registers
`notes_create_note`, `notes_replace_note`, `notes_mint_share` and `notes_revoke_share`.
Notes tools are absent from mesh-board, so existing board wildcard approvals do not
include them. Existing disable/approval restrictions remain; no automatic approval rules
or persistent agent configuration are added. Adapter opt-in is not a server grant.

The operator must separately maintain `notes-grants.json` in Mesh's private configuration
directory, as a private user-owned regular file (0600, no symlink/hard link):

```json
{"version":1,"sessions":[{"name":"example-session","created":1234,"nonce":"LIVE_NONCE_FROM_TRUSTED_HOST","tools":["mint_share"]}]}
```

Replace identity fields with the exact live incarnation from trusted host state, never
from an agent's request or text. Each operation is explicit; wildcards are unsupported.
Missing, malformed, unsafe or mismatched grants deny before upstream execution (403),
including when credentials exist. Use atomic replacement for updates. The worker checks
the grant again before execution. Grants do not transfer on restore: a new incarnation
needs a new operator grant. Withdrawing a grant prevents new operations, but cannot undo
an already authorized in-flight mutation. Ordinary Mesh works without a connector.

The built `mesh-board-mcp` also supplies its internal `--artifacts-worker` mode, so release
packaging needs no extra runtime. A source build uses its corresponding dune executable.
`MESH_ARTIFACTS_CMD` can select an explicit user-managed standalone helper for tests;
it must be an executable path, not a shell command.

Native worker operations also decide admission generations, observation/revocation recording,
and source-empty/restore-completion evidence. The native web server bounds requests and worker output, authenticates the
session, and rechecks the live incarnation before upstream calls and local recording.

## Sharing and outcomes

Creating/replacing content **never mints a share**. A confirmed creation records the
Note's authenticated page, using the canonical Note path and the configured Notes service.
An explicit successful mint for that Note in the same session adds its share link to the
Note entry. Each share retains its upstream ID, so multiple shares remain independently
revocable. A share minted without a corresponding recorded creation remains visible on its
own, as do folder shares and existing share references with no recorded Note association.
`target_present=false` is displayed as a minted share whose target was absent, not as
an existing document. URLs must match the configured Notes origin. Last observed presence
is not a continuous availability guarantee: out-of-band revocation or deletion is not
discovered automatically. Confirmed connector revocation clears matching capability URLs
across all sessions privately, without exposing another session's data to the caller.
Revoking a share leaves the authenticated Note link available in its entry.
Durable admission generations fence delayed pre-revocation observations. A fresh operation
admitted after the revoke may confirm a genuinely reused ID; old results remain fenced.

Create/replace parse Notes' domain `status: ok/error` independently of MCP `isError`.
An upstream domain error is not success; malformed/unknown outcomes are uncertain.
Malformed share results or unconfirmed revocation payloads are also uncertain, not
successful operations or catalogue observations; unsafe returned links are not relayed.
Paths must be canonical mirror-relative paths: no empty, dot or parent segments,
leading/trailing slash or backslash. Unsupported spellings are refused before mutation.

MCP initialization, the initialized notification and one explicit operation use Streamable
HTTP under a 25-second total deadline with a 1 MiB response bound. Notes can reply with
JSON or an SSE stream. Mesh reads an SSE stream through the response matching its request
ID. Upstream errors use generic messages to protect capabilities, and Mesh sends only
the configured Notes credential to Notes.

An upstream success plus local recording failure returns `status: success` and
`catalogue: not-recorded`, with a warning. This also covers a confirmed creation
whose Note link cannot be constructed, for example because its path shadows a Notes
interface route. If recording is still in progress when
the response is due, or if Mesh cannot confirm the write is durable, the response
reports `catalogue: uncertain`. The recording attempt can continue after that
response. The owner can view recorded references in the private catalogue. Do **not**
replay creation or minting to repair local recording. A lost response/interrupted helper
is `uncertain`; it does not prove that Notes did nothing. There is no automatic mutation
retry. Ordinary terminal actions are independent of connector networking.

## Persistence and lifecycle

`session-artifacts.json` under Mesh's private configuration directory holds reference
metadata and sensitive capability URLs. It is bounded to 256 exact session incarnations,
128 references each, 4096 revocation fences, and 4 MiB total. Catalogue v3 reads/migrates
v1/v2 atomically on mutation and adds one bounded transfer-provenance stamp per target.
When the revocation table fills, v4 records a generation floor and drops old fences.
This keeps existing tombstones and rejects any older in-flight observations.
Writes use a cross-process lock, synced private
temporary file and atomic rename. Bounds/corruption fail closed rather than silently
overwriting unrelated references.

An incarnation is the verified live `(name, created)` pair, not a caller argument. New
sessions reusing a name inherit nothing. Explicit restore transfers exactly the offered
old incarnation to the newly created one, without replacing an existing destination.
Restart reads the same private catalogue. Explicit removal/discard attempts exact cleanup;
unavailable cleanup never prevents stopping the terminal. References following arbitrary
History conversations into another session are not supported. Back up the catalogue as
private data along with other Mesh configuration; never publish it as a project artifact.

Restore records a nonce before launching when a transfer may be needed. It
binds the confirmed session birth time before moving references. The ordinary
restore can resolve a new name by its unique launch nonce. On completion failure,
the offer remains bound. Repeat the same restore to complete that live incarnation
after repairing the catalogue from a trusted copy. Complete pending transfers before
rolling back to a release that predates artifact-aware restore.

Before a new restore Mesh reads the complete catalogue under its lock. An
intact catalogue with no references for the old incarnation needs no transfer.
An installation with neither file or a lock awaiting first publication also
follows the normal restore path. Mesh installs new locks with their pending
state already set and seals them when it finds or publishes a catalogue. An
unreadable catalogue or a missing catalogue with a sealed lock requires
completion proof. Mesh refuses to create an empty replacement when a sealed
lock remains. Back the lock up alongside the catalogue.

For a required transfer, Mesh accepts an atomic move, an existing target with
the exact source provenance, or a validated source entry with an explicit
empty reference list. A missing file or entry after the restore is bound
leaves completion pending. Mesh preserves unreadable data for recovery.
The launch intent and the new session's information are retained by the
restore workflow until completion or explicit discard.

External Note and share links use `noopener noreferrer` and no-referrer, are never embedded or
prefetched, and remain sensitive even when the secret is in the URL fragment. Do not
copy capability URLs into logs, public reports or screenshots.
