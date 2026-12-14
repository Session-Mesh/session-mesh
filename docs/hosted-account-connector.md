# Hosted Account connector

This document describes the hosted connector's legacy certificate-pin selection
path. It is separate from the public pairing-v1 selection path, which sends only
`{registration_id, runner_id}` after a trusted local pairing context is validated.
The public page has no such adapter wired today.

This opt-in connector runs only in an account-hosted Mesh document. The local
entry does not import or start it. The hosting origin supplies the authenticated
session and the same-origin routes; no cookie is read by script. It does not
make a registered runner present or grant terminal access.

The connector restores the browser session with `POST /session/context`, an
empty JSON object, `Content-Type: application/json`, and
`X-ID-Session-Context: 1`. A successful response supplies a CSRF value kept in
memory. It then offers the Account panel two callbacks:

- `readDiscovery(signal)` sends `POST /discovery` with an empty body and that
  CSRF value. The panel parses the bounded registration list.
- `selectRegistration({registrationId, runnerId}, signal)` first asks the host
  for an independently provisioned `RTCCertificate`, explicit protocol, and
  scoped request callback for that registration. Without that pairing it
  refuses before creating a selection. It reads the browser certificate’s
  SHA-256 fingerprint directly from `RTCCertificate.getFingerprints()` and
  includes it as `browser_sha256` in the one `POST /coordination/v1/select`.
  The fingerprint is never read from SDP. HTTP 201 supplies an opaque selection
  ID; follow starts in the background using the same certificate.
- In `inventory-v2`, the browser receives the bounded session list directly
  over the pinned data channel. The Account panel shows the source runner and
  registration and asks the user to choose one exact name and creation time,
  or cancel. The browser sends the chosen pair back over that peer channel;
  session names never pass through central signaling. In `legacy-exact`, the
  administered pairing record supplies one exact session. The browser does not
  try v2 if the legacy handshake fails.
- The follow reads the runner’s approved fingerprint with
  `POST /coordination/v1/runner-pin` and exact body
  `{runner_id, registration_id}`. It sends/receives signaling through
  `POST /coordination/v1/submit` and `/coordination/v1/receive`, scoped to the
  selected ID, with cookies and `X-ID-CSRF`. It opens only the output-only
  WebRTC transport and exact session incarnation. The runner fingerprint comes
  from the coordinator, so this pilot trusts the coordinator and hosting origin
  for peer identity and browser code.
- Follow-state events carry the originating selection's `AbortSignal` object.
  The Account panel accepts a result only for that exact attempt; an event from
  a prior same-runner connection cannot settle a replacement request.

The v1 signaling profile carries only UDP host and server-reflexive ICE candidates.
Pairing records must not configure TURN servers or `iceTransportPolicy: 'relay'`;
the connector rejects those configurations before creating the one-shot selection.

Every request uses same-origin credentials, no-store and redirect refusal.
`end()` forgets the CSRF value, closes any follow transport and aborts in-flight
work. The public account module currently has no product pairing provider or
host transport consumer, so
the normal hosted page fails closed and cannot select a runner. A lab or
administered host must supply a certificate already provisioned to the matching
runner; this branch does not generate or distribute that certificate. An aborted or lost
selection response has an uncertain outcome: the connector never retries it.
The host must not turn that outcome into a connected terminal or silently
repeat the mutation. A refused selection also grants nothing. Once a selected
follow succeeds or fails, the Account panel shows that result and offers an
explicit new request after failure.

Conformance vectors in `tests/hosted-account-connector.test.ts` and
`tests/hosted-runner-signaling.test.ts` cover exact request shapes, denied and
unavailable context, malformed responses, pin refusal, selection refusal,
uncertain outcomes, sign-out and late responses. A real Chrome test covers the
read-only follow on desktop and phone; hosted HTTPS bearer integration remains
a separate validation.

The host module also exports a persistent browser certificate primitive for a
future pairing integration. Its scope and the missing local runner consent
contract are documented in [Hosted browser certificate prerequisite](hosted-browser-certificate.md).
