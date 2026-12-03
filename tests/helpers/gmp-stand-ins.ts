// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Stand-ins for what scripts/build-gmp.sh runs after the download (xz, configure, make), so that the
// script and the release scripts that call it run without the network or a compilation. `xz -dc`
// writes a fake gmp-6.3.0/ beside the archive (and an empty tar archive for the tar that reads its
// output), whose configure records its arguments and its
// --prefix; `make` records its arguments in $MAKE_CALLS, fails the target named by $FAKE_MAKE_FAIL,
// and `make install` writes what GMP installs (libgmp.a, gmp.h, gmp.pc) under that prefix, plus a
// shared library when $FAKE_GMP_SHARED is set. curl and sha256sum are the caller's.
import fs from 'node:fs';
import path from 'node:path';

export const GMP_PIN = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'scripts', 'bundle', 'gmp.sha256'), 'utf8').split(' ')[0] ?? '';

function executable(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text, {mode: 0o700});
}

// Writes xz and make into `bin` (cc, curl and sha256sum are left to the caller).
export function gmpStandIns(bin: string): void {
  executable(path.join(bin, 'xz'), `#!/bin/sh
archive="$2"
src="$(dirname "$archive")/gmp-6.3.0"
mkdir -p "$src"
printf '#!/bin/sh\\necho x86_64-pc-linux-gnu\\n' > "$src/configfsf.guess"
cat > "$src/configure" <<'CONFIGURE'
#!/bin/sh
printf 'configure %s\\n' "$*" >> "\${MAKE_CALLS:-/dev/null}"
for argument in "$@"; do case "$argument" in --prefix=*) printf '%s' "\${argument#--prefix=}" > .prefix ;; esac; done
CONFIGURE
chmod +x "$src/configure"
# An empty tar archive on stdout, for the tar that reads it.
head -c 10240 /dev/zero
`);
  executable(path.join(bin, 'make'), `#!/bin/sh
printf 'make %s\\n' "$*" >> "\${MAKE_CALLS:-/dev/null}"
dir=.
target=all
while [ "$#" -gt 0 ]; do
  case "$1" in -C) dir="$2"; shift ;; -j*) ;; *) target="$1" ;; esac
  shift
done
[ "$target" != "\${FAKE_MAKE_FAIL:-}" ] || { echo "fake make: $target failed"; exit 2; }
if [ "$target" = install ]; then
  prefix="$(cat "$dir/.prefix")"
  mkdir -p "$prefix/lib/pkgconfig" "$prefix/include"
  : > "$prefix/lib/libgmp.a"
  : > "$prefix/include/gmp.h"
  printf 'Name: GNU MP\\nVersion: 6.3.0\\nLibs: -L\${libdir} -lgmp\\n' > "$prefix/lib/pkgconfig/gmp.pc"
  [ -z "\${FAKE_GMP_SHARED:-}" ] || : > "$prefix/lib/libgmp.so.10"
fi
`);
}
