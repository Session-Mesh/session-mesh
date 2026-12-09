# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# shellcheck shell=bash disable=SC2034,SC2153,SC2154 # shares its variables with install.sh and scripts/install-macos.sh
# session-mesh installer, macOS: the pair mode, mesh-web in front of server.py, as launchd agents
# or, with --at-boot, as boot-time daemons.
# Sourced by scripts/install-macos.sh; never run on its own. Written for the bash 3.2 of macOS.
#
# As on Linux (scripts/install-linux-pair.sh), two modes, never both loaded:
#   standalone  io.session-mesh.web runs server.py on the web port (--pair disable).
#   pair        io.session-mesh.front runs mesh-web on the web port, and io.session-mesh.backend
#               runs server.py behind it (MESH_FRONT=1, MESH_FRONT_OWNS_STATE=1).
# The mode is the presence of the pair's plists. Every run without --pair that installs the jobs (a
# first install, a rerun, the second stage of --upgrade, a rerun with --at-boot) writes them and
# removes the web
# job's plist, which launchd would otherwise load at the next login beside them: a standalone
# install is migrated to the pair with the same port, configuration directory and data, so the
# token and the cookies of signed-in browsers stay valid, unless the pair cannot run there (then it
# stays standalone, with a warning). `install.sh --pair enable` writes them too; `--pair disable`
# removes them for that run only (standalone mode until the next run without --pair), and
# --uninstall removes them. --rollback keeps the mode it finds.
#
# launchd has no ordering between jobs and no equivalent of systemd's Conflicts= or
# RestartPreventExitStatus=: the installer unloads the jobs of the mode it leaves itself
# (mesh-web first, with ExitTimeOut above its 10 s bounded stop), checks that the store's lock is
# free, then loads the backend before mesh-web. A mesh-web refused on the store's lock exits 75 and
# KeepAlive retries it after ThrottleInterval (30 s), not in a tight loop. Boot-time daemons
# (/Library/LaunchDaemons, root:wheel 0644) run the pair as well: their plists are installed and
# removed through sudo (mac_place_plist, mac_drop_plist), after the one confirmation of
# mac_confirm_daemons, which says when the run moves them from standalone mode.

BACKEND_LABEL=io.session-mesh.backend
FRONT_LABEL=io.session-mesh.front

# After mac_choose_form: the pair's plists, the mode found (PAIR_NOW) and the one this run leaves
# (PAIR_TARGET).
mac_pair_init() {
  BACKEND_PLIST=$JOB_DIR/$BACKEND_LABEL.plist
  FRONT_PLIST=$JOB_DIR/$FRONT_LABEL.plist
  PAIR_NOW=0
  if present "$BACKEND_PLIST" || present "$FRONT_PLIST"; then PAIR_NOW=1; fi
  case $PAIR_ACTION in
    enable) PAIR_TARGET=1 ;;
    disable) PAIR_TARGET=0 ;;
    *) PAIR_TARGET=$PAIR_NOW
       # A first install, a rerun or the second stage of --upgrade on a standalone install: the pair
       # by default (PAIR_DEFAULT; PAIR_MIGRATE when the web job exists; see pair_default_off).
       # --rollback and --uninstall keep the mode they find.
       if ((PAIR_NOW == 0 && UNINSTALL + ROLLBACK == 0)) && [[ -z $PAIR_ACTION ]] && { ((UPGRADE == 0)) || [[ -n $UPGRADE_FROM ]]; }; then
         PAIR_TARGET=1 PAIR_DEFAULT=1
         if present "$WEB_PLIST"; then PAIR_MIGRATE=1; fi
       fi ;;
  esac
  # --upgrade --pair disable keeps a standalone install standalone; it does not switch a pair
  # install, whose switch would then have no release to go back to when neither mode answers.
  if ((UPGRADE && PAIR_NOW)) && [[ $PAIR_ACTION == disable ]]; then
    refuse "--upgrade --pair disable keeps a standalone install standalone; this account runs in pair mode: switch first ($CURRENT/install.sh --pair disable), then upgrade; nothing was changed"
  fi
  # The plist that holds server.py, and the port: the web job's, or the backend's in pair mode.
  SERVER_PLIST=$WEB_PLIST
  ((PAIR_NOW == 0)) || SERVER_PLIST=$BACKEND_PLIST
}
mac_pair_present() { present "$BACKEND_PLIST" || present "$FRONT_PLIST"; }
pair_mode_name() { if (($1)); then echo "pair mode (mesh-web in front of server.py)"; else echo "standalone mode (server.py alone)"; fi; }

# --pair status: the mode and each job's state; nothing is changed.
mac_pair_status() {
  local label plist domain state command=$INSTALL_COMMAND
  [[ -z $MESH_RELEASE_TAG ]] || command=$CURRENT/install.sh
  echo "session-mesh runs in $(pair_mode_name "$PAIR_NOW")."
  for label in "$WEB_LABEL" "$BACKEND_LABEL" "$FRONT_LABEL" "$PTY_LABEL"; do
    plist=$JOB_DIR/$label.plist
    domain=$(job_domain "$label")
    if [[ -n $domain ]]; then state=$(job_state "$domain" "$label"); state="loaded in $domain, ${state:-state unknown}"
    else state='not loaded'; fi
    if present "$plist"; then echo "  $label: $state"; else echo "  $label: not installed${domain:+ ($state)}"; fi
  done
  if ((PAIR_NOW)); then echo "Back to standalone: $command --pair disable"
  else echo "To run mesh-web in front of server.py: $command --pair enable"; fi
  exit 0
}

# Pair mode, before any change: the pair's plists are regular files, mesh-web is there, and the
# backend's socket path fits in sun_path.
mac_pair_checks() {
  local plist socket bytes
  ((PAIR_TARGET)) || return 0
  for plist in "$BACKEND_PLIST" "$FRONT_PLIST"; do
    ! present "$plist" || [[ -f $plist && ! -L $plist ]] || refuse "$plist is not a regular file (a symbolic link is refused); nothing was changed"
  done
  find_front
  ((PAIR_TARGET)) || return 0
  socket=$RUNTIME_DIR/session-mesh/web-$PORT.sock
  bytes=$(LC_ALL=C; echo "${#socket}")
  if ((bytes > 103 && PAIR_DEFAULT)); then
    pair_default_off "the socket path of server.py behind mesh-web, $socket, is $bytes bytes, over macOS's 103-byte limit (set MESH_RUNTIME_DIR to a shorter private directory)"
    return 0
  fi
  ((bytes <= 103)) || refuse "the socket path of server.py behind mesh-web, $socket, is $bytes bytes, over macOS's 103-byte limit: set MESH_RUNTIME_DIR to a shorter private directory; nothing was changed"
}

# Staged with the web job's plist (mac_stage_plists): BACKEND_STAGED and FRONT_STAGED.
mac_pair_stage() {
  BACKEND_STAGED='' FRONT_STAGED=''
  ((PAIR_TARGET)) || return 0
  stage_plist "$BACKEND_LABEL" "$LOG_DIR/backend.log" "$PYTHON" "$APP_ROOT/server.py" -- "${JOB_ENV[@]}" \
    "MESH_PORT=$PORT" MESH_FRONT=1 MESH_FRONT_OWNS_STATE=1 ${OPAM_SWITCH:+"MESH_OPAM_SWITCH=$OPAM_SWITCH"}
  BACKEND_STAGED=$STAGED
  # On SIGTERM mesh-web cancels the running session actions within 10 s; launchd waits 30 s
  # before SIGKILL.
  EXIT_TIMEOUT=30 stage_plist "$FRONT_LABEL" "$LOG_DIR/front.log" "$FRONT" "$APP_ROOT/static" -- "${JOB_ENV[@]}" \
    "MESH_PORT=$PORT" ${OPAM_SWITCH:+"MESH_OPAM_SWITCH=$OPAM_SWITCH"}
  FRONT_STAGED=$STAGED
}

# In pair mode the pair's plists replace the web job's, whose text is kept for going back
# (mac_pair_switch_failed); in standalone mode the pair's plists stay until the pair is unloaded
# (mac_pair_remove). Daemons through sudo (mac_place_plist, mac_drop_plist).
WEB_PLIST_TEXT=''
mac_pair_install() {
  ((PAIR_TARGET)) || { mac_place_plist "$WEB_STAGED" "$WEB_PLIST"; return 0; }
  touch "$LOG_DIR/backend.log" "$LOG_DIR/front.log" || refuse "cannot create the logs in $LOG_DIR"
  WEB_PLIST_TEXT=$(cat -- "$WEB_STAGED")
  mac_place_plist "$BACKEND_STAGED" "$BACKEND_PLIST"
  mac_place_plist "$FRONT_STAGED" "$FRONT_PLIST"
  rm -f -- "$WEB_STAGED"
  ! present "$WEB_PLIST" || mac_drop_plist "$WEB_PLIST"
}

# boot_in without the refusal: a bootstrap failure returns to mac_pair_switch_failed, which
# unloads the jobs already loaded and loads the mode it left again.
mac_pair_boot_in() {
  # shellcheck disable=SC2153 # DOMAIN is chosen by scripts/install-macos.sh
  launchctl_in "$DOMAIN" bootstrap "$DOMAIN" "$1" || {
    warn "launchctl bootstrap $DOMAIN $1 failed (inspect: launchctl print $DOMAIN)"
    return 1
  }
}

# Loads the jobs of PAIR_TARGET's mode (mac_restart_web): the other mode unloaded first, mesh-web
# before the backend, the store's lock free, then the backend before mesh-web. Status 1 when the
# lock is still held.
mac_pair_restart() {
  boot_out "$FRONT_LABEL"
  boot_out "$BACKEND_LABEL"
  boot_out "$WEB_LABEL"
  store_lock_free "${MESH_CONF_DIR:-$PW_HOME/.config/session-mesh}" || return 1
  if ((PAIR_TARGET)); then
    mac_pair_boot_in "$BACKEND_PLIST" || return 1
    if ((PAIR_DEFAULT && !PAIR_MIGRATE)); then
      initial_backend_ready "$(backend_socket_path "$RUNTIME_DIR")" || return 1
    fi
    mac_pair_boot_in "$FRONT_PLIST" || return 1
  else
    mac_pair_boot_in "$WEB_PLIST" || return 1
  fi
}

# Standalone mode: the pair's plists go once the pair is unloaded.
mac_pair_remove() {
  local plist
  ((PAIR_TARGET == 0)) || return 0
  mac_pair_present || return 0
  for plist in "$BACKEND_PLIST" "$FRONT_PLIST"; do ! present "$plist" || mac_drop_plist "$plist"; done
}

# A switch whose new mode does not answer: the mode it left is loaded again, then the run is
# refused; a run that took the pair by default (PAIR_DEFAULT: a first install or a migration) goes
# on in standalone mode instead (status 0). Nothing to do when this run does not switch.
mac_pair_switch_failed() {
  local wanted before
  ((PAIR_TARGET != PAIR_NOW)) || return 0
  wanted=$(pair_mode_name "$PAIR_TARGET") before=$(pair_mode_name "$PAIR_NOW")
  warn "the web server does not answer on 127.0.0.1:$PORT in $wanted: going back to $before"
  PAIR_TARGET=$PAIR_NOW
  if ((PAIR_TARGET)); then
    ! present "$WEB_PLIST" || mac_drop_plist "$WEB_PLIST"
  else
    local saved
    saved=$(mktemp "$LOG_DIR/.web-plist.XXXXXXXX") || refuse "cannot write $WEB_PLIST back"
    { printf '%s\n' "$WEB_PLIST_TEXT" > "$saved" && chmod 644 "$saved"; } || { rm -f -- "$saved"; refuse "cannot write $WEB_PLIST back"; }
    mac_place_plist "$saved" "$WEB_PLIST"
    rm -f -- "$saved"
  fi
  if ! mac_restart_web; then
    mac_pair_remove
    if ((PAIR_DEFAULT)); then
      # The pair taken by default, and this installation in standalone mode too, do not answer: the
      # caller goes back to the installation this run replaced, when there is one (mac_start_failed),
      # else refuses with PAIR_NOT_KEPT (no_go_back).
      warn "$wanted did not answer on 127.0.0.1:$PORT, and neither does $before (logs: $LOG_DIR)"
      PAIR_NOT_KEPT="$wanted was not kept: it did not answer on 127.0.0.1:$PORT, neither does $before, and there is no earlier installation to go back to (logs: $LOG_DIR)"
      PAIR_DEFAULT=0 PAIR_MIGRATE=0
      return 0
    fi
    refuse "$wanted did not answer on 127.0.0.1:$PORT, and neither does $before after going back (logs: $LOG_DIR)"
  fi
  mac_pair_remove
  if ((PAIR_DEFAULT)); then
    pair_default_off "$wanted did not answer on 127.0.0.1:$PORT (logs: $LOG_DIR/front.log, backend.log)"
    PAIR_FELL_BACK=1
    return 0
  fi
  refuse "$wanted was not kept: it did not answer on 127.0.0.1:$PORT, and $before runs again (logs: $LOG_DIR/front.log, backend.log)"
}

# After the web server answers.
mac_pair_report() {
  if ((PAIR_TARGET)); then
    if ((PAIR_MIGRATE)); then
      echo "moved from standalone mode to pair mode: same port, configuration directory and data (the token and the browsers signed in are kept)"
    fi
    echo "pair mode: mesh-web ($FRONT_LABEL) on 127.0.0.1:$PORT, server.py ($BACKEND_LABEL) behind it; back to standalone: $INSTALL_COMMAND --pair disable"
  elif ((PAIR_NOW)); then
    echo "standalone mode: server.py ($WEB_LABEL) on 127.0.0.1:$PORT; the pair's jobs are removed"
  fi
}

# --uninstall: the pair's agents, mesh-web first (mac_uninstall removed the daemons).
mac_pair_uninstall() {
  boot_out "$FRONT_LABEL"
  boot_out "$BACKEND_LABEL"
  rm -f -- "$AGENT_DIR/$FRONT_LABEL.plist" "$AGENT_DIR/$BACKEND_LABEL.plist"
}
