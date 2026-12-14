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

This is a persistence primitive for a future embedding host, not a pairing
provider. The regular
hosted page still has no product `resolveRunnerPairing` provider or
`requestScoped` runner adapter, and this module is not wired into the Account
selection flow.

Because the default namespace is shared by the origin, different signed-in
accounts reuse one certificate and become linkable; account-isolated identities
need a stable account-specific database namespace before pairing integration.

## Contract still needed for pairing

A future runner-side contract must let the operator approve a browser
fingerprint locally and persist the approval against the exact account,
registration ID, and runner ID. It needs expiry and revocation behavior, and the
runner must reject an unapproved browser fingerprint before applying its SDP.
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
