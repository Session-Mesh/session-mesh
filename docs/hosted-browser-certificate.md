# Hosted browser certificate prerequisite

This certificate store supports the hosted connector's legacy pin flow. Public
pairing-v1 selection does not derive its authority from this certificate or
call the legacy runner-pin route.

`createHostedBrowserCertificateStore`, exported by the account-host connector
module, keeps one WebRTC `RTCCertificate` in the account page's origin-scoped
IndexedDB. The browser reuses the same certificate
after reload, and replaces an expired or malformed record. It reads the SHA-256
fingerprint through `RTCCertificate.getFingerprints()`; it never exports the
private key. Clearing that origin's site data removes the record and creates a
new fingerprint. The certificate remains usable only on the origin that created
it.

`createHostedRunnerCertificateStore` is an opt-in storage primitive. It is
disabled unless the embedding host explicitly sets `enabled: true`. It hashes
the authenticated account's stable opaque namespace together with the exact
registration and runner IDs into a separate origin-local database. `prepare`
creates or reuses the certificate and returns only its SHA-256 pin. An
administrator can provision that pin through a separate process. `load` returns
the existing local certificate and pin without generating a certificate.
Neither method approves a browser, creates a pairing, or starts a connection;
the Account page remains unable to follow a runner.

The older `createHostedBrowserCertificateStore` has a default namespace shared
by the origin, so different signed-in accounts reuse one certificate and become
linkable. The opt-in `createHostedRunnerCertificateStore` above scopes its
database to the account and runner instead.

## Contract still needed for pairing

A future runner-side contract must let the operator approve a browser
fingerprint locally and persist the approval against the exact account,
registration ID, and runner ID. It needs expiry and revocation behavior, and the
runner must reject an unapproved browser fingerprint before applying its SDP.
The managed runner does not yet expose an authenticated browser-approval UI or
API. No product Account binding or pairing resolver is enabled until a
browser-verifiable runner-local approval contract exists and is independently
reviewed.
The managed runner currently accepts an invitation through the coordinator;
the runner's configured remote fingerprint is optional, so coordinator approval
alone is not local operator consent.

The browser host also needs a scoped request adapter and an independently
provisioned runner certificate pin and protocol for each selected registration.
The current account connector obtains the runner pin from the coordinator and
the hosting origin supplies the JavaScript. Until browser and runner identities
are provisioned independently and the local consent contract exists, the
coordinator and hosting origin remain trusted for identity. This change does not
claim resistance to either being compromised, or end-to-end account identity
protection.
