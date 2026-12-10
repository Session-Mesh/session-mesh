# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# shellcheck shell=bash disable=SC2034,SC2153,SC2154 # shares its variables with scripts/install-linux.sh and install.sh
# session-mesh installer, Linux: the pair mode, mesh-web on the web port. Sourced by
# scripts/install-linux.sh; never run on its own.
#
# Two modes, never both running:
#   standalone  session-mesh.service runs server.py on the web port.
#   pair        session-mesh-web.service runs mesh-web on the web port (the default of a first install),
#               alone: it answers every route and owns the session-request store, so no Python server
#               runs. An earlier installer also wrote session-mesh-backend.service (server.py behind
#               mesh-web, MESH_FRONT=1): every run that leaves the pair installed stops, disables and
#               removes it. A unit file of it put back by a rollback (roll_back_web) is started again.
# The mode is the presence of the pair's unit files. Every run without --pair that installs (a
# first install, a rerun, the second stage of --upgrade) writes them: a standalone install is
# migrated to the pair, on the same port, configuration directory and data, so the token and the
# cookies of signed-in browsers stay valid. It stays standalone, with a warning, when the pair
# cannot run there (no mesh-web, a drop-in of session-mesh.service that sets the web server's
# command or environment, or a pair that does not answer). `install.sh --pair enable` writes them;
# `--pair disable` removes them for that run only (standalone mode until the next run without
# --pair), and --uninstall removes them. --rollback keeps the mode it finds. session-mesh.service
# stays written in pair mode, disabled: it is the unit `--pair disable` starts again.
#
# A switch stops the units of the mode it leaves (mesh-web first: on SIGTERM it cancels the
# running session actions within 10 s), checks that no process holds the store's lock any more,
# then starts the other mode and checks that it answers; when it does not, the mode it left is
# started again.

BACKEND_UNIT=session-mesh-backend.service
FRONT_UNIT=session-mesh-web.service

# PAIR_NOW: 1 when the pair is installed (mesh-web's unit, or the backend unit of an earlier pair). PAIR_TARGET: the mode this run leaves the account in.
PAIR_NOW=0
for _unit in "$BACKEND_UNIT" "$FRONT_UNIT"; do
  if [[ -e $UNIT_DIR/$_unit || -L $UNIT_DIR/$_unit ]]; then PAIR_NOW=1; fi
done
unset _unit
case $PAIR_ACTION in
  enable) PAIR_TARGET=1 ;;
  disable) PAIR_TARGET=0 ;;
  *) PAIR_TARGET=$PAIR_NOW
     # A first install, a rerun or the second stage of --upgrade on a standalone install: the pair by
     # default (PAIR_DEFAULT; PAIR_MIGRATE when session-mesh.service exists; see pair_default_off).
     # --rollback and --uninstall keep the mode they find.
     if ((PAIR_NOW == 0 && UNINSTALL + ROLLBACK == 0)) && [[ -z $PAIR_ACTION ]] && { ((UPGRADE == 0)) || [[ -n $UPGRADE_FROM ]]; }; then
       PAIR_TARGET=1 PAIR_DEFAULT=1
       if [[ -e $UNIT_DIR/$UNIT || -L $UNIT_DIR/$UNIT ]]; then PAIR_MIGRATE=1; fi
     fi ;;
esac
# --upgrade --pair disable keeps a standalone install standalone; it does not switch a pair install,
# whose switch would then have no release to go back to when neither mode answers.
if ((UPGRADE && PAIR_NOW)) && [[ $PAIR_ACTION == disable ]]; then
  refuse "--upgrade --pair disable keeps a standalone install standalone; this account runs in pair mode: switch first ($CURRENT/install.sh --pair disable), then upgrade; nothing was changed"
fi
pair_mode_name() { if (($1)); then echo "pair mode (mesh-web)"; else echo "standalone mode (server.py alone)"; fi; }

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
    echo "To run mesh-web: ${INSTALL_COMMAND_HINT:-./install.sh} --pair enable"
  fi
  exit 0
}

# mesh-web's unit must be the installer's own: a regular file, no drop-in. The backend unit of an
# earlier pair is removed whatever it holds.
recorded_systemd_value_is_canonical() {
  local value=$1 offset=0 char next
  while ((offset < ${#value})); do
    char=${value:offset:1}
    if [[ $char == '%' || $char == $'\\' ]]; then
      ((offset + 1 < ${#value})) || return 1
      next=${value:offset+1:1}
      if [[ $char == '%' ]]; then
        [[ $next == '%' ]] || return 1
      else
        [[ $next == $'\\' || $next == '"' ]] || return 1
      fi
      offset=$((offset + 2))
    elif [[ $char == '"' ]]; then
      return 1
    else
      offset=$((offset + 1))
    fi
  done
}

# Match the original renderer's single pass: recorded values are already escaped and
# must not be scanned again when they happen to contain template-like text.
render_recorded_unit_line() {
  local line=$1 root=$2 python=$3 port=$4 out='' prefix rest token
  while [[ $line == *@*@* ]]; do
    prefix=${line%%@*}; rest=${line#*@}; token=${rest%%@*}
    case $token in
      ROOT) out+=$prefix$root; line=${rest#*@} ;;
      PYTHON) out+=$prefix$python; line=${rest#*@} ;;
      PORT) out+=$prefix$port; line=${rest#*@} ;;
      *) out+=$prefix@; line=$rest ;;
    esac
  done
  printf '%s' "$out$line"
}

check_pair_units() {
  local name expected expected_early actual exec port opam root python line count
  for name in "$BACKEND_UNIT" "$FRONT_UNIT"; do
    [[ -e $UNIT_DIR/$name || -L $UNIT_DIR/$name ]] || continue
    observe_unit "$name" "$name"
    [[ -f $UNIT_DIR/$name && ! -L $UNIT_DIR/$name && $fragment == "$UNIT_DIR/$name" && -z $dropins && ! -e $UNIT_DIR/$name.d ]] \
      || refuse "$UNIT_DIR/$name is not the unit this installer writes (its own regular file, no drop-in): the installer does not change it; remove it or its drop-in, run systemctl --user daemon-reload, then rerun. Nothing was changed"
    if [[ $name == "$BACKEND_UNIT" ]]; then
      # This unit is no longer written. A regular file alone does not establish ownership: only
      # remove the complete historical definition, allowing its rendered paths, port and optional
      # opam switch to vary. Anything else may be a user's service.
      exec=$(single_exec "$UNIT_DIR/$name") || refuse "$UNIT_DIR/$name is not the legacy backend unit this installer writes; it was left unchanged"
      [[ $exec =~ ^:\"(.+)\"\ \"(.+)/server\.py\"$ ]] \
        || refuse "$UNIT_DIR/$name is not the legacy backend unit this installer writes; it was left unchanged"
      python=${BASH_REMATCH[1]} root=${BASH_REMATCH[2]}
      port='' opam='' count=0
      while IFS= read -r line || [[ -n $line ]]; do
        if [[ $line =~ ^Environment=\"MESH_PORT=([0-9]+)\"$ ]]; then port=${BASH_REMATCH[1]}; count=$((count + 1)); fi
        if [[ $line =~ ^Environment=\"MESH_OPAM_SWITCH=(.+)\"$ ]]; then opam=${BASH_REMATCH[1]}; fi
      done < "$UNIT_DIR/$name"
      [[ $count == 1 ]] || refuse "$UNIT_DIR/$name is not the legacy backend unit this installer writes; it was left unchanged"
      recorded_systemd_value_is_canonical "$root" && recorded_systemd_value_is_canonical "$python" &&
        recorded_systemd_value_is_canonical "$opam" \
        || refuse "$UNIT_DIR/$name is not the legacy backend unit this installer writes; it was left unchanged"
      expected=''
      while IFS= read -r line || [[ -n $line ]]; do
        if [[ $line == '@ENV_OPAM_SWITCH@' ]]; then
          [[ -z $opam ]] || expected+="Environment=\"MESH_OPAM_SWITCH=$opam\""$'\n'
        else
          expected+="$(render_recorded_unit_line "$line" "$root" "$python" "$port")"$'\n'
        fi
      done <<'LEGACY_BACKEND_TEMPLATE'
[Unit]
Description=session-mesh web backend (server.py behind mesh-web, pair mode)
Wants=session-mesh-pty.service
# Ordered after the standalone web server, which it conflicts with: a stop job runs before a start
# job only between ordered units, so the standalone server.py has released the session-request
# store before this one starts, and the other way round.
After=network.target session-mesh-pty.service session-mesh.service
Conflicts=session-mesh.service
# Stopped and restarted with mesh-web. Restarted with the PTY host too: its RuntimeDirectory= is
# removed on stop, and with it this server's socket web-<port>.sock.
PartOf=session-mesh-web.service session-mesh-pty.service

[Service]
ExecStart=:"@PYTHON@" "@ROOT@/server.py"
Environment="MESH_PORT=@PORT@"
Environment="MESH_FRONT=1"
Environment="MESH_FRONT_OWNS_STATE=1"
@ENV_OPAM_SWITCH@
Restart=on-failure

[Install]
WantedBy=default.target
LEGACY_BACKEND_TEMPLATE
      expected=${expected%$'\n'}
      # The original pair used session-mesh-front.service before its web-unit rename.
      # Both complete, installer-generated definitions are safe to remove.
      expected_early=${expected/PartOf=session-mesh-web.service session-mesh-pty.service/PartOf=session-mesh-front.service session-mesh-pty.service}
      actual=$(cat "$UNIT_DIR/$name")
      [[ $actual == "$expected" || $actual == "$expected_early" ]] \
        || refuse "$UNIT_DIR/$name is not the legacy backend unit this installer writes; it was left unchanged"
    fi
  done
}

# Pair mode only: a drop-in of session-mesh.service that sets the command or the environment would
# not apply to the pair's units, which would start on another port or configuration.
check_pair_dropins() {
  local found
  ((PAIR_TARGET)) || return 0
  ((DROPIN_PLAN_READY == 0)) || return 0
  found=$(overriding_dropin "$UNIT" "$WEB_DROPINS") || return 0
  if ((PAIR_DEFAULT)); then
    pair_default_off "${found%%$'\n'*}, a drop-in of $UNIT, sets the command or the environment of the web server, which the pair's units would not get"
    return 0
  fi
  refuse "${found%%$'\n'*}, a drop-in of $UNIT, sets the command or the environment of the web server: the pair's unit ($FRONT_UNIT) would not get it. Move it aside, run systemctl --user daemon-reload, then rerun; nothing was changed"
}

# mesh-web's unit file, rendered (pair mode) after its content before, for roll_back_web; the
# backend unit of an earlier pair is kept aside the same way, then removed.
BACKEND_UNIT_BEFORE='' FRONT_UNIT_BEFORE=''
pair_write_units() {
  ((PAIR_TARGET)) || return 0
  BACKEND_UNIT_BEFORE=$(cat "$UNIT_DIR/$BACKEND_UNIT" 2>/dev/null || true)
  FRONT_UNIT_BEFORE=$(cat "$UNIT_DIR/$FRONT_UNIT" 2>/dev/null || true)
  # disabled while its file exists (its links go with it); it keeps running until pair_restart stops it
  [[ -z $BACKEND_UNIT_BEFORE ]] || systemctl --user disable "$BACKEND_UNIT" >/dev/null 2>&1 || true
  rm -f -- "$UNIT_DIR/$BACKEND_UNIT" "$UNIT_DIR/$FRONT_UNIT"
  render_unit "$HERE/systemd/$FRONT_UNIT.in" > "$UNIT_DIR/$FRONT_UNIT"
}
pair_restore_units() {
  [[ -z $BACKEND_UNIT_BEFORE ]] || printf '%s\n' "$BACKEND_UNIT_BEFORE" > "$UNIT_DIR/$BACKEND_UNIT"
  [[ -z $FRONT_UNIT_BEFORE ]] || printf '%s\n' "$FRONT_UNIT_BEFORE" > "$UNIT_DIR/$FRONT_UNIT"
}

# The units started at login: mesh-web's or session-mesh.service, with the PTY host's (and the
# backend unit of an earlier pair when a rollback put its file back).
pair_enable_units() {
  if ((PAIR_TARGET)); then
    systemctl --user disable "$UNIT" >/dev/null 2>&1 || true
    systemctl --user enable "$PTY_UNIT" "$FRONT_UNIT" >/dev/null
    [[ ! -f $UNIT_DIR/$BACKEND_UNIT ]] || systemctl --user enable "$BACKEND_UNIT" >/dev/null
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
  store_lock_free "${MESH_CONF_DIR:-$HOME/.config/session-mesh}"
}

# Starts the web server of PAIR_TARGET's mode (restart_web): the other mode stopped first, the
# store's lock free, then mesh-web (after the backend of an earlier pair, only when a rollback put
# its unit file back). Status 1 when the lock is still held.
pair_restart() {
  if ((PAIR_TARGET)); then
    systemctl --user stop "$UNIT" || true
    pair_stop || return 1
    [[ ! -f $UNIT_DIR/$BACKEND_UNIT ]] || systemctl --user start "$BACKEND_UNIT" || true
    systemctl --user start "$FRONT_UNIT" || true
  else
    pair_stop || return 1
    systemctl --user restart "$UNIT" || true
  fi
}

# A switch whose new mode does not answer: the mode it left is started again, then the run is
# refused; a run that took the pair by default (PAIR_DEFAULT: a first install or a migration) goes
# on in standalone mode instead (PAIR_FELL_BACK=1). Nothing to do when this run does not switch.
pair_switch_failed() {
  local wanted before
  ((PAIR_TARGET != PAIR_NOW)) || return 0
  wanted=$(pair_mode_name "$PAIR_TARGET") before=$(pair_mode_name "$PAIR_NOW")
  if ((NO_PYTHON && PAIR_NOW == 0)); then
    if [[ -n $WEB_UNIT_BEFORE ]]; then
      # On failed migration, restart only the exact standalone job that was already running.
      # This is transactional rollback, not a Python runtime path for successful installs.
      systemctl --user stop "$FRONT_UNIT" || true
      undo_pty_start
      PAIR_TARGET=0 PAIR_DEFAULT=0 PAIR_MIGRATE=0
      pair_remove_units
      if [[ -f $DROPIN_BACKUP/unit.before ]]; then
        cp -p -- "$DROPIN_BACKUP/unit.before" "$UNIT_DIR/$UNIT"
      else
        printf '%s\n' "$WEB_UNIT_BEFORE" > "$UNIT_DIR/$UNIT"
      fi
      if [[ -n $PTY_UNIT_BEFORE ]]; then
        printf '%s\n' "$PTY_UNIT_BEFORE" > "$UNIT_DIR/$PTY_UNIT"
      fi
      if [[ -n $PTY_UNIT_ENABLEMENT ]]; then
        case $PTY_UNIT_ENABLEMENT in
          enabled) systemctl --user enable "$PTY_UNIT" >/dev/null ;;
          enabled-runtime)
            systemctl --user disable "$PTY_UNIT" >/dev/null 2>&1 || true
            systemctl --user enable --runtime "$PTY_UNIT" >/dev/null ;;
          disabled) systemctl --user disable "$PTY_UNIT" >/dev/null 2>&1 || true ;;
        esac
      fi
      restore_legacy_web_dropins
      # The old standalone unit may run current/app/server.py. Restore its
      # release link before attempting to start that rollback target.
      if ((SWITCH_FROM_RELEASE)); then source_restore_current; fi
      [[ -z $MESH_RELEASE_TAG ]] || release_revert
      systemctl --user daemon-reload
      case $WEB_UNIT_ENABLEMENT in
        enabled) systemctl --user enable "$UNIT" >/dev/null ;;
        enabled-runtime) systemctl --user enable --runtime "$UNIT" >/dev/null ;;
        disabled) systemctl --user disable "$UNIT" >/dev/null 2>&1 || true ;;
        *) WEB_UNIT_ENABLEMENT=unknown ;;
      esac
      if [[ $WEB_KIND == legacy || $WEB_KIND == ours || $WEB_KIND == bundle ]] \
          && [[ $WEB_UNIT_ENABLEMENT == enabled || $WEB_UNIT_ENABLEMENT == disabled || $WEB_UNIT_ENABLEMENT == enabled-runtime ]] \
          && [[ $WEB_ACTIVE == active && $WEB_SUB == running ]]; then
        systemctl --user start "$UNIT" || true
        if health; then
          PAIR_NOT_KEPT="$wanted was not kept: it did not answer on 127.0.0.1:$PORT; the previously running standalone service was restored for rollback$PTY_UNDONE (logs: journalctl --user -u $UNIT)"
          return 0
        fi
      fi
      PAIR_NOT_KEPT="$wanted was not kept: it did not answer on 127.0.0.1:$PORT; the previous standalone unit was restored, but it was not running or could not be restarted$PTY_UNDONE (logs: journalctl --user -u $UNIT)"
      return 0
    fi
    # No Python server to go back to: the caller goes back to the installation this run replaced,
    # when there is one, else refuses with PAIR_NOT_KEPT (no_go_back).
    warn "$wanted did not answer on 127.0.0.1:$PORT, and ${RUN_ROOT:-this installation} has no Python server for $before (logs: journalctl --user -u $FRONT_UNIT)"
    PAIR_NOT_KEPT="$wanted was not kept: it did not answer on 127.0.0.1:$PORT, ${RUN_ROOT:-this installation} has no Python server for $before, and there is no earlier installation to go back to (logs: journalctl --user -u $FRONT_UNIT)"
    systemctl --user stop "$FRONT_UNIT" || true
    PAIR_TARGET=0 PAIR_DEFAULT=0 PAIR_MIGRATE=0
    pair_remove_units
    return 0
  fi
  warn "the web server does not answer on 127.0.0.1:$PORT in $wanted: going back to $before"
  PAIR_TARGET=$PAIR_NOW
  # A legacy standalone Python unit is still a valid rollback target. Restore the exact unit
  # observed before migration; the Python-free installer never creates a new standalone unit.
  pair_enable_units
  if ! restart_web; then
    systemctl --user status "$UNIT" "$BACKEND_UNIT" "$FRONT_UNIT" --no-pager || true
    pair_remove_units
    if ((PAIR_DEFAULT)); then
      # The pair taken by default, and this installation in standalone mode too, do not answer: the
      # caller goes back to the installation this run replaced, when there is one (roll_back_web),
      # else refuses with PAIR_NOT_KEPT (no_go_back).
      warn "$wanted did not answer on 127.0.0.1:$PORT, and neither does $before (logs: journalctl --user -u $UNIT -u $BACKEND_UNIT -u $FRONT_UNIT)"
      PAIR_NOT_KEPT="$wanted was not kept: it did not answer on 127.0.0.1:$PORT, neither does $before, and there is no earlier installation to go back to (logs: journalctl --user -u $UNIT -u $BACKEND_UNIT -u $FRONT_UNIT)"
      PAIR_DEFAULT=0 PAIR_MIGRATE=0
      return 0
    fi
    refuse "$wanted did not answer on 127.0.0.1:$PORT, and neither does $before after going back (logs: journalctl --user -u $UNIT -u $BACKEND_UNIT -u $FRONT_UNIT)"
  fi
  pair_remove_units
  if ((PAIR_DEFAULT)); then
    pair_default_off "$wanted did not answer on 127.0.0.1:$PORT (logs: journalctl --user -u $BACKEND_UNIT -u $FRONT_UNIT)"
    PAIR_FELL_BACK=1
    return 0
  fi
  refuse "$wanted was not kept: it did not answer on 127.0.0.1:$PORT, and $before runs again (logs: journalctl --user -u $BACKEND_UNIT -u $FRONT_UNIT)"
}

# After the web server answers.
pair_report() {
  if ((PAIR_TARGET)); then
    if ((PAIR_MIGRATE)); then
      echo "moved from standalone mode to pair mode: same port, configuration directory and data (the token and the browsers signed in are kept)"
    fi
    if [[ -n $BACKEND_UNIT_BEFORE ]]; then echo "removed $BACKEND_UNIT: mesh-web answers every route, no Python server runs behind it"; fi
    echo "pair mode: mesh-web ($FRONT_UNIT) on 127.0.0.1:$PORT, no Python server; back to standalone: $1 --pair disable"
  elif ((PAIR_NOW)); then
    echo "standalone mode: server.py ($UNIT) on 127.0.0.1:$PORT; the pair's units are removed"
  fi
}
