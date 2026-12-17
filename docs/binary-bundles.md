# Binary bundles

A bundle runs session-mesh without installing Python, Node, opam or a compiler. It is what a
release publishes for each platform, and what a release install extracts into
`~/.local/share/session-mesh/releases/<tag>/` ([install.md](install.md)). It includes the
native PTY host, the board MCP server, the read helpers, the web server `mesh-web`, the web
application and its own Node runtime; it holds no Python. Agent applications such as Claude, Codex or Pi remain separate installations with
their own authentication.

Most readers never handle a bundle directly: the release's `install.sh` downloads, checks and
installs it. This page is for running an extracted bundle by hand, and for building one.

## What a bundle holds

One archive `mesh-<os>-<arch>.tar.gz` holds one directory `mesh-<os>-<arch>/`:

| Path | Content |
|---|---|
| `mesh` | the launcher: `./mesh run`, `./mesh install`, `./mesh doctor` |
| `env.sh` | sourced by every entry point: sets `MESH_BIN_DIR` to `bin/` and names the bundled Node by absolute path; it puts only `bin/` on `PATH`, so mesh sessions keep the user's own `python3` and `node` |
| `app/` | the code of the built commit (no tests, no OCaml sources), with `install.sh` |
| `bin/` | the canonical images `mesh-runner` and `mesh-client`; wrappers `mesh-ptyhost` and `mesh-web`; Runner aliases `mesh-board-mcp`, `mesh-read`, `mesh-platform`, `mesh-history`, `mesh-logout-all`, `mesh-open`, `mesh-profile`, `mesh-attach`, `mesh-rename`, `work-mcp`, `work-read` and `work-write` (the web server runs the last two for `/api/work/v1`); and the `mesh-event` Client alias (the agents' state hook) |
| `libexec/` | the native PTY host `mesh-ptyhost` and OCaml front server `mesh-web` ([ocaml/README.md](../ocaml/README.md)), invoked by the wrappers in `bin/`; with the optional Roster CLIs, `mesh-roster-roadmap` and `mesh-roster-pipeline`, which run them with the bundled Node |
| `runtime/` | Node |
| `lib/` | the shared libraries of the native programs that the system does not provide |
| `licenses/` | `THIRD-PARTY.md`, the index of every embedded component with its version, licence and licence text; `SOURCE`, the repository and revision of the corresponding source; the project's licence and notice; and the texts not kept elsewhere in the bundle: `ocaml/` (the opam packages linked into the two native programs), `sqlite/` (the SQLite compiled into the Runner image), `gmp/` (the GMP compiled into the Runner image), `go/` (the Go runtime in esbuild), `lib/<library>/` (each library copied into `lib/`) |
| `bundle.json` | the source revision, the runtime versions and the SHA-256 of the seventeen native command paths |

The installer checks a bundle against its `bundle.json` before it uses it: a bundle whose native
programs do not match is refused.

The canonical images `bin/mesh-runner` and `bin/mesh-client`, plus all fifteen legacy native
command paths, share exactly two images after native transformations. The Runner image has its
canonical path and fourteen legacy aliases (`bin/` commands plus `libexec/mesh-ptyhost` and
`libexec/mesh-web`); the Client image has its canonical path and `bin/mesh-event`. The seventeen
native paths retain every command name, argument contract and separate process lifetime, and
`bundle.json` records a hash for each path. The other two public Runner helpers, `mesh-sessions`
and `mesh-claude-wake`, are not bundled; `demo-maintain` is a checkout-only Runner alias and is
not installed. The wrapper paths `bin/mesh-ptyhost` and `bin/mesh-web` remain wrappers around their
`libexec/` executables.

## Run an extracted bundle

Use an archive built for your operating system and architecture; a Linux archive does not run on
macOS. A release publishes `mesh-linux-x86_64.tar.gz` and `mesh-linux-arm64.tar.gz`, built in
the `manylinux_2_28` image (AlmaLinux 8): they need glibc 2.28 or newer and do not run on musl
(Alpine); and, when its build passed, `mesh-macos-arm64.tar.gz`, which needs macOS 13.5 or newer
(the bundled Node 24 is built for it). Check the archive against the release's `SHA256SUMS`
(and its attestation, [Prebuilt binaries](operations.md#prebuilt-binaries)) before extracting it
into a permanent directory owned by your account:

```sh
sha256sum -c --ignore-missing SHA256SUMS
tar -xzf mesh-linux-x86_64.tar.gz
cd mesh-linux-x86_64
./mesh doctor
./mesh run
```

`run` keeps session-mesh in the foreground; stop it with Ctrl-C. `MESH_CONF_DIR`,
`MESH_CACHE_DIR`, `MESH_RUNTIME_DIR` and `MESH_PORT` select an isolated foreground instance.

To install the user services from that directory instead:

```sh
./mesh install
```

This is a *bundle install* ([Source installs](operations.md#source-installs)): `./mesh install`
runs the bundle's `app/install.sh`, the same installer as a release, and the units run the
bundle's programs from where you extracted it: `mesh-web` on the web port and the PTY host
(pair mode; a bundle has no Python server, so `--pair disable` is refused). Do not delete or move that directory
while a service runs from it. A release install is usually the better choice: it checks the
download itself, keeps the previous release for `--rollback`, and upgrades with `--upgrade`.
Inside an installed release (`~/.local/share/session-mesh/current`), `./mesh install` runs that
release's own `install.sh`.

The installer writes systemd user units on Linux and launchd jobs on macOS, and starts the web
interface on `http://127.0.0.1:7690`; `--tailscale` publishes it on your tailnet. It starts a
stopped PTY host but never restarts a running one, which would end its sessions. Existing state
stays in `~/.config/session-mesh`: the token and the saved sessions are kept. When your account's
services already run another extracted bundle, the installer leaves them as they are unless you
pass `--switch-from-bundle`, and it never deletes the other bundle ([Moving from an extracted
bundle](operations.md#moving-from-an-extracted-bundle)).

The bundle gives agents its own board MCP server and hooks through `MESH_BIN_DIR`, rather than an
opam switch. A newly started agent gets its invocation-specific MCP entry and session credential;
already running agents keep the configuration they had at launch and need to be resumed to get a
new one.

## Build and qualify an archive

The release workflow (`.github/workflows/release.yml`) builds every bundle on its own platform's
runner, the macOS arm64 one included, on every run. To build one by hand, run
on the target platform with curl, tar, Git, npm and the compiled native executables available.
Linux builds also need `patchelf`; macOS builds use the system `otool` to check library dependencies.
The third-party notices also need `opam` with the switch the native
programs were built in (`MESH_OPAM_SWITCH`, else the current switch): dune's link rules name the
opam packages linked into each program, and the build copies each package's licence text from the
switch, or from its source (`opam source`) when the switch has none. These are builder
requirements, not end-user requirements. The script downloads an
official Node archive, which must match the SHA-256 pinned for
that version and platform in `scripts/bundle/node.sha256`: a version without a pin, or an archive
that differs from it, stops the build. To move to another Node version, add its archives' SHA-256
lines there, taken from the release's signed `SHASUMS256.txt.asc`. The build also stops on a component
without a licence text, on a licence text that is a JSON document (a bill of materials), and on a
licence outside the allow-list of `scripts/bundle/licence-policy.mjs`, unless a reviewed exception
there names that component with its reason. A reviewed exception pins the label the component must
carry and the SHA-256 of its licence texts, and its version where one was reviewed; any difference
stops the build. The GCC runtime libraries, whose texts come from the build system's package, are
checked by content instead, and the vendored web libraries by running `tools/check-third-party.mjs`
on `app/`.
Updating Node or the Roster distribution therefore means
reviewing the new texts and updating their pins in `scripts/bundle/licence-policy.mjs`.
`licenses/SOURCE` names `MESH_BUNDLE_SOURCE_URL`, else, in a GitHub Actions run, the repository
being built. Nothing is fetched when an end user starts the extracted bundle.

```sh
bash scripts/build-bundle.sh --output /absolute/artifacts \
  --native-bin /absolute/native/bin
bash scripts/smoke-bundle.sh /absolute/artifacts/mesh-linux-x86_64.tar.gz
```

The native directory must contain the distinct executable images `mesh-runner` and `mesh-client`
built from the intended source revision. The build creates all fifteen legacy aliases after native
library transformations, then records all seventeen native paths in `bundle.json`. The command
`scripts/bootstrap.sh --install-only` installs them into an opam switch, and `opam var bin` names
its directory. Release builds set
`MESH_SQLITE_PREFIX` to a directory dedicated to the pinned SQLite that the Runner image carries
(`scripts/build-sqlite.sh` refuses a non-empty directory it did not create, and never deletes
anything else), and `MESH_GMP_PREFIX` likewise to one dedicated to the pinned, static GMP that
the Runner image carries (`scripts/build-gmp.sh`, for zarith, which its HTTPS client needs);
`scripts/smoke-bundle.sh` checks the canonical pair and all fifteen aliases as executable hardlinks
without invoking them during that check. It then runs the History probe on the extracted `bin/mesh-history`, checks that
`bin/mesh-web` starts and refuses to serve without its static directory or with an invalid port
(`scripts/smoke-web.sh`), and, on Linux, fails if either needs a `libsqlite3` or `libgmp` shared library. On Linux the build copies
the non-system shared libraries they and Node need into `lib/` and rejects unresolved ones; it also
copies the licence of each of those libraries from the package that installed it
(`/usr/share/doc/<package>/copyright` on Debian and Ubuntu, `/usr/share/licenses/<package>/` on
Arch, the licence files the RPM package declares, or those of a package built from the same source
RPM, on AlmaLinux) into `licenses/lib/`, and stops when a copied library has none. On macOS it
copies nothing: every program of the bundle may load system libraries only (`/usr/lib`,
`/System/Library`), and any other library, a Homebrew one included, stops the build. On Debian and Ubuntu it also
copies the texts of `/usr/share/common-licenses/` that a copyright file names instead of including
(the GPL and LGPL packages do this), and records the package's version and the source package
that offers its corresponding source (`PACKAGE`, `SOURCE`); on Arch, the texts of
`/usr/share/licenses/spdx/` for the licences the package's metadata names. Build Linux bundles
against the supported glibc, 2.28: a binary linked on a newer distribution does not run on an older
glibc merely because its other libraries were copied. The release does this with
`scripts/release-build-bundle-linux.sh` in the `manylinux_2_28` image (AlmaLinux 8), then checks
every ELF file with `scripts/release-check-glibc.sh`. That build passes `--skip-compiler-test`,
since bubblewrap cannot run in the container, and runs the demo compiler's test on the extracted
bundle outside it.

The archive includes the TSX compiler's pinned esbuild package and platform binary. Its Linux
sandbox still needs the operating system's bubblewrap, `prlimit` and `timeout`; this package does
not replace that sandbox with an unconfined compiler. That optional compilation path is not
supported on macOS: there the launcher refuses with exit 78, and the build checks only that the
bundled esbuild compiles and that the launcher refuses ([demo-compiler/README.md](../demo-compiler/README.md)). Rendering existing demos and ordinary sessions do not depend on this compiler.

`--roster-dir /absolute/public-roster-distribution` optionally includes a public Roster CLI
distribution, preserving its `scripts` and `schema` closure; the release workflow includes the
public Roster at a fixed commit. The project observation runs each CLI through
`libexec/mesh-roster-roadmap` or `libexec/mesh-roster-pipeline`, which start it with the bundled
Node: the CLIs begin with `#!/usr/bin/env node`, and the bundled Node is not on the `PATH` the PTY
host and its sessions use. The smoke test puts a `node` that always fails first on `PATH`, runs
the wrapper, and checks the Roster data through the native observation API. Only use a distributable public tree; never point
this option at a project's private harness or its credentials. Without it, Roster observation
requires a separately configured CLI, while Sessions and Git observation remain available. This
archive does not install agent CLIs or a harness into user projects.

The smoke test extracts the archive into another path and runs it with a temporary account and no
development opam or Python environment. It checks a real native session, HTTP access and the MCP
protocol. An archive is releasable only after its target platform's smoke test has passed; that is
the rule the release workflow applies before it publishes a platform. The macOS bundle is also
checked file by file (`scripts/release-check-macos.sh bundle`): every Mach-O file must be built for
macOS 13.5 or older and load no library by an absolute path outside `/usr/lib` and
`/System/Library`. The build does not provide Apple notarization or a Developer ID signature.
