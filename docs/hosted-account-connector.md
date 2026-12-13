# Hosted Account connector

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
- `selectRegistration({registrationId, runnerId}, signal)` sends one
  `POST /coordination/v1/select` with exactly those two IDs and the CSRF value.
  HTTP 201 with an opaque selection ID means the request is pending. The host
  receives the ID for later signaling; the panel says only “request sent”.

Every request uses same-origin credentials, no-store and redirect refusal.
`end()` forgets the CSRF value and aborts in-flight reads. An aborted or lost
selection response has an uncertain outcome: the connector never retries it.
The host must not turn that outcome into a connected terminal or silently
repeat the mutation. A refused selection also grants nothing.

Conformance vectors in `tests/hosted-account-connector.test.ts` cover exact
request shapes, denied/unavailable context, malformed context, scoped
discovery, successful selection ID, refusal, uncertain selection, sign-out and
late responses. Browser composition and a real runner connection require a
separate end-to-end test against the account host.
