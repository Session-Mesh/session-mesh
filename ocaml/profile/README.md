# Opt-in OCaml expression profiling

The normal build does not use this instrumentation backend. The attributes are inert, so a normal `mesh-web` has no profiling signal handlers or span logging.

Build a profiling version from the `ocaml/` directory, with `ppxlib` available in the developer switch:

```sh
dune build -p session_mesh @install --instrument-with mesh_profile
```

A profiling build also starts with profiling disabled. Enable new traces in the **web process** with `kill -USR1 <web-pid>` and disable them with `kill -USR2 <web-pid>`. A trace already started is completed. Send these signals only to a binary built with the instrumentation backend; the normal signal dispositions are left intact in other builds. No PTY host restart is required to use the profiling web executable.

The runtime writes single-line records to standard error. Each record includes a process-local trace number, a literal span label, monotonic start time, elapsed wall time and current thread CPU time. A negative CPU value indicates an unavailable CPU clock. CPU time measures the executing OS thread, so a span that yields to other Eio fibers may include their work. Synchronous worker spans are the appropriate place to distinguish time executing from time waiting. There is no document path, request body, capability, session identifier or user-supplied label in the records.

Example annotations:

```ocaml
let _trace = (None [@mesh.profile.trace]) in
(work () [@mesh.profile (_trace, "example.work")])
```

Attach `[@mesh.profile.install]` to `()` at the entry point of an instrumented executable. The backend replaces the trace and install annotations and wraps the measured expression, following the expression-wrapping scheme in Tezos's MIT-licensed profiler PPX. The ordinary build retains the original expressions. Labels contain only ASCII letters, digits, dot, underscore and hyphen.

Check the PPX in both build modes:

```sh
MESH_PROFILE_EXPECT_ENABLED=0 dune runtest profile/test
MESH_PROFILE_EXPECT_ENABLED=1 dune runtest profile/test --instrument-with mesh_profile
```

The initial spans instrument document description, file authorization and opening, the protected-identity walk, account protection refresh, the view-policy mutex and the system-thread worker. Related spans share a trace ID where the call carries it; lower-level protected-identity scans can be associated with the outer worker span by their monotonic timestamps.

With the instrumented web executable built, the native HTTP smoke test verifies that the signals enable and disable the spans, and that the emitted records contain only profiling fields:

```sh
cd .. # repository root when starting in ocaml/
MESH_REQUIRE_VIEW_PROFILE=1 node --experimental-strip-types --test tests/web-view-profiler.test.ts
```
