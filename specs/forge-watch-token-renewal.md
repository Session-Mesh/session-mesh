# Renew forge watch credentials

The owner can renew each configured GitHub.com and GitLab.com credential from the local Mesh
interface. Each row identifies the exact host and, where one is configured, the account alias.
This change builds on the named accounts in #724.

## Behavior

- The credentials dialog reads only existing private credential entries. It returns host, optional
  alias and a revision that identifies the file selected for replacement. It exposes no token or
  filesystem path. The row stays disabled after the server rejects its revision. Reopening the
  dialog enables the row when Mesh loads a different revision. A confirmed renewal remains visible
  alongside any error refreshing the list.
- For GitHub.com, setup and renewal open GitHub's fine-grained token form with read-only access
  to Issues, Pull requests and Actions and a 90-day expiration preselected. Existing tokens keep
  their permissions. The owner selects the repositories on GitHub and pastes the
  replacement in Mesh. Mesh uses the fixed GitHub `GET /user` endpoint to confirm that the old and
  new tokens identify the same GitHub account before an atomic replacement. This checks identity.
  Repository access and organization approval still depend on the permissions granted on GitHub.
  When the old identity cannot be verified, the UI directs the owner to the manual file workflow.
- For GitLab.com, an explicit action requests a 90-day replacement through the fixed GitLab
  personal access token self-rotation endpoint. The old token is revoked immediately. Before
  posting, Mesh checks that the current token is active and eligible and that no other configured
  alias uses the same token. It writes and syncs a reservation large enough for a bounded
  replacement in a private marker. A failed reservation leaves the current token in use. Later
  storage errors can still require recovery. Mesh makes one
  rotation request and never retries it after an uncertain outcome. When GitLab returns a
  replacement, Mesh syncs it into the marker before installing a separate staged copy. The marker
  stays in place until the credential directory update is confirmed. Mesh reports marker cleanup
  failures for recovery, including after a replacement was installed.
- Successful renewal changes the file read by existing watches on the selected account. Watch
  identities, approvals, and poll schedules are preserved. No server restart is needed.
  Other forge hosts retain their existing private-file workflow.

## Security and verification

- Credential management is available only through the authenticated owner browser. Mutations
  require the browser's same-origin JSON request. The session-authenticated watch API and its
  GET-only connector scope remain separate.
- Mesh sends the token only to its fixed provider endpoint over HTTPS. Credential validation
  and rotation responses bypass the watch response cache. The browser clears its replacement
  input and the server returns bounded error codes without returning a secret.
- Mesh serializes renewals with an advisory lock and checks the current file metadata and contents
  immediately before replacement. The new private file becomes visible via atomic rename. Complete
  manual edits before starting a browser renewal. An editor running concurrently outside the lock
  can race with the final rename.
- Mesh confirms renewal after syncing the directory entry. If the rename succeeded and the
  directory sync failed, the replacement is visible and its persistence after restart is
  unconfirmed. The browser reports that state and directs the owner to verify the credential on
  the server. A GitLab rotation requires recovery before another attempt.
- Native fixtures exercise same-account replacement, stale revisions, browser authorization,
  immediate rotation, lost responses and secure local recovery. Browser fixtures exercise
  provider-specific actions, exact account selection and display of sanitized errors.
