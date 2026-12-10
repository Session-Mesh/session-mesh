# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# shellcheck shell=bash disable=SC2034 # SERVE and SERVED_HOST are read by the sourcing installer
# session-mesh installer, the parts shared by Linux and macOS: port numbers, the health check, the
# tailnet publication and native command links. Sourced by install.sh after step, warn and
# refuse; never run on its own. PORT and ACCOUNT are set by the platform part before these
# functions run; HERE, APP_ROOT, RUN_ROOT, BUNDLE_DIR, RELEASES, CURRENT and MESH_RELEASE_TAG by
# install.sh. Written for bash 3.2.

# 1-65535 without a leading zero (bash arithmetic would read one as octal). The digits are
# listed: under a UTF-8 locale [0-9] and [[:digit:]] may also match other scripts' digits.
port_number() {
  case $1 in ''|0*|*[!0123456789]*) return 1 ;; esac
  ((${#1} <= 5 && 10#$1 <= 65535))
}

# Removes JSON whitespace outside strings only; whitespace inside a string is kept, so such a
# string can never match the "ours" pattern below. Prints nothing for an oversized input.
json_compact() {
  local raw=$1 out='' char in_string=0 escaped=0 i
  ((${#raw} <= 4096)) || return 0
  for ((i = 0; i < ${#raw}; i++)); do
    char=${raw:i:1}
    if ((in_string)); then
      if ((escaped)); then escaped=0
      elif [[ $char == "\\" ]]; then escaped=1
      elif [[ $char == '"' ]]; then in_string=0
      fi
    elif [[ $char == '"' ]]; then in_string=1
    elif [[ $char == [[:space:]] ]]; then continue
    fi
    out+=$char
  done
  printf '%s' "$out"
}

# Reads this node's tailscale serve configuration into SERVE: "empty", "ours" (exactly the HTTPS
# root proxied to this service; host in SERVED_HOST), "unreadable" (status command failed, or
# printed nothing or null: tailscaled stopped, for example) or "foreign" (anything else).
# Only "empty" and "ours" are ever acted on.
SERVE=foreign
SERVED_HOST=
read_serve_state() {
  local raw compact ours
  SERVE=unreadable SERVED_HOST=
  raw=$(tailscale serve status --json) || return 0
  compact=$(json_compact "$raw")
  [[ -n $compact && $compact != null ]] || return 0
  SERVE=foreign
  ours='^\{"TCP":\{"443":\{"HTTPS":true\}\},"Web":\{"([A-Za-z0-9.-]+):443":\{"Handlers":\{"/":\{"Proxy":"http://127\.0\.0\.1:'"$PORT"'"\}\}\}\}\}$'
  if [[ $compact == '{}' ]]; then SERVE=empty
  elif [[ $compact =~ $ours ]]; then SERVE=ours SERVED_HOST=${BASH_REMATCH[1]}
  fi
}
serve_refusal() {
  case $SERVE in
    unreadable) refuse "tailscale serve status is unreadable (is tailscaled running?); $1 (inspect: tailscale serve status)" ;;
    foreign) refuse "tailscale serve $2 something else on this node; $1 (inspect: tailscale serve status)" ;;
  esac
}

# --uninstall: removes this service's publication only, never another one.
remove_serve_publication() {
  read_serve_state
  case $SERVE in
    ours)
      tailscale serve --https=443 off
      echo "Removed this service's tailscale serve publication (HTTPS root of this node)."
      ;;
    empty) ;;
    unreadable) warn "tailscale serve status is unreadable (is tailscaled running?): left untouched" ;;
    *) warn "tailscale serve publishes something other than this service: left untouched" ;;
  esac
}

# --noproxy: a proxy set in the environment (http_proxy) must not answer for the loopback service.
health() { curl --noproxy '*' -fs -o /dev/null "http://127.0.0.1:$PORT/login"; }
# The backend constructs its socket name from the numeric port, not its spelling.
backend_socket_path() { printf '%s/session-mesh/web-%s.sock' "$1" "$((10#$PORT))"; }
# The backend's restricted socket need only answer HTTP; its root may return
# 404. Transport errors still mean that the backend is not ready.
backend_health() { curl --noproxy '*' -s -o /dev/null --max-time "${2:-2}" --unix-socket "$1" http://localhost/; }
# Pair mode (scripts/install-linux-pair.sh, scripts/install-macos-pair.sh). FRONT: the mesh-web
# the front service runs, checked before any change. A bundle's (and a bundle
# release's) is its bin/mesh-web wrapper, which runs libexec/mesh-web with the bundle's
# environment; a release of native programs holds it in bin/; a source install takes the opam
# switch's, else mesh-web on PATH.
FRONT=''
# PAIR_DEFAULT=1: this run installs the pair only because it runs without --pair: a first install,
# or (PAIR_MIGRATE=1) a rerun or an upgrade of a standalone install, which moves to the pair with the
# same port, configuration directory and data. When the pair cannot run there, pair_default_off
# installs or keeps standalone mode instead, with a warning. PAIR_FELL_BACK=1 once such a pair did
# not answer and standalone mode runs instead.
# PAIR_NOT_KEPT: the refusal that ends a run whose default pair, and standalone mode after it, did
# not answer, when there is no earlier installation to go back to (no_go_back).
PAIR_DEFAULT=0 PAIR_MIGRATE=0 PAIR_FELL_BACK=0 PAIR_NOT_KEPT=''
no_go_back() {
  if [[ -n $PAIR_NOT_KEPT ]]; then refuse "$PAIR_NOT_KEPT"; fi
  refuse "the web server did not answer on 127.0.0.1:$PORT, and no earlier release can be restored"
}
# NO_PYTHON=1: this bundle has no Python server. Agent-form installs run mesh-web in pair mode;
# a macOS daemon-form install can run mesh-web in its standalone web job. On Linux, the disabled
# standalone service retains its installer-owned server.py command for mode and rollback checks.
NO_PYTHON=0
no_python_refusal() {
  refuse "$1: ${RUN_ROOT:-this installation} has no Python server (standalone mode), only mesh-web (pair mode). Run pair mode (${INSTALL_COMMAND_HINT:-./install.sh} --pair enable), or go back to a release that has one (--rollback); nothing was changed"
}
# Standalone mode, before any change: it needs a Python server.
check_standalone_python() {
  ((PAIR_TARGET || NO_PYTHON == 0)) || { [[ ${FORM:-} == daemon ]] || no_python_refusal "standalone mode runs server.py"; }
}
pair_default_off() {
  ((NO_PYTHON == 0)) || no_python_refusal "$1"
  if ((PAIR_MIGRATE)); then
    warn "$1: this install keeps standalone mode (server.py alone) instead of moving to pair mode; once that is fixed, switch with: ${INSTALL_COMMAND_HINT:-./install.sh} --pair enable"
  else
    warn "$1: this first install runs standalone mode (server.py alone); once that is fixed, switch with: ${INSTALL_COMMAND_HINT:-./install.sh} --pair enable"
  fi
  PAIR_TARGET=0 PAIR_DEFAULT=0 PAIR_MIGRATE=0
}
find_front() {
  local program='' switch_bin
  if [[ -n $RUN_ROOT ]]; then
    if [[ -x $BUNDLE_DIR/bin/mesh-web && -x $BUNDLE_DIR/libexec/mesh-web ]]; then program=$RUN_ROOT/bin/mesh-web; fi
  elif [[ -n $MESH_RELEASE_TAG ]]; then
    [[ ! -x $RELEASES/$MESH_RELEASE_TAG/bin/mesh-web ]] || program=$CURRENT/bin/mesh-web
  else
    if [[ -n $OPAM_SWITCH ]] && command -v opam >/dev/null; then
      switch_bin=$(opam var --switch="$OPAM_SWITCH" bin 2>/dev/null || true)
      [[ -z $switch_bin || ! -x $switch_bin/mesh-web ]] || program=$switch_bin/mesh-web
    fi
    [[ -n $program ]] || program=$(command -v mesh-web || true)
    if [[ -n $program ]]; then
      program=$(readlink -f -- "$program") && [[ -f $program && -x $program ]] || program=''
    fi
  fi
  if [[ -z $program ]] && ((PAIR_DEFAULT)); then
    pair_default_off "pair mode needs mesh-web, which ${RUN_ROOT:-${MESH_RELEASE_TAG:-this checkout}} does not provide"
    return 0
  fi
  [[ -n $program ]] || refuse "pair mode needs mesh-web, which ${RUN_ROOT:-${MESH_RELEASE_TAG:-this checkout}} does not provide (a bundle's bin/mesh-web and libexec/mesh-web, a release's bin/mesh-web, or for a source install mesh-web in the opam switch, built by bash scripts/bootstrap.sh --install-only, or on PATH); nothing was changed"
  [[ $program == /* && ! $program =~ [[:cntrl:]] ]] || refuse "mesh-web must be an absolute literal path"
  FRONT=$program
}

# --upgrade --to an older release, in pair mode: refused in the first stage, before the older
# release's installer runs. An installer older than the pair mode does not know the pair's units:
# it would start session-mesh.service and leave them enabled beside it.
pair_check_downgrade() {
  local from
  ((PAIR_NOW)) && [[ -n $UPGRADE_TO ]] || return 0
  from=$(link_tag "$CURRENT")
  [[ -n $from ]] && version_older "$UPGRADE_TO" "$from" || return 0
  refuse "this account runs in pair mode, and $UPGRADE_TO is older than the installed $from: go back to standalone first ($CURRENT/install.sh --pair disable), then rerun; nothing was changed"
}

# --rollback in pair mode: the release it goes back to must provide mesh-web.
pair_check_release() {
  local legacy_backend
  ((PAIR_TARGET)) || return 0
  [[ -x $RELEASES/$1/bin/mesh-web ]] \
    || refuse "this account runs in pair mode and release $1 has no mesh-web: go back to standalone first ($CURRENT/install.sh --pair disable), then rerun; nothing was changed"
  legacy_backend=$RELEASES/$1/app/systemd/session-mesh-backend.service.in
  if [[ -f $legacy_backend && ! -L $legacy_backend ]]; then
    refuse "release $1 uses the legacy pair backend, which this installer removes; switch to standalone first ($CURRENT/install.sh --pair disable), then rerun --rollback; nothing was changed"
  fi
}

# 0 once no process holds the lock of the session-request store in configuration directory $1
# (MESH_CONF_DIR when the installer's environment sets it, as a service manager environment that
# sets it gives it to the services; else the default, ~/.config/session-mesh).
# server.py and mesh-web take a non-blocking flock on it while they own the store; the probe takes
# and drops the same flock: with flock(1) (util-linux) when it is there, else with perl (macOS has
# it, not flock(1)), else with a Python. A lock file that does not exist is free, and the probe never
# creates it. Waits up to 15 s (a stopping mesh-web may take 10 s).
lock_probe() {
  local python=${PYTHON:-}
  if [[ ! -L $1 ]] && command -v flock >/dev/null; then
    flock -n -x "$1" true 2>/dev/null
  elif command -v perl >/dev/null; then
    perl -e 'use Fcntl qw(:flock O_RDONLY O_NOFOLLOW); sysopen(my $f, $ARGV[0], O_RDONLY | O_NOFOLLOW) or exit 1; flock($f, LOCK_EX | LOCK_NB) or exit 1' "$1" 2>/dev/null
  else
    if [[ -z $python ]]; then
      if [[ -x $CURRENT/bin/mesh-python ]]; then python=$CURRENT/bin/mesh-python; else python=$(command -v python3 || true); fi
    fi
    [[ -n $python ]] && "$python" -c 'import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)' "$1" 2>/dev/null
  fi
}
store_lock_free() {
  local lock=$1/session-requests.sqlite3.lock
  for _ in $(seq 30); do
    [[ -e $lock || -L $lock ]] || return 0
    if lock_probe "$lock"; then
      return 0
    fi
    sleep 0.5
  done
  warn "$lock, the lock of the session-request store, is still held by another process (or cannot be checked): no web server was started on the store. Find the process with: fuser -v '$lock' (Linux) or lsof '$lock' (macOS), stop it, then rerun"
  return 1
}

# The only sudo: asked on the terminal first; without a terminal or a yes, refuse and name it.
grant_operator() {
  local command="sudo tailscale set --operator=$ACCOUNT" answer=''
  [[ -t 0 ]] || refuse "tailscale needs operator rights; run '$command' yourself, then rerun with --tailscale (the service already runs on 127.0.0.1:$PORT)"
  printf 'tailscale refuses without operator rights. Run "%s" now? [y/N] ' "$command"
  read -r answer || true
  # [y/N]: y or yes in any case, surrounding blanks ignored, nothing else (bash 3.2: no ${var,,}).
  answer=${answer#"${answer%%[![:space:]]*}"}
  answer=${answer%"${answer##*[![:space:]]}"}
  case $answer in [yY] | [yY][eE][sS]) ;; *) refuse "not published; the service runs on 127.0.0.1:$PORT" ;; esac
  sudo tailscale set --operator="$ACCOUNT"
}

publish_tailscale() {
  local serve_error
  read_serve_state
  serve_refusal "nothing was published" "now publishes"
  if [[ $SERVE == empty ]]; then
    serve_error=$(mktemp "${TMPDIR:-/tmp}/mesh-serve.XXXXXXXX")
    # The path is written into the trap now: on an exit from a function below, the bash 3.2 of macOS
    # runs the trap after this function's locals are gone.
    # shellcheck disable=SC2064 # expanded now, on purpose
    trap "rm -f -- $(printf %q "$serve_error")" EXIT
    # stderr goes to the terminal as it is written (tailscale may print a URL and wait) and to a
    # file, to recognise a missing operator right afterwards.
    if ! { tailscale serve --bg "$PORT" 2>&1 >&3 | tee "$serve_error" >&2; } 3>&1; then
      grep -qi "access denied\|operator" "$serve_error" || refuse "tailscale serve failed (its output is above); the service runs on 127.0.0.1:$PORT"
      grant_operator
      tailscale serve --bg "$PORT"
    fi
    rm -f -- "$serve_error"
    trap - EXIT
    read_serve_state
  fi
  [[ $SERVE == ours ]] || refuse "tailscale serve does not show the expected publication"
}

# What a native command in ~/.local/bin links to: the native program of the bundle the services run
# (RUN_ROOT: an extracted bundle, or current/ for a bundle release, so an upgrade from a release
# with a Python wrapper upgrades to the native executable); current/bin's for a
# release of native programs; for a source install, the native program scripts/bootstrap.sh
# installs in the opam switch $2 (else the current one), as for mesh-board-mcp. Nothing when that
# switch lacks it.
native_command_program() {
  local name=$1 switch=${2:-} switch_bin
  if [[ -n $RUN_ROOT ]]; then printf '%s' "$RUN_ROOT/bin/$name"; return 0; fi
  if [[ -n $MESH_RELEASE_TAG ]]; then printf '%s' "$CURRENT/bin/$name"; return 0; fi
  command -v opam >/dev/null || return 0
  [[ -n $switch ]] || switch=$(opam switch show 2>/dev/null || true)
  [[ -n $switch ]] || return 0
  switch_bin=$(opam var --switch="$switch" bin 2>/dev/null || true)
  [[ -n $switch_bin && -f $switch_bin/$name && -x $switch_bin/$name ]] || return 0
  printf '%s' "$switch_bin/$name"
}

# 0 when $2 is a symbolic link that names command $1 of session-mesh, the only thing the
# installer ever replaces at that path: its target is $3 (the program about to be linked), or
# D/bin/<command> where D is this install (the code, the bundle, current/, current/app, a
# release under releases/) or another install: a code directory (server.py and install.sh), an
# extracted bundle (env.sh and libexec/mesh-ptyhost) or an opam switch where opam installed the
# session_mesh package (.opam-switch/install/session_mesh.install). A directory that merely holds
# programs of the same names is not one. A file, a directory or any other link is the user's own.
native_command_link_ours() {
  local name=$1 target root known
  [[ -L $2 ]] || return 1
  target=$(readlink -- "$2") || return 1
  if [[ -n ${3:-} && $target == "$3" ]]; then return 0; fi
  [[ $target == /*/bin/$name && $target != */../* && $target != */./* ]] || return 1
  root=${target%/bin/$name}
  for known in "${HERE:-}" "${APP_ROOT:-}" "${RUN_ROOT:-}" "${BUNDLE_DIR:-}" "$CURRENT" "$CURRENT/app"; do
    if [[ -n $known && $root == "$known" ]]; then return 0; fi
  done
  if [[ $root == "$RELEASES"/* ]]; then return 0; fi
  if [[ -f $root/server.py && -f $root/install.sh ]]; then return 0; fi
  if [[ -f $root/env.sh && -f $root/libexec/mesh-ptyhost ]]; then return 0; fi
  [[ -f $root/.opam-switch/install/session_mesh.install ]]
}

# Points $2/$1 at program $3. Whatever else is at that path is the user's own: it is
# left as it is, and the warning says where the program is.
place_native_command() {
  local name=$1 link=$2/$1
  if [[ -e $link || -L $link ]] && ! native_command_link_ours "$name" "$link" "$3"; then
    warn "$link was not made by this installer: it is left as it is. The $name of this install is $3; to use it, remove $link yourself, then: ln -s '$3' '$link'"
    return 0
  fi
  ln -sfn "$3" "$link"
}

# Links command $1 in directory $2 to native_command_program, opam switch $3. When there is none,
# a link of session-mesh that no longer resolves (to the Python command a checkout no longer has)
# is removed; any other thing at that path, a working command included, is left. The warning
# names the missing program and how to build it.
link_native_command() {
  local name=$1 link=$2/$1 program switch='' build='bash scripts/bootstrap.sh --install-only'
  program=$(native_command_program "$name" "${3:-}")
  if [[ -n $program ]]; then place_native_command "$name" "$2" "$program"; return 0; fi
  if [[ ! -e $link ]] && native_command_link_ours "$name" "$link"; then rm -f -- "$link"; fi
  [[ -z ${3:-} ]] || { switch=" '$3'"; build="MESH_OPAM_SWITCH='$3' $build"; }
  if [[ -e $link || -L $link ]]; then
    warn "the native program $name is missing from the opam switch$switch: $link is left as it is. Build the program with $build, then rerun with MESH_OPAM_SWITCH set to that switch"
    return 0
  fi
  warn "$name is not installed: the native program $name is missing from the opam switch$switch. Build it with $build, then rerun with MESH_OPAM_SWITCH set to that switch"
}

# After --rollback: an existing $2/$1 follows the release current/ now names. A
# release holds the command as bin/$name (the native program, or a 0.1.x bundle's
# wrapper); a 0.1.x release of native programs had only the Python command app/bin/$name.
relink_native_command() {
  local name=$1 link=$2/$1 program=$CURRENT/bin/$1
  [[ -e $link || -L $link ]] || return 0
  [[ -f $program && -x $program ]] || program=$CURRENT/app/bin/$name
  if [[ ! -f $program ]]; then
    warn "the release restored holds no $name: $link is left as it is"
    return 0
  fi
  place_native_command "$name" "$2" "$program"
}

# A source install: the agents' state hook is the checkout's bin/mesh-event when it is there, else the
# native mesh-event in the opam switch whose bin directory is $1 (where the web server looks next,
# ocaml/launch/launch_install.ml). With neither, the sessions report no agent state: say how to build it.
event_hook_warning() {
  local switch_bin=${1:-}
  [[ -z $RUN_ROOT$MESH_RELEASE_TAG ]] || return 0
  if [[ -f $HERE/bin/mesh-event && -x $HERE/bin/mesh-event ]]; then return 0; fi
  [[ -n $switch_bin && -f $switch_bin/mesh-event && -x $switch_bin/mesh-event ]] \
    || warn "mesh-event is in neither $HERE/bin nor an opam switch: the agents' state hook (working, waiting, done) cannot run. Build it with bash scripts/bootstrap.sh --install-only, then rerun with MESH_OPAM_SWITCH set"
}
