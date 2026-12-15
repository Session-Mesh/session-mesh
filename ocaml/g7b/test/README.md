# Lifecycle recordings and preparation tests

The recorded Python vectors stay unchanged. `retired-preparation-vectors.json`
names exactly 37 recordings of removed internal shortcuts: 26 accept untyped Pi
runtime/OpenCode prepared arguments, and 11 reuse a cached Vibe command.
The runner validates that each retirement has a reason and replacement-test
mapping, exists exactly once, and is unique. It reports replayed and retired
counts separately. Remaining cases compare against their original expected
values, including effect order.

The replacement API returns an opaque preparation bound to the exact launch,
account context, environment and standby phase. `test_preparation.ml` checks
single consumption, changed bindings, refusal/cancellation, failure replay,
notice semantics and preparation before adoption stops a process. Client
preparation tests additionally check real helper adapters with an in-memory
system. `tests/client-preparation-adopt.test.ts` uses a real front and PTY host
with owned Pi/Vibe CLI doubles to check resource reuse and hook propagation.

Empty standby launches still carry Vibe hook metadata. They do not reuse a
prepared command through the removed shortcut. Compilation checks reject the
old untyped runtime fields.
