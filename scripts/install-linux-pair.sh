# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# shellcheck shell=bash disable=SC2034,SC2153,SC2154 # shares its variables with scripts/install-linux.sh and install.sh
# session-mesh installer, Linux: the pair mode, mesh-web in front of server.py. Sourced by
# scripts/install-linux.sh; never run on its own.
#
# Two modes, never both running:
#   standalone  session-mesh.service runs server.py on the web port (the default).
#   pair        session-mesh-front.service runs mesh-web on the web port, and
#               session-mesh-backend.service runs server.py behind it (MESH_FRONT=1,
#               MESH_FRONT_OWNS_STATE=1) on its socket <runtime dir>/session-mesh/web-<port>.sock.
#               mesh-web is then the only owner of the session-request store.
# The mode is the presence of the pair's unit files: only `install.sh --pair enable` writes them,
# `--pair disable` and --uninstall remove them. Any other run of the installer (a first install, a
# rerun, --upgrade, --rollback) keeps the mode it finds. session-mesh.service stays written in pair
# mode, disabled: it is the unit `--pair disable` starts again.
#
# A switch stops the units of the mode it leaves (mesh-web first: on SIGTERM it cancels the
# running session actions within 10 s), checks that no process holds the store's lock any more,
# then starts the other mode and checks that it answers; when it does not, the mode it left is
# started again.

BACKEND_UNIT=session-mesh-backend.service
FRONT_UNIT=session-mesh-front.service

# PAIR_NOW: 1 when the pair is installed. PAIR_TARGET: the mode this run leaves the account in.
PAIR_NOW=0
for _unit in "$BACKEND_UNIT" "$FRONT_UNIT"; do
  if [[ -e $UNIT_DIR/$_unit || -L $UNIT_DIR/$_unit ]]; then PAIR_NOW=1; fi
done
unset _unit
case $PAIR_ACTION in
  enable) PAIR_TARGET=1 ;;
  disable) PAIR_TARGET=0 ;;
  *) PAIR_TARGET=$PAIR_NOW ;;
esac
pair_mode_name() { if (($1)); then echo "pair mode (mesh-web in front of server.py)"; else echo "standalone mode (server.py alone)"; fi; }

# --pair status: the mode and the state of each unit; nothing is changed.
pair_status() {
  local name shown state
  echo "session-mesh runs in $(pair_mode_name "$PAIR_NOW")."
  for name in "$UNIT" "$BACKEND_UNIT" "$FRONT_UNIT" "$PTY_UNIT"; do
    shown=$(systemctl --user show "$name" -p ActiveState 2>/dev/null) || user_session_refusal "systemctl --user show"
    state=${shown#*ActiveState=} && state=${state%%[!a-z-]*}
    if [[ -e $UNIT_DIR/$name || -L $UNIT_DIR/$name ]]; then echo "  $name: ${state:-unknown}"; else echo "  $name: not installed"; fi
  done
  if ((PAIR_NOW)); then
    echo "Back to standalone: ${INSTALL_COMMAND_HINT:-./install.sh} --pair disable"
  else
    echo "To run mesh-web in front of server.py: ${INSTALL_COMMAND_HINT:-./install.sh} --pair enable"
  fi
  exit 0
}

# The pair's units must be the installer's own: regular files, no drop-in.
check_pair_units() {
  local name
  for name in "$BACKEND_UNIT" "$FRONT_UNIT"; do
    [[ -e $UNIT_DIR/$name || -L $UNIT_DIR/$name ]] || continue
    observe_unit "$name" "$name"
    [[ -f $UNIT_DIR/$name && ! -L $UNIT_DIR/$name && $fragment == "$UNIT_DIR/$name" && -z $dropins && ! -e $UNIT_DIR/$name.d ]] \
      || refuse "$UNIT_DIR/$name is not the unit this installer writes (its own regular file, no drop-in): the installer does not change it; remove it or its drop-in, run systemctl --user daemon-reload, then rerun. Nothing was changed"
  done
}

# Pair mode only: a drop-in of session-mesh.service that sets the command or the environment would
# not apply to the pair's units, which would start on another port or configuration.
check_pair_dropins() {
  local found
  ((PAIR_TARGET)) || return 0
  found=$(overriding_dropin "$UNIT" "$WEB_DROPINS") || return 0
  refuse "${found%%$'\n'*}, a drop-in of $UNIT, sets the command or the environment of the web server: the pair's units ($BACKEND_UNIT, $FRONT_UNIT) would not get it. Move it aside, run systemctl --user daemon-reload, then rerun; nothing was changed"
}

# FRONT: the mesh-web the front unit runs, checked before any change. A bundle's (and a bundle
# release's) is its bin/mesh-web wrapper, which runs libexec/mesh-web with the bundle's
# environment; a release of native programs holds it in bin/; a source install takes the opam
# switch's, else mesh-web on PATH.
FRONT=''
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
  [[ -n $program ]] || refuse "pair mode needs mesh-web, which ${RUN_ROOT:-${MESH_RELEASE_TAG:-this checkout}} does not provide (a bundle's bin/mesh-web and libexec/mesh-web, a release's bin/mesh-web, or for a source install mesh-web in the opam switch, built by bash scripts/bootstrap.sh --install-only, or on PATH); nothing was changed"
  [[ $program == /* && ! $program =~ [[:cntrl:]] ]] || refuse "mesh-web must be an absolute literal path"
  systemd_safe_path "$program" || unsupported_path mesh-web
  FRONT=$program
}

# --rollback in pair mode: the release it goes back to must provide mesh-web.
pair_check_release() {
  ((PAIR_TARGET)) || return 0
  [[ -x $RELEASES/$1/bin/mesh-web ]] \
    || refuse "this account runs in pair mode and release $1 has no mesh-web: go back to standalone first ($CURRENT/install.sh --pair disable), then rerun; nothing was changed"
}

# The pair's unit files, rendered (pair mode) after their content before, for roll_back_web.
BACKEND_UNIT_BEFORE='' FRONT_UNIT_BEFORE=''
pair_write_units() {
  ((PAIR_TARGET)) || return 0
  BACKEND_UNIT_BEFORE=$(cat "$UNIT_DIR/$BACKEND_UNIT" 2>/dev/null || true)
  FRONT_UNIT_BEFORE=$(cat "$UNIT_DIR/$FRONT_UNIT" 2>/dev/null || true)
  rm -f -- "$UNIT_DIR/$BACKEND_UNIT" "$UNIT_DIR/$FRONT_UNIT"
  render_unit "$HERE/systemd/$BACKEND_UNIT.in" > "$UNIT_DIR/$BACKEND_UNIT"
  render_unit "$HERE/systemd/$FRONT_UNIT.in" > "$UNIT_DIR/$FRONT_UNIT"
}
pair_restore_units() {
  [[ -z $BACKEND_UNIT_BEFORE ]] || printf '%s\n' "$BACKEND_UNIT_BEFORE" > "$UNIT_DIR/$BACKEND_UNIT"
  [[ -z $FRONT_UNIT_BEFORE ]] || printf '%s\n' "$FRONT_UNIT_BEFORE" > "$UNIT_DIR/$FRONT_UNIT"
}

# The units started at login: the pair's or session-mesh.service, with the PTY host's.
pair_enable_units() {
  if ((PAIR_TARGET)); then
    systemctl --user disable "$UNIT" >/dev/null 2>&1 || true
    systemctl --user enable "$PTY_UNIT" "$BACKEND_UNIT" "$FRONT_UNIT" >/dev/null
  else
    systemctl --user enable "$PTY_UNIT" "$UNIT" >/dev/null
  fi
}

# Standalone mode: the pair's units go, once nothing of the pair runs.
pair_remove_units() {
  ((PAIR_TARGET == 0)) || return 0
  pair_present || return 0
  systemctl --user disable "$FRONT_UNIT" "$BACKEND_UNIT" >/dev/null 2>&1 || true
  rm -f -- "$UNIT_DIR/$FRONT_UNIT" "$UNIT_DIR/$BACKEND_UNIT"
  systemctl --user daemon-reload
}

pair_present() { [[ -e $UNIT_DIR/$BACKEND_UNIT || -e $UNIT_DIR/$FRONT_UNIT ]]; }

# Stops the pair, mesh-web first, and waits for the store's lock.
pair_stop() {
  systemctl --user stop "$FRONT_UNIT" || true
  systemctl --user stop "$BACKEND_UNIT" || true
  store_lock_free "$HOME/.config/session-mesh"
}

# Starts the web server of PAIR_TARGET's mode (restart_web): the other mode stopped first, the
# store's lock free, then the backend before mesh-web. Status 1 when the lock is still held.
pair_restart() {
  if ((PAIR_TARGET)); then
    systemctl --user stop "$UNIT" || true
    pair_stop || return 1
    systemctl --user start "$BACKEND_UNIT" || true
    systemctl --user start "$FRONT_UNIT" || true
  else
    pair_stop || return 1
    systemctl --user restart "$UNIT" || true
  fi
}

# A switch whose new mode does not answer: the mode it left is started again, then the run is
# refused. Nothing to do when this run does not switch.
pair_switch_failed() {
  local wanted before
  ((PAIR_TARGET != PAIR_NOW)) || return 0
  wanted=$(pair_mode_name "$PAIR_TARGET") before=$(pair_mode_name "$PAIR_NOW")
  warn "the web server does not answer on 127.0.0.1:$PORT in $wanted: going back to $before"
  PAIR_TARGET=$PAIR_NOW
  pair_enable_units
  if ! restart_web; then
    systemctl --user status "$UNIT" "$BACKEND_UNIT" "$FRONT_UNIT" --no-pager || true
    refuse "$wanted did not answer on 127.0.0.1:$PORT, and neither does $before after going back (logs: journalctl --user -u $UNIT -u $BACKEND_UNIT -u $FRONT_UNIT)"
  fi
  pair_remove_units
  refuse "$wanted was not kept: it did not answer on 127.0.0.1:$PORT, and $before runs again (logs: journalctl --user -u $BACKEND_UNIT -u $FRONT_UNIT)"
}

# After the web server answers.
pair_report() {
  if ((PAIR_TARGET)); then
    echo "pair mode: mesh-web ($FRONT_UNIT) on 127.0.0.1:$PORT, server.py ($BACKEND_UNIT) behind it; back to standalone: $1 --pair disable"
  elif ((PAIR_NOW)); then
    echo "standalone mode: server.py ($UNIT) on 127.0.0.1:$PORT; the pair's units are removed"
  fi
}
