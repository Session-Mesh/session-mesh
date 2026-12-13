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
- The callback is a dedicated page with no third-party scripts, frames, images, fonts, analytics, or other content. Its
  response sends `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, and access logs do not retain authorization
  codes or tokens.

Only after those checks pass should a site entry point opt into the feature. Keep the token in memory and do not attach
it to runner routes as part of this auth helper.
