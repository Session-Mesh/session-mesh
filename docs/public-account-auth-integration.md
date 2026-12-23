# Public account sign-in integration acceptance

`static/public-account-auth.ts` is an inert client helper. It does not establish that the identity service enforces
single-use authorization codes, registered redirect URIs, PKCE, or cross-origin policy. A mocked fetch test checks the
browser request shape only; it cannot prove any of those server properties.

The site build can stage the client entry behind an explicit, default-off issuer setting. This does not establish the
server contract. Before enabling sign-in for users, a real two-origin fixture must verify all of the following:

- The authorization endpoint accepts only registered client IDs and exact HTTPS redirect URIs, binds each code to the
  S256 challenge, and returns a one-time code with the requested state and the configured issuer (`iss`).
- The token endpoint accepts only the matching client ID, exact redirect URI, unused code, and corresponding verifier.
  A second exchange of the same code fails.
- Token responses contain a Bearer access token, a bounded `expires_in`, and `Cache-Control: no-store`.
- CORS allows the exact public site origin and the required token request method and headers. It does not allow wildcard
  origins or credentials.
- The authorization endpoint honors `response_mode=fragment`, and the actual staged callback page permits the exact
  issuer origin in its `connect-src` policy. A browser test must load that page with its published CSP, confirm the
  fragment is removed before the token POST, and confirm the POST reaches the issuer. The current static preview
  policy permits same-origin connections only, so the public Account switch must remain disabled there.
- The callback is a dedicated page with no third-party scripts, frames, images, fonts, analytics, or other content. Its
  response sends `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, and access logs do not retain authorization
  codes or tokens.

Only after those checks pass should a site entry point opt into the feature. Keep the token in memory and do not attach
it to runner routes as part of this auth helper.

## Public Account entry

`static/public-account-entry.ts` is the opt-in site entry. It reads only the trusted build-provided
`window.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG` object (`enabled`, `issuer`, `clientId`, `redirectUri`); it never derives an
issuer, callback, or client ID from the URL. Public sign-in controls and discovery remain inactive when that object is
absent or disabled; the existing Account placeholder and same-origin hosted connector continue to work. The registered
callback URI must be the exact HTTPS site origin and dedicated `/app/callback.html` path. The
callback response must serve only the callback client and its first-party static assets, with no third-party content.

After token exchange, the entry keeps the bearer token in a closure until sign-out or expiry.
The browser sends POST requests to the configured issuer with CORS, omitted credentials,
no caching and redirects rejected. Discovery has an empty body and no `Content-Type`.

### Browser routes for a managed site

Check each enabled route with an OPTIONS request from the exact site origin before opening
sign-in. Request method POST and the headers listed below. The issuer must allow that origin,
method and those headers. A successful preflight only confirms browser access to the route.
It does not establish that the account is authorized or the runner is paired.

| Purpose | Exact path or prefix and allowed suffixes | Request headers for preflight |
| --- | --- | --- |
| Exchange a code | `/app-auth/token` | `Content-Type` |
| List runners | `/discovery` | `Authorization` |
| Coordinate a connection | `/coordination/v1/` with `pairing-context`, `select`, `submit`, `receive` | `Authorization`, `Content-Type` |
| Register a runner | `/runner-attachment/v1/` with `create`, `status`, `offer`, `relay-proof`, `proof-status`, `confirm`, `submit`, `finalize-pairing`, `binding-status` | `Authorization`, `Content-Type` |
| Renew a browser approval | `/coordination/browser-renewal/v1/` with `capability`, `submit`, `receive` | `Authorization`, `Content-Type` |

Registration and renewal use separate adapters. Enable only the exact paths needed by the
selected profile. Keep runner credentials and operator endpoints out of the browser route set.

### Selecting a runner

When the pairing adapter is enabled, selecting a runner first requests the account context
from `/coordination/v1/pairing-context`. The browser then checks the invitation or saved
approval. For renewal, it checks that the saved association can be renewed and the user
requested renewal. If these checks fail, it stops before the selection POST. A confirmed
selection sends only `{registration_id, runner_id}` and passes the pending ID to the local adapter.
The adapter claims a fresh QR invitation once before the POST. Cancellation after the claim,
an uncertain response and a failed follow do not restore it. A verified retained approval
is separate. These outcomes leave it available for another explicitly confirmed connection
while valid. A runner that revoked approval can refuse the new connection. Use Pair again
with a fresh invitation to replace the approval after verification.

A missing response can mean the coordinator accepted the selection. The interactive page
does not repeat the POST or allow another selection after claiming the attempt. Check the
runner before reopening the app and confirming a new attempt. Each attempt obtains its own
pairing context and must verify the peer again. The selection reply is capped at 256 bytes and must contain exactly a canonical
32-byte base64url `id`.
This context does not prove the DTLS peer or grant session access. The adapter must verify the signed
SDP/certificate transcript and receive `pairing_ready` before exposing inventory or PTY data. This
entry does not call `/coordination/v1/runner-pin` or start a connection by itself.
The existing cookie-backed same-origin Account connector remains a separate legacy pin flow.

## Site publication gate

The Pages build leaves public Account sign-in off when `MESH_SITE_ACCOUNT_ISSUER` is unset. To stage the connected
client, set that build variable to the canonical HTTPS origin of the approved identity service. An administrator must
set the separate Actions secret `MESH_SITE_APPROVED_ACCOUNT_ISSUER` to that same origin after reviewing the deployment.
Restrict who can change Actions secrets and the publication workflow; do not activate the issuer until this control and
the two-origin server acceptance checks above are in place. The stage script also uses the
canonical HTTPS `SITE_URL` (including any mounting prefix) to derive the exact `app/callback.html` redirect URI. A
missing secret, malformed value, or mismatch fails publication when the proposed issuer is set. With the proposal
unset, the build leaves the verifier input empty and publishes the disconnected client even if the secret exists.

The staged `static/public-account-config.js` is first-party, listed by SHA-256 in the client manifest, and contains
only `enabled`, the issuer, `clientId: "mesh-web"`, and that callback URI. The independent stage verifier reconstructs
those bytes from its own approved issuer input and checks both connected pages' CSP. Only `/app/index.html` and
`/app/callback.html` permit a connection to the exact issuer; `/app/preview/index.html` remains disconnected. The
configuration has no runner credentials or user token. Publication does not by itself enable pairing, session access,
or the server properties listed above.

## Explicit runner v1 document

The runner bridge is off unless the site stage has both an approved Account issuer and
`MESH_SITE_RUNNER_V1=1`, with a separate `MESH_SITE_APPROVED_RUNNER_V1=1` approval input.
Only then does staging add the dedicated document marker and the first-party runner provider
to `/app/index.html` and `/app/callback.html`. The preview and local Mesh document stay off.
The verifier checks the marker, generated configuration, script order and manifest before publication.

For a managed deployment set `MESH_SITE_RUNNER_PROFILE=managed-v1` at staging and supply
`MESH_SITE_APPROVED_RUNNER_PROFILE=managed-v1` independently to the verifier. Both existing
runner switches and issuer approval remain required. This profile requests browser renewal
and runner registration from compatible builds. It configures STUN on the approved issuer
hostname at port 3478, regardless of the HTTPS port. Enable it only when these services are
available. Omitting both profile settings preserves the original runner document byte for byte.

For the first connection, scan or paste a one-time invitation from the runner. After
sign-in, select the matching runner and review the invitation before connecting.
Compare the browser fingerprint with the runner's local prompt before approving.
The coordinator supplies the account context. The invitation comes from the runner.

After verification, the browser remembers the runner key and signed approval alongside
its WebRTC certificate in IndexedDB. To reconnect, use the same site, browser profile
and account, then select the same runner and confirm the saved pairing. Moving to a
different site origin requires a fresh invitation, even on the same phone.

An approval lasts at most seven days and expires with the browser certificate if that
happens first. See [renewing a browser approval](features.md#renewing-a-browser-approval)
for the local confirmation step and when to scan a new invitation. Each terminal
connection still needs separate consent for control.

Keep the document switch off until the pairing-context endpoint, runner control
and full product acceptance are qualified on the production issuer.
The current publishing workflow does not forward either runner switch, so its public artifact
remains off. A later deployment change must supply both values after the production gate.

## Finish setup for a registered runner

On a host that supports signed binding publication, keep the Account page open after
registering the runner. Confirm the registration on the runner terminal. Paste only the
`signed_binding` object into Account. Keep the rest of the runner configuration on the
computer. Compare the displayed fingerprint with the terminal before confirming.

The browser sends the signed object to `/runner-attachment/v1/finalize-pairing` on the
configured issuer. If the response is lost, **Check setup status** sends the same object
to the read-only `/runner-attachment/v1/binding-status` endpoint. Only an exact published
receipt confirms setup. If the service cannot confirm the binding, check with the operator
before starting another registration. Signing out clears the pending comparison.

The runner still needs its own machine credential. Connecting a browser and controlling
a terminal require separate decisions on the runner.

### Account expiry during interactive use

Expiry clears account access. It cannot authorize discovery, attachment or a new selection.
A previously established direct terminal has an independent runner authorization. Its
channel remains open until explicit sign-out, runner disconnect, transport loss or
expiry of its local grant. An explicit discovery refusal closes both lifetimes. No
terminal awaiting verification or control can survive the initial account timeout.

When a verified paired terminal is still connected, select **Sign in** to renew
account access in a separate window. The application keeps the terminal and
unsent input in the original tab. It adopts the new access grant only after
the issuer confirms the same pairing account for that exact runner and
registration. Close the window or retry if sign-in is blocked or uses a
different account. The existing terminal authorization continues to apply.
