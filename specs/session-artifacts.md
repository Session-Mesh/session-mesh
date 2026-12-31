# Session references contract

Behavioural contract for issues #138 and #942. Targeted checks do not establish complete product acceptance.

## Stories

### US-1: Explicit Note and share references

As an agent using Mesh tools, I can create a Note and explicitly mint a share, with confirmed references attributed only to my live session.

1. Given a successful creation and confirmed catalogue write, the authenticated Note link appears in one entry.
2. Given a successful mint for that Note and confirmed catalogue write, its share appears within the same entry. A share without a matching recorded Note appears on its own.
3. Given target_present=false, the share is marked pending-target.
4. Given upstream success and disk failure, caller receives upstream success and catalogue warning, with no replay.

5. Given an open Artifacts panel, a reference confirmed or revoked later is announced on the owner control socket, for that exact incarnation or for all sessions on a revocation, and the panel reads its catalogue again without polling. The notice carries no reference or link. An unchanged catalogue is not redrawn. A failed read shows the catalogue as unavailable, with no link, until a later read succeeds.
6. Given upstream success and a catalogue write that failed or could not be confirmed, the panel of that exact incarnation warns the owner, with the time and without a reference or link, even if the catalogue cannot be read. A write that ends confirmed after the caller stopped waiting gives no warning.

### US-2: Durable isolated inspection

As the authenticated operator, I can inspect a session's references from Tools after restart or explicit restore.

Tools can be explicitly attached to a local Mesh project using revision-checked native metadata
keyed by machine ID, exact session name and creation time. The native owner projection is bounded
and omits whole fields rather than claiming partial data is complete. Project references carry no
Notes grant or capability and are not liveness assertions. Opening a reference resolves the exact
live incarnation; offline hosts and same-name replacements are refused. Unknown saves are checked
by receipt without automatic replay; stale project reads and old project contexts cannot redirect
a mutation. Tracker projects remain a separate identity domain.

1. Same connector/upstream ID updates one entry; different connector is distinct.
2. A new incarnation reusing a name sees no previous references.
3. Exact explicit restore transfer preserves references; arbitrary History does not.
4. Confirmed revocation removes the matching share URL and preserves the Note link and other shares. An outage leaves the ordinary terminal usable.

## Requirements / acceptance

- FR-1 / AC-1: Token determines live identity, not Notes authority. Default deny without a private operator grant for exact name/created/nonce and operation; endpoint/credentials never imply a grant. The worker rechecks the grant before forwarding. Reject caller identity/endpoint fields and owner token on the connector route. Notes tools exist only in separately opted-in `mesh-notes`, never `mesh-board`; old board wildcard approvals cannot include them. Adapter opt-in controls injection, not server authorization.
- FR-2 / AC-2: Private bounded atomic catalogue, deterministic dedup, strict stored schema, no unvalidated returned links.
- FR-3 / AC-3: Explicit create/replace/mint/revoke only. Parse Notes create/replace structured or text Outcome status independently of MCP isError: domain errors never become success; unknown/malformed outcomes are uncertain. No implicit publication or mutation retry. Preserve uncertain and partial outcomes. Reject noncanonical mirror-relative paths before mutation: empty, dot or parent segments, leading/trailing slash and backslash are unsupported.
- FR-4 / AC-4: Separate credentials, HTTPS except literal loopback HTTP, no redirects, bounded response/deadline and MCP initialization. Capability URLs not included in diagnostics or logs.
- FR-5 / AC-5: Transfer references only between the exact incarnations of an explicit Mesh restore. When transfer may be needed, write an intent before launch, bind the confirmed target by nonce and creation time, and retain the offer until completion. Repeating a failed transfer completes the same session.
- FR-6 / AC-6: Safe accessible EN/FR UI, external noopener/noreferrer links, no prefetch, stale-session responses ignored. Existing project-artifact auth unchanged.
- FR-7 / AC-7: A confirmed revoke clears every stored capability for the connector/upstream ID privately, without returning other-session contents or granting reads, even if its originally authorized caller ended during the request. Durably admit operations before forwarding; revoke commit fences all currently admitted generations. Older observations cannot revive the ID, including before its first observation. A fresh post-fence operation may confirm a genuinely reused ID; retained fences and per-reference generations still prevent old results overwriting it. Never silently discard fences at capacity.
- FR-8 / AC-8: A required transfer completes on an atomic move, exact target provenance from an earlier move, or a validated explicit empty source. Missing or corrupt data after binding keeps the offer pending. A new restore skips transfer when an intact complete catalogue has no matching references or neither the catalogue nor its lock has been created.

## Design limits

Notes mint may precede target existence: keep pending-target state. Revocation outside Mesh cannot be discovered without upstream API support: show last observed state, never claim continuous availability. A lost upstream response is uncertain: do not retry. Restored references follow exact explicit Mesh transfer only. mcp-kit exposes a server, not a client: reuse its tool layer without claiming it supplies upstream transport.

## Checks

The native catalogue tests cover revocation fences, reuse of share IDs, persistence,
transfer provenance, and Notes response validation. The native HTTP restore tests
exercise ordinary and guarded transfer on the first attempt and completion on the
same incarnation after storage repair. The browser test exercises the real
terminal Tools entry, synthetic Notes, and rendering in English and French.

The transport fixture exercises loopback HTTP. It does not qualify a live Notes service.
