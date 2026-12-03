#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# Build the pinned GMP release (scripts/bundle/gmp.sha256) into a static library with a pkg-config
# file, for the release builds of mesh-web.
#   build-gmp.sh <prefix>
# Writes <prefix>/lib/libgmp.a, <prefix>/include/gmp.h and <prefix>/lib/pkgconfig/gmp.pc, and no
# shared library. mesh-web's HTTPS client (tls, x509) links zarith, which links GMP. zarith asks
# pkg-config for GMP's flags when it is built, so with PKG_CONFIG_PATH=<prefix>/lib/pkgconfig it
# compiles against this header and records a link against this directory, where only the static
# library exists: the executable then carries GMP itself, at one version on every platform, and
# needs no libgmp shared library (none is among the libraries a macOS release may link, and Linux
# machines need not have one). scripts/bootstrap.sh does that when MESH_GMP_PREFIX is set.
# The code is generic for the architecture (GMP's configfsf.guess, not the build machine's CPU), so
# that the release runs on every CPU of that architecture, and GMP's own test suite runs before
# anything is installed. Only a C compiler, make, m4, curl and xz (or a tar that reads it) are
# needed. The build is skipped when <prefix> already holds this version, built with the same flags
# and compiler.
# <prefix> must be a directory dedicated to this build: it is created if missing, and an existing
# one is accepted only when it is empty or carries the ownership marker this script writes
# (.mesh-gmp-prefix). Any other non-empty directory (a home, ~/.local, /usr/local) is refused
# untouched. The script only ever replaces the files it installs. A prefix containing whitespace is
# refused (pkg-config flags built from it would be split), and so is an existing one that is not
# readable, writable and searchable (its content could not be judged).
# Concurrent builds into one prefix are not locked: run one at a time per prefix. A CC wrapper
# (ccache, distcc) is recorded in the stamp by its own name and --version, not the real compiler's.
# GMP is under the LGPL-3.0-or-later or the GPL-2.0-or-later (docs/binary-bundles.md, third-party
# components); its licence texts are in scripts/bundle/notices/gmp/.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "usage: build-gmp.sh <prefix>" >&2
  exit 2
fi
if [[ $1 =~ [[:space:]] ]]; then
  echo "build-gmp: the prefix must not contain whitespace (pkg-config would split its flags): $1" >&2
  exit 2
fi
here="$(cd "$(dirname "$0")" && pwd -P)"
pins="$here/bundle/gmp.sha256"
marker_name=.mesh-gmp-prefix
mkdir -p "$1"
prefix="$(cd "$1" && pwd -P)"
if [[ $prefix =~ [[:space:]] ]]; then
  echo "build-gmp: the prefix must not contain whitespace (pkg-config would split its flags): $prefix" >&2
  exit 2
fi
if ! { [ -r "$prefix" ] && [ -w "$prefix" ] && [ -x "$prefix" ]; }; then
  echo "build-gmp: $prefix is not readable, writable and searchable; nothing is touched" >&2
  exit 1
fi
listing="$(ls -A "$prefix")"
if [ ! -f "$prefix/$marker_name" ] && [ -n "$listing" ]; then
  echo "build-gmp: $prefix is not empty and was not created by this script; use a dedicated directory (nothing in it is touched)" >&2
  exit 1
fi
read -r expected url <"$pins"
[[ $expected =~ ^[0-9a-f]{64}$ && $url == https://* && $url == *.tar.xz ]] || { echo "build-gmp: bad pin in $pins" >&2; exit 1; }
archive="${url##*/}"
name="${archive%.tar.xz}"
cc="${CC:-cc}"
# C17: GMP 6.3.0's configure tests are not C23 (the default of GCC 15 and later), which refuses them.
cflags="-O2 -fPIC -std=gnu17"
configure_flags=(--disable-shared --enable-static --disable-cxx --with-pic)
# The stamp names everything that changes the object code: pin, flags, compiler and its version, and
# the macOS deployment target (clang reads it from the environment).
cc_version="$("$cc" --version 2>/dev/null | head -n 1 || true)"
stamp="$expected $cflags ${configure_flags[*]} $cc [$cc_version] target=${MACOSX_DEPLOYMENT_TARGET:-}"
if [ -f "$prefix/stamp" ] && [ "$(cat "$prefix/stamp")" = "$stamp" ] && [ -f "$prefix/lib/libgmp.a" ]; then
  echo "build-gmp: $name already built in $prefix"
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -r -f -- "$work"' EXIT
curl --proto '=https' --proto-redir '=https' -fsSL -o "$work/$archive" "$url"
if command -v sha256sum >/dev/null; then
  actual="$(sha256sum "$work/$archive" | cut -d' ' -f1)"
else
  actual="$(shasum -a 256 "$work/$archive" | cut -d' ' -f1)"
fi
[ "$actual" = "$expected" ] || { echo "build-gmp: $archive does not match its pinned SHA-256" >&2; exit 1; }
# xz where it exists (Alpine, AlmaLinux); macOS has no xz command, but its tar reads the format.
if command -v xz >/dev/null; then xz -dc "$work/$archive" | tar -xf - -C "$work"; else tar -xJf "$work/$archive" -C "$work"; fi
src="$work/$name"
[ -f "$src/configure" ] && [ -f "$src/configfsf.guess" ] || { echo "build-gmp: $archive holds no $name/configure" >&2; exit 1; }

# configfsf.guess names the architecture alone (x86_64-pc-linux-gnu, aarch64-apple-darwin...), where
# GMP's config.guess would name the build machine's CPU and select code that other CPUs lack.
build="$(cd "$src" && sh ./configfsf.guess)"
jobs="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)"
# Into a staging directory first: the prefix keeps its previous files until the tests have passed.
(cd "$src" && CC="$cc" CFLAGS="$cflags" ./configure --build="$build" --prefix="$work/install" "${configure_flags[@]}" >"$work/configure.log" 2>&1) \
  || { tail -n 40 "$work/configure.log" >&2; echo "build-gmp: configure failed" >&2; exit 1; }
make -C "$src" -j"$jobs" >"$work/make.log" 2>&1 || { tail -n 40 "$work/make.log" >&2; echo "build-gmp: make failed" >&2; exit 1; }
make -C "$src" -j"$jobs" check >"$work/check.log" 2>&1 || { tail -n 60 "$work/check.log" >&2; echo "build-gmp: GMP's tests failed" >&2; exit 1; }
make -C "$src" install >"$work/install.log" 2>&1 || { tail -n 40 "$work/install.log" >&2; echo "build-gmp: make install failed" >&2; exit 1; }
[ -f "$work/install/lib/libgmp.a" ] && [ -f "$work/install/include/gmp.h" ] \
  || { echo "build-gmp: the build installed no lib/libgmp.a and include/gmp.h" >&2; exit 1; }
if find "$work/install/lib" -name 'libgmp*.so*' -o -name 'libgmp*.dylib' | grep -q .; then
  echo "build-gmp: the build installed a shared library" >&2
  exit 1
fi

version="$(sed -n 's/^Version: *//p' "$work/install/lib/pkgconfig/gmp.pc")"
mkdir -p "$prefix/lib/pkgconfig" "$prefix/include"
: >"$prefix/$marker_name"
rm -f -- "$prefix/stamp" "$prefix/lib/libgmp.a" "$prefix/include/gmp.h" "$prefix/lib/pkgconfig/gmp.pc"
cp "$work/install/lib/libgmp.a" "$prefix/lib/libgmp.a"
cp "$work/install/include/gmp.h" "$prefix/include/gmp.h"
cat >"$prefix/lib/pkgconfig/gmp.pc" <<PC
prefix=$prefix
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: GNU MP
Description: GMP $version (pinned, static)
Version: $version
Libs: -L\${libdir} -lgmp
Cflags: -I\${includedir}
PC
printf '%s' "$stamp" >"$prefix/stamp"
echo "build-gmp: GMP $version built in $prefix"
