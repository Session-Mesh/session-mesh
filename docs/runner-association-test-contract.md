# Runner association test contract

This document proposes a small, public test contract for associating a browser
session with a runner. It does not choose HTTP routes, a wire format, credential
encoding, production storage, timeout, or quotas. The executable double is
[`tests/helpers/runner-association-double.ts`](../tests/helpers/runner-association-double.ts);
[`tests/runner-association-double.test.ts`](../tests/runner-association-double.test.ts)
contains its vectors. The double uses synthetic identities and an injected clock.
It generates non-enumerable random references for the tests; their UUID form is
not a proposed production wire format.

## Two separate actors

1. An authenticated browser session selects one runner. Selection alone grants
   no remote access.
2. The runner consults its own invitation list using its own credential. It
   receives only an opaque selection reference and expiry, not the browser's
   credential or unnecessary identity data.
3. The runner accepts that reference with its own credential. The coordinator
   checks the target runner, expiry, consumption and capacity atomically, then
   creates at most one association.
4. The exact browser session that selected the runner may confirm its accepted
   association. A different session of the same account receives no confirmation.
   A negative read does not disclose whether the reference is pending, expired
   or inaccessible.

The runner credential never reaches the browser, its URL, storage, messages or
traces. The double resolves browser proof to a session ID and account ID before
storing a selection; it does not store that proof in the selection or
association. Internal test reasons distinguish refusals, but a production response
must not expose whether an invitation exists to an unauthorized runner. A
failed or uncertain association never makes a remote session usable. Even an
accepted association does not establish runner presence: the UI may announce
connection only after peer authentication and channel opening. Local Mesh is
independent of this flow.

## Vectors

| Case | Expected result |
| --- | --- |
| Wrong runner | Another runner sees no invitation and cannot consume the reference. |
| Expired reference | An injected clock reaches the expiry; acceptance creates no association. |
| Consumed reference | A second acceptance creates nothing; status remains tied to the accepted reference, not another pending reference for the same runner. |
| Selection capacity | A new selection is refused while the browser's pending allowance is full. |
| Association capacity | A later acceptance is refused when the browser's association allowance is full; the existing association remains. |
| Success | Only the intended runner sees the opaque reference; one acceptance is recorded; only the initiating browser session confirms it. |
| Competing accepts | Two attempts at one reference yield one association and no remaining invitation. The in-memory double serializes these transitions; this vector does not prove a distributed coordinator is atomic. |

The double's `testReason` and `associationsForTest()` are instrumentation for
tests, not an external response contract. Its `status()` is a scoped positive
confirmation with a generic negative result. The public route/status mapping
remains to be reviewed before an adapter is built against it.

## Qualification boundary

The vectors establish the model only. Separate isolated HTTP tests have
exercised two actors, expiry with an injected clock and competing accepts on
one coordinator instance. They do not prove behavior across several instances.
A scoped positive status read has been observed, but complete reconciliation
after a lost acceptance response remains open. Real browser and runner tests
must verify credential isolation, peer authentication, channel opening and
the terminal capability separately. No client should automatically repeat a
mutation whose outcome is uncertain.
