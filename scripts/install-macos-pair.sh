# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# shellcheck shell=bash disable=SC2034,SC2153,SC2154 # shares its variables with install.sh and scripts/install-macos.sh
# session-mesh installer, macOS: the pair mode, mesh-web on the web port, as a launchd agent.
# Sourced by scripts/install-macos.sh; never run on its own. Written for the bash 3.2 of macOS.
#
# As on Linux (scripts/install-linux-pair.sh), two modes, never both loaded:
#   standalone  io.session-mesh.web runs server.py on the web port (boot-time daemons, --pair disable).
#   pair        io.session-mesh.front runs mesh-web on the web port, alone: it answers every route,
#               so no Python server runs. An earlier installer also wrote io.session-mesh.backend
#               (server.py behind mesh-web): every run that leaves the pair installed unloads and
#               removes it.
# The mode is the presence of the pair's plists (mesh-web's, or the backend's of an earlier pair). Every run without --pair that installs launchd
# agents (a first install, a rerun, the second stage of --upgrade) writes them and removes the web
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
# free, then loads mesh-web. A mesh-web refused on the store's lock exits 75 and
# KeepAlive retries it after ThrottleInterval (30 s), not in a tight loop. Pair mode is available
# for launchd agents only: --at-boot daemons stay in the web-job form. A bundle without Python
# uses mesh-web directly for that job.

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
       # --rollback and --uninstall keep the mode they find; boot-time daemons stay standalone.
       if ((PAIR_NOW == 0 && UNINSTALL + ROLLBACK == 0)) && [[ -z $PAIR_ACTION ]] && { ((UPGRADE == 0)) || [[ -n $UPGRADE_FROM ]]; }; then
         if [[ $FORM == daemon ]]; then
           # Said once, when the daemons are first installed: never on a rerun or an upgrade.
           if ! present "$PTY_PLIST" && ! present "$WEB_PLIST"; then
             warn "boot-time daemons (--at-boot) use the web job; pair mode is available for launchd agents only"
           fi
         else
           PAIR_TARGET=1 PAIR_DEFAULT=1
           if present "$WEB_PLIST"; then PAIR_MIGRATE=1; fi
         fi
       fi ;;
  esac
  # --upgrade --pair disable keeps a standalone install standalone; it does not switch a pair
  # install, whose switch would then have no release to go back to when neither mode answers.
  if ((UPGRADE && PAIR_NOW)) && [[ $PAIR_ACTION == disable ]]; then
    refuse "--upgrade --pair disable keeps a standalone install standalone; this account runs in pair mode: switch first ($CURRENT/install.sh --pair disable), then upgrade; nothing was changed"
  fi
  if [[ $FORM == daemon && ( $PAIR_ACTION == enable || $PAIR_ACTION == disable ) ]]; then
    refuse "pair mode controls are available for launchd agents only; boot-time daemons use the web job; nothing was changed"
  fi
  # The plist that holds the web server, and the port: the web job's (server.py), or in pair mode
  # mesh-web's (the backend's, server.py, for a pair an earlier installer wrote).
  SERVER_PLIST=$WEB_PLIST
  if ((PAIR_NOW)); then
    if present "$BACKEND_PLIST"; then SERVER_PLIST=$BACKEND_PLIST; else SERVER_PLIST=$FRONT_PLIST; fi
  fi
}
mac_pair_present() { present "$BACKEND_PLIST" || present "$FRONT_PLIST"; }
pair_mode_name() { if (($1)); then echo "pair mode (mesh-web)"; else echo "standalone mode (server.py alone)"; fi; }

mac_legacy_web_job_owned() {
  local python server extra extra_code=0
  [[ -f $WEB_PLIST && ! -L $WEB_PLIST ]] || return 1
  [[ $(plist_value "$WEB_PLIST" Label 2>/dev/null || true) == "$WEB_LABEL" ]] || return 1
  python=$(plist_value "$WEB_PLIST" ProgramArguments.0 2>/dev/null) || return 1
  server=$(plist_value "$WEB_PLIST" ProgramArguments.1 2>/dev/null) || return 1
  extra=$(plist_value "$WEB_PLIST" ProgramArguments.2 2>/dev/null) || extra_code=$?
  # A loaded job may come from the checkout this installer is replacing. Rollback must recognize
  # its original absolute server.py path, not require the incoming checkout's path.
  [[ $extra_code == 1 && -z $extra && $python == /* && $server == /*/server.py ]]
}

# --pair status: the mode and each job's state; nothing is changed.
mac_pair_status() {
  local label plist domain state command=$INSTALL_COMMAND
  [[ -z $MESH_RELEASE_TAG ]] || command=$CURRENT/install.sh
  if [[ $FORM == daemon ]]; then
    echo "session-mesh runs as boot-time daemons with a web job."
  else
    echo "session-mesh runs in $(pair_mode_name "$PAIR_NOW")."
  fi
  for label in "$WEB_LABEL" "$BACKEND_LABEL" "$FRONT_LABEL" "$PTY_LABEL"; do
    plist=$JOB_DIR/$label.plist
    domain=$(job_domain "$label")
    if [[ -n $domain ]]; then state=$(job_state "$domain" "$label"); state="loaded in $domain, ${state:-state unknown}"
    else state='not loaded'; fi
    if present "$plist"; then echo "  $label: $state"; else echo "  $label: not installed${domain:+ ($state)}"; fi
  done
  if [[ $FORM != daemon ]]; then
    if ((PAIR_NOW)); then echo "Back to standalone: $command --pair disable"
    else echo "To run mesh-web: $command --pair enable"; fi
  fi
  exit 0
}

# A regular legacy backend plist may be removed only when its full launchd definition matches
# the one this installer generates: command, environment, session and launchd settings included.
mac_pair_check_backend() {
  local label python server extra runtime path lang port front owns opam opam_code=0 session
  local expected actual saved_session saved_timeout bundle_root='' source_root=''
  local front_program='' front_static='' front_expected='' source_pair=0
  local -a env
  present "$BACKEND_PLIST" || return 0
  [[ -f $BACKEND_PLIST && ! -L $BACKEND_PLIST ]] \
    || refuse "$BACKEND_PLIST is not a regular file (a symbolic link is refused); nothing was changed"
  label=$(plist_value "$BACKEND_PLIST" Label 2>/dev/null || true)
  python=$(plist_value "$BACKEND_PLIST" ProgramArguments.0 2>/dev/null || true)
  server=$(plist_value "$BACKEND_PLIST" ProgramArguments.1 2>/dev/null || true)
  extra=$(plist_value "$BACKEND_PLIST" ProgramArguments.2 2>/dev/null || true)
  if [[ -n $RUN_ROOT ]]; then expected=$RUN_ROOT/bin/mesh-python
  else expected=${MESH_PYTHON:-$(command -v python3 || true)}; fi
  # A previous bundle keeps its own absolute root in the plist. Do not compare it with the
  # incoming bundle's root: --switch-from-bundle would otherwise refuse an installer-owned job.
  # mac_job_bundle checks the old bundle layout before we accept its recorded paths; the complete
  # rendered plist is compared below, so arbitrary additional launchd behavior is still refused.
  bundle_root=$(mac_job_bundle "$BACKEND_PLIST" mesh-python) || bundle_root=''
  if [[ $python != "$expected" || $server != "$APP_ROOT/server.py" ]]; then
    if [[ -z $bundle_root || $python != "$bundle_root/bin/mesh-python" || $server != "$bundle_root/app/server.py" ]]; then
      # A source pair may have been installed from another checkout with its own Python.
      # Its front's static path records the old checkout root; verify both complete plists
      # before treating that pair as installer-owned.
      [[ -f $FRONT_PLIST && ! -L $FRONT_PLIST ]] \
        || refuse "$BACKEND_PLIST is not the legacy backend job this installer writes; it was left unchanged"
      front_program=$(plist_value "$FRONT_PLIST" ProgramArguments.0 2>/dev/null || true)
      front_static=$(plist_value "$FRONT_PLIST" ProgramArguments.1 2>/dev/null || true)
      source_root=${front_static%/static}
      [[ $python == /* && $front_program == /* && -x $front_program &&
         $source_root == /* && $source_root != "$APP_ROOT" && -f $server &&
         $front_static == "$source_root/static" && $server == "$source_root/server.py" &&
         $(plist_value "$FRONT_PLIST" Label 2>/dev/null || true) == "$FRONT_LABEL" ]] \
        || refuse "$BACKEND_PLIST is not the legacy backend job this installer writes; it was left unchanged"
      source_pair=1
    fi
  fi
  [[ $label == "$BACKEND_LABEL" && -z $extra ]] \
    || refuse "$BACKEND_PLIST is not the legacy backend job this installer writes; it was left unchanged"
  [[ -f $server && -x $python ]] \
    || refuse "$BACKEND_PLIST records a legacy backend whose server.py or Python runtime is unavailable; it cannot be restored if migration fails. Nothing was changed"

  runtime=$(plist_env "$BACKEND_PLIST" MESH_RUNTIME_DIR 2>/dev/null || true)
  path=$(plist_env "$BACKEND_PLIST" PATH 2>/dev/null || true)
  lang=$(plist_env "$BACKEND_PLIST" LANG 2>/dev/null || true)
  port=$(plist_env "$BACKEND_PLIST" MESH_PORT 2>/dev/null || true)
  front=$(plist_env "$BACKEND_PLIST" MESH_FRONT 2>/dev/null || true)
  owns=$(plist_env "$BACKEND_PLIST" MESH_FRONT_OWNS_STATE 2>/dev/null || true)
  opam=$(plist_env "$BACKEND_PLIST" MESH_OPAM_SWITCH) || opam_code=$?
  session=$(plist_value "$BACKEND_PLIST" LimitLoadToSessionType 2>/dev/null || true)
  [[ -n $runtime && -n $path && -n $lang ]] && port_number "$port" \
    && [[ $front == 1 && $owns == 1 && ( $session == Aqua || $session == Background ) ]] \
    || refuse "$BACKEND_PLIST is not the legacy backend job this installer writes; it was left unchanged"
  ((opam_code == 0)) && [[ -z $opam ]] \
    && refuse "$BACKEND_PLIST is not the legacy backend job this installer writes; it was left unchanged"
  ((opam_code == 0 || opam_code == 1)) \
    || refuse "$BACKEND_PLIST is not a readable launchd plist; it was left unchanged"
  env=("MESH_RUNTIME_DIR=$runtime" "PATH=$path" "LANG=$lang")
  saved_session=$SESSION_TYPE saved_timeout=${EXIT_TIMEOUT:-}
  SESSION_TYPE=$session
  EXIT_TIMEOUT=''
  if ((opam_code == 0)); then
    expected=$(render_plist "$BACKEND_LABEL" "$LOG_DIR/backend.log" "$python" "$server" -- \
      "${env[@]}" "MESH_PORT=$port" MESH_FRONT=1 MESH_FRONT_OWNS_STATE=1 "MESH_OPAM_SWITCH=$opam" \
      | sed -e ':a' -e 'N' -e '$!ba' -e 's/>[[:space:]]*</></g')
  else
    expected=$(render_plist "$BACKEND_LABEL" "$LOG_DIR/backend.log" "$python" "$server" -- \
      "${env[@]}" "MESH_PORT=$port" MESH_FRONT=1 MESH_FRONT_OWNS_STATE=1 \
      | sed -e ':a' -e 'N' -e '$!ba' -e 's/>[[:space:]]*</></g')
  fi
  actual=$(sed -e ':a' -e 'N' -e '$!ba' -e 's/>[[:space:]]*</></g' "$BACKEND_PLIST")
  if ((source_pair)); then
    EXIT_TIMEOUT=30
    if ((opam_code == 0)); then
      front_expected=$(render_plist "$FRONT_LABEL" "$LOG_DIR/front.log" "$front_program" "$front_static" -- \
        "${env[@]}" "MESH_PORT=$port" "MESH_OPAM_SWITCH=$opam" \
        | sed -e ':a' -e 'N' -e '$!ba' -e 's/>[[:space:]]*</></g')
    else
      front_expected=$(render_plist "$FRONT_LABEL" "$LOG_DIR/front.log" "$front_program" "$front_static" -- \
        "${env[@]}" "MESH_PORT=$port" \
        | sed -e ':a' -e 'N' -e '$!ba' -e 's/>[[:space:]]*</></g')
    fi
  fi
  SESSION_TYPE=$saved_session EXIT_TIMEOUT=$saved_timeout
  [[ $actual == "$expected" ]] \
    || refuse "$BACKEND_PLIST is not the legacy backend job this installer writes; it was left unchanged"
  if ((source_pair)); then
    [[ $(sed -e ':a' -e 'N' -e '$!ba' -e 's/>[[:space:]]*</></g' "$FRONT_PLIST") == "$front_expected" ]] \
      || refuse "$BACKEND_PLIST is not the legacy backend job this installer writes; it was left unchanged"
  fi
}

# Pair mode, before any change: the backend is ours to remove, and mesh-web is there.
mac_pair_checks() {
  mac_pair_check_backend
  ((PAIR_TARGET)) || return 0
  for plist in "$FRONT_PLIST"; do
    ! present "$plist" || [[ -f $plist && ! -L $plist ]] \
      || refuse "$plist is not a regular file (a symbolic link is refused); nothing was changed"
  done
  find_front
}

# Staged with the web job's plist (mac_stage_plists): FRONT_STAGED.
mac_pair_stage() {
  FRONT_STAGED=''
  ((PAIR_TARGET)) || return 0
  # On SIGTERM mesh-web cancels the running session actions within 10 s; launchd waits 30 s
  # before SIGKILL.
  EXIT_TIMEOUT=30 stage_plist "$FRONT_LABEL" "$LOG_DIR/front.log" "$FRONT" "$APP_ROOT/static" -- "${JOB_ENV[@]}" \
    "MESH_PORT=$PORT" ${OPAM_SWITCH:+"MESH_OPAM_SWITCH=$OPAM_SWITCH"}
  FRONT_STAGED=$STAGED
}

# Agents only (pair mode is refused for daemons). In pair mode mesh-web's plist replaces the web
# job's, whose text is kept for going back (mac_pair_switch_failed), and the backend plist of an
# earlier pair goes (mac_pair_restart has unloaded it); in standalone mode the pair's plists stay
# until the pair is unloaded (mac_pair_remove).
WEB_PLIST_TEXT='' BACKEND_PLIST_TEXT='' BACKEND_REMOVED=0
mac_pair_install() {
  mac_pair_check_backend
  ((PAIR_TARGET)) || { mv -f -- "$WEB_STAGED" "$WEB_PLIST"; return 0; }
  touch "$LOG_DIR/front.log" || refuse "cannot create the logs in $LOG_DIR"
  WEB_PLIST_TEXT=$(cat -- "$WEB_STAGED")
  mv -f -- "$FRONT_STAGED" "$FRONT_PLIST"
  if present "$BACKEND_PLIST"; then
    BACKEND_REMOVED=1
    BACKEND_PLIST_TEXT=$(cat -- "$BACKEND_PLIST")
  fi
  rm -f -- "$WEB_PLIST" "$WEB_STAGED" "$BACKEND_PLIST"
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
# before the backend of an earlier pair, the store's lock free, then mesh-web. Status 1 when the
# lock is still held.
mac_pair_restart() {
  boot_out "$FRONT_LABEL"
  boot_out "$BACKEND_LABEL"
  boot_out "$WEB_LABEL"
  store_lock_free "${MESH_CONF_DIR:-$PW_HOME/.config/session-mesh}" || return 1
  if ((PAIR_TARGET)); then
    if present "$BACKEND_PLIST"; then mac_pair_boot_in "$BACKEND_PLIST" || return 1; fi
    mac_pair_boot_in "$FRONT_PLIST" || return 1
  else
    mac_pair_boot_in "$WEB_PLIST" || return 1
  fi
}

# Standalone mode: the pair's plists go once the pair is unloaded.
mac_pair_remove() {
  ((PAIR_TARGET == 0)) || return 0
  mac_pair_present || return 0
  mac_pair_check_backend
  rm -f -- "$BACKEND_PLIST" "$FRONT_PLIST"
}

# A switch whose new mode does not answer: the mode it left is loaded again, then the run is
# refused; a run that took the pair by default (PAIR_DEFAULT: a first install or a migration) goes
# on in standalone mode instead (status 0). Nothing to do when this run does not switch.
mac_pair_switch_failed() {
  local wanted before
  ((PAIR_TARGET != PAIR_NOW)) || return 0
  wanted=$(pair_mode_name "$PAIR_TARGET") before=$(pair_mode_name "$PAIR_NOW")
  if ((NO_PYTHON && PAIR_NOW == 0)); then
    if [[ -n $WEB_PLIST_BEFORE ]]; then
      # Restart only the exact source web job that was already loaded. This is transactional
      # rollback after a failed migration, not a Python runtime path for successful installs.
      launchctl_in "$DOMAIN" bootout "$DOMAIN/$FRONT_LABEL" >/dev/null 2>&1 || true
      PAIR_TARGET=0 PAIR_DEFAULT=0 PAIR_MIGRATE=0
      mac_pair_remove
      { printf '%s\n' "$WEB_PLIST_BEFORE" > "$WEB_PLIST" && chmod 644 "$WEB_PLIST"; } \
        || refuse "cannot restore $WEB_PLIST"
      # The restored release-owned web job may execute through current/; put its release link
      # back before launchd tries to load the standalone plist.
      if ((SWITCH_FROM_RELEASE)); then source_restore_current; fi
      if ((WEB_WAS_LOADED)) && mac_legacy_web_job_owned; then
        mac_restart_web || true
        if health; then
          PAIR_NOT_KEPT="$wanted was not kept: it did not answer on 127.0.0.1:$PORT; the previously loaded standalone job was restored for rollback (logs: $LOG_DIR/web.log)"
          return 0
        fi
      fi
      PAIR_NOT_KEPT="$wanted was not kept: it did not answer on 127.0.0.1:$PORT; the previous standalone plist was restored, but it was not loaded or could not be restarted (logs: $LOG_DIR/web.log)"
      return 0
    fi
    # No Python server to go back to: the caller goes back to the installation this run replaced,
    # when there is one, else refuses with PAIR_NOT_KEPT (no_go_back).
    warn "$wanted did not answer on 127.0.0.1:$PORT, and ${RUN_ROOT:-this installation} has no Python server for $before (logs: $LOG_DIR/front.log)"
    PAIR_NOT_KEPT="$wanted was not kept: it did not answer on 127.0.0.1:$PORT, ${RUN_ROOT:-this installation} has no Python server for $before, and there is no earlier installation to go back to (logs: $LOG_DIR/front.log)"
    launchctl_in "$DOMAIN" bootout "$DOMAIN/$FRONT_LABEL" >/dev/null 2>&1 || true
    PAIR_TARGET=0 PAIR_DEFAULT=0 PAIR_MIGRATE=0
    mac_pair_remove
    return 0
  fi
  warn "the web server does not answer on 127.0.0.1:$PORT in $wanted: going back to $before"
  PAIR_TARGET=$PAIR_NOW
  if ((PAIR_TARGET)); then
    rm -f -- "$WEB_PLIST"
    if [[ -n $BACKEND_PLIST_TEXT ]]; then
      { printf '%s\n' "$BACKEND_PLIST_TEXT" > "$BACKEND_PLIST" && chmod 644 "$BACKEND_PLIST"; } \
        || refuse "cannot write $BACKEND_PLIST back"
    fi
  else
    { printf '%s\n' "$WEB_PLIST_TEXT" > "$WEB_PLIST" && chmod 644 "$WEB_PLIST"; } || refuse "cannot write $WEB_PLIST back"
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
    pair_default_off "$wanted did not answer on 127.0.0.1:$PORT (logs: $LOG_DIR/front.log)"
    PAIR_FELL_BACK=1
    return 0
  fi
  refuse "$wanted was not kept: it did not answer on 127.0.0.1:$PORT, and $before runs again (logs: $LOG_DIR/front.log)"
}

# After the web server answers.
mac_pair_report() {
  if ((PAIR_TARGET)); then
    if ((PAIR_MIGRATE)); then
      echo "moved from standalone mode to pair mode: same port, configuration directory and data (the token and the browsers signed in are kept)"
    fi
    ((BACKEND_REMOVED == 0)) || echo "removed $BACKEND_LABEL: mesh-web answers every route, no Python server runs behind it"
    echo "pair mode: mesh-web ($FRONT_LABEL) on 127.0.0.1:$PORT, no Python server; back to standalone: $INSTALL_COMMAND --pair disable"
  elif ((PAIR_NOW)); then
    echo "standalone mode: server.py ($WEB_LABEL) on 127.0.0.1:$PORT; the pair's jobs are removed"
  fi
}

# --uninstall: the pair's agents, mesh-web first.
mac_pair_uninstall() {
  mac_pair_check_backend
  boot_out "$FRONT_LABEL"
  boot_out "$BACKEND_LABEL"
  rm -f -- "$AGENT_DIR/$FRONT_LABEL.plist" "$AGENT_DIR/$BACKEND_LABEL.plist"
}
