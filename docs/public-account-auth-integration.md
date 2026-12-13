# Public account sign-in integration acceptance

`static/public-account-auth.ts` is an inert client helper. It does not establish that the identity service enforces
single-use authorization codes, registered redirect URIs, PKCE, or cross-origin policy. A mocked fetch test checks the
browser request shape only; it cannot prove any of those server properties.

Keep the helper unwired until the server contract is approved and a real two-origin fixture passes. Before integration,
that fixture must verify all of the following:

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
callback URI must be the exact HTTPS Pages origin and dedicated `/app/callback.html` path. The
callback response must serve only the callback client and its first-party static assets, with no third-party content.

After token exchange, the entry keeps the bearer token in a closure until sign-out or expiry. Its scoped fetch adapter
allows only POSTs to `/discovery` and the four coordination routes, always with `credentials: "omit"`, CORS mode,
`no-store`, and redirect errors. Discovery is sent with an empty body and no `Content-Type`. The Account UI currently
uses only discovery; it does not offer connection selection until an independently approved browser pairing provider
is wired. The existing cookie-backed same-origin Account connector remains separate.
