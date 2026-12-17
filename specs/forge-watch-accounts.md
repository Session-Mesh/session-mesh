# Forge watches with named accounts

This change builds on the forge polling work in PR #720, which depends on #671.

## Behavior before named accounts

- `watch.register` and the session-authenticated forge-watch route accept one URL.
  `Forge_watch_provider.canonical` validates the URL and obtains a lowercase DNS host.
  `Forge_watch_runtime` selects `tokens/<host>` and reads it through a bounded private-file reader
  only after approval. Repeated reads allow token rotation without a restart.
- Schema v6 keys grants on session incarnation and canonical URL. Watches, events, notices,
  stop/resume generations, and persisted polling deadlines depend on those grants.
  The connector scope and notice authorization also use the URL as the binding.
- The HTTP cache keys validators and bodies on the URL and request headers, including auth.
  The HTTP client's quota pauses and serialization are scoped to the API host.

## Contract

1. Different accounts on one GitHub or GitLab host can watch the same or different requests.
   The operator provisions a regular private file at `tokens/@<alias>/<host>`, for example
   `tokens/@work/github.com` or `tokens/@community/gitlab.example.org`. The chosen alias is sent in
   `watch.register({request, account})`, including retries. An alias matches
   `[a-z][a-z0-9_-]{0,31}`; `default` is reserved for the implicit selection.
   The same alias on different hosts refers to separate files. The directory below
   `tokens/` must belong to the web process user, may be written only by that user,
   and must be a directory entry rather than a symlink.
2. The operator provides the alias to the agent in the watch instruction. The tool schema,
   agent guide, and configuration docs explain the optional parameter; the tool provides no
   alias enumeration. Aliases are operator labels and should contain no secret.
3. Omitting `account` selects the existing `tokens/<host>` and preserves legacy auto-approval.
   Explicitly selecting an alias selects exactly one private file for the canonical host.
   Invalid values return `invalid_request`. A missing or unsuitable named credential returns
   `forge_unconfigured` on registration and fails closed on a later read. There is no fallback
   or retry with another account. Check the named file's metadata without reading its contents
   during registration. Existing outbound URL and response filtering remain in force.
4. Approval covers one session incarnation, canonical URL, and account choice. A named choice
   always requires confirmation under the existing host-only auto-approval setting.
   The dialog displays the account label before approval, and a named approval requires
   its exact account label in the decision request. Resuming a named watch requires its exact
   label too. Session Info shows the label beside the
   watch. The request URL remains a plain clickable URL. UI JSON fields for accounts are
   optional. Named watch notices identify their account using an optional field while legacy
   notice payloads retain their existing fields.
5. The selected alias persists across restart, retry, polling, revoke, and resume. Distinct
   accounts keep distinct approval identities, baselines, event histories, poll deadlines,
   notice acknowledgements and wake eligibility, even for the same URL in one session.
   A revoked grant cannot resume work through a different alias or be reauthorized by a
   pending grant for another account. A result from an earlier activation cannot commit after
   stop/resume. Existing queued notices stay governed by their exact grant and are deliverable
   during an upstream outage, subject to the existing stop and event-limit rules.
6. Replacing a token file rotates the credential for that alias. The operator must keep
   each alias assigned to the same forge account and use a new alias and approval for a
   different account. Mesh does not infer a forge principal from a token. Token bytes are
   never stored in SQLite or returned through agent, UI, notice, approval, or log interfaces.
7. Existing global/per-session grant and watch limits still apply. Retain the auth-keyed HTTP
   cache and conservative host-wide quota pauses and serialization. A host-wide pause can
   delay an account with remaining quota, and queued local delivery continues.

## Implementation and verification plan

1. Introduce a typed account codec. Keep the existing binding for a legacy selection and encode a
   named selection internally as `@<alias>:<canonicalURL>`. Schema v7 fences off older readers,
   and the migration preserves every grant, request ID, activation, watch, event and notice row.
   The store upgrades on open, including without named watches. A v6 reader disables Forge Watch
   on the migrated store and the web process still starts.
   See the [rollback instructions](../docs/operations.md#rolling-back).
   The existing recipient/binding keys and notice filters distinguish all selections.
   Preserve legacy watch IDs and event-limit notices. Match the approval and baseline by grant ID
   and activation.
2. Deliver an end-to-end named registration through MCP, route, store and connector. Validate the
   alias and file selection before requesting approval; never open a token for a pending
   request. Bind connector scope to the same selection and recheck the grant and activation on
   credential access, outbound requests and result release. Preserve watch identity for migrated
   legacy rows. Carry the label into approval, Info, named notices and the docs.
3. Use fixtures to prove two named accounts on one GitHub host and two on one GitLab host.
   Include same URL in one session, repeat registration, denial/stop/resume for only one account,
   restart with persisted state, token rotation, missing/unreadable and symlink files, invalid
   aliases, old client payloads, and an auth-specific cache test. Assert exact outbound auth and
   no outbound reads while pending or after revocation. Check wake and inbox isolation even when
   all subscriptions share one URL.
4. Review the migration, entitlement reuse, credential paths, approval labels, and delivery gates.
   Run the fixture route suite, forge-watch/connector suites, English browser tests and the repo
   preflight, complete local suite, and public leak guard. Use the specified OPAM switch and Node
   24, a fixture-only environment, and time bounds for test commands.
