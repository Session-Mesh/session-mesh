# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# Linux migration of settings on a legacy standalone session-mesh.service into native pair mode.
# Sourced by scripts/install-linux.sh. This deliberately accepts only a small, lossless subset:
# simple Environment= assignments and UMask=0077. Everything else is refused before mutation.

WEB_ENV=$HOME/.config/session-mesh/web.env
DROPIN_DIR=$UNIT_DIR/$UNIT.d
DROPIN_PLAN_READY=0 DROPIN_MIGRATED=0 DROPIN_HAD_ENV=0 DROPIN_HAD_CONFIG_DIR=0 DROPIN_HAD_CONFIG_ROOT=0 DROPIN_BACKUP=''
DROPIN_SRC=() DROPIN_ENV_NAMES=() DROPIN_ENV_VALUES=() DROPIN_ENV_LINES=()

dropin_systemd_unquote() {
  local encoded=$1 decoded='' i=0 char next
  while ((i < ${#encoded})); do
    char=${encoded:i:1}
    if [[ $char == '\\' || $char == % ]]; then
        ((i + 1 < ${#encoded})) || return 1
        next=${encoded:i+1:1}
        if [[ $char == '\\' ]]; then
          [[ $next == '\\' || $next == '"' ]] || return 1
        else
          [[ $next == % ]] || return 1
        fi
        decoded+=$next
        i=$((i + 2))
    else
      decoded+=$char
      i=$((i + 1))
    fi
  done
  printf '%s' "$decoded"
}

legacy_python_web_unit() {
  local exec python server encoded_python encoded_server line mesh_port='' normalized='' expected expected_old switch_line=''
  [[ ( $WEB_KIND == user || $WEB_KIND == legacy || $WEB_KIND == ours ) && -f $UNIT_DIR/$UNIT && ! -L $UNIT_DIR/$UNIT ]] || return 1
  if ! exec=$(single_exec "$UNIT_DIR/$UNIT"); then
    while IFS= read -r line || [[ -n $line ]]; do
      [[ $line =~ ^[[:space:]]*ExecStart[[:space:]]*=.*server\.py ]] \
        && dropin_refuse "$UNIT has a custom base-unit shape; adapt it to a known installer unit before migrating"
    done < "$UNIT_DIR/$UNIT"
    return 1
  fi
  if [[ ! $exec =~ ^:\"((\\.|[^\"\\])+)\"\ \"((\\.|[^\"\\])+/server\.py)\"$ ]]; then
    [[ $exec != *server.py* ]] || dropin_refuse "$UNIT has a custom base-unit shape; adapt it to a known installer unit before migrating"
    return 1
  fi
  encoded_python=${BASH_REMATCH[1]} encoded_server=${BASH_REMATCH[3]}
  python=$(dropin_systemd_unquote "$encoded_python") && server=$(dropin_systemd_unquote "$encoded_server") \
    || dropin_refuse "$UNIT has a non-canonical ExecStart quoting; adapt it to a known installer unit before migrating"
  [[ $(systemd_quote "$python") == "$encoded_python" && $(systemd_quote "$server") == "$encoded_server" ]] \
    || dropin_refuse "$UNIT has a non-canonical ExecStart quoting; adapt it to a known installer unit before migrating"
  [[ -x $python && -f $server ]] \
    || dropin_refuse "$UNIT is a Python standalone unit but its interpreter or server.py is missing; restore that runtime before migrating so rollback remains possible"
  # Only remove the unit when it still has the exact shape written by known installer versions.
  # Comments and blank lines are harmless; every active directive and its order must match.
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ ^[[:space:]]*([#\;].*)?$ ]] && continue
    if [[ $line =~ ^Environment=\"MESH_PORT=([0-9]+)\"$ ]]; then
      [[ -z $mesh_port ]] || break
      mesh_port=${BASH_REMATCH[1]}
    elif [[ $line == 'Environment="MESH_OPAM_SWITCH='*'"' ]]; then
      [[ $line =~ ^Environment=\"MESH_OPAM_SWITCH=((\\.|[^\"\\])*)\"$ && -z $switch_line ]] || break
      line=${BASH_REMATCH[1]}
      local decoded_switch
      decoded_switch=$(dropin_systemd_unquote "$line") || break
      [[ $(systemd_quote "$decoded_switch") == "$line" ]] || break
      line="Environment=\"MESH_OPAM_SWITCH=$line\""
      switch_line=$line
    fi
    normalized+="$line"$'\n'
  done < "$UNIT_DIR/$UNIT"
  expected=$'[Unit]\nDescription=session-mesh web terminal\nWants=session-mesh-pty.service\nAfter=network.target session-mesh-pty.service\n[Service]\n'
  expected+="ExecStart=$exec"$'\nEnvironment="MESH_PORT='
  # MESH_PORT is the only generated unit environment apart from the optional opam switch.
  [[ -n $mesh_port ]] || dropin_refuse "$UNIT has a custom base-unit shape; adapt it to a known installer unit before migrating"
  expected+="$mesh_port"$'"\n'
  [[ -z $switch_line ]] || expected+="$switch_line"$'\n'
  expected+=$'Restart=on-failure\n'
  expected_old=$expected
  expected+=$'RestartPreventExitStatus=75\n[Install]\nWantedBy=default.target\n'
  expected_old+=$'[Install]\nWantedBy=default.target\n'
  [[ $normalized == "$expected" || $normalized == "$expected_old" ]] \
    || dropin_refuse "$UNIT has a custom base-unit shape; adapt it to a known installer unit before migrating"
  # unit_kind labels any unit with drop-ins as user. This validated command is the exact
  # standalone rollback target, so retain its kind for failed-start recovery.
  [[ $WEB_KIND == ours ]] || WEB_KIND=legacy
}

dropin_refuse() { refuse "$1; nothing was changed"; }

dropin_sources() {
  local file seen=$'\n'
  DROPIN_SRC=()
  dropin_files "$WEB_DROPINS"
  for file in ${DROPIN_FILES[@]+"${DROPIN_FILES[@]}"} "$DROPIN_DIR"/*.conf; do
    [[ -e $file || -L $file ]] || continue
    [[ $seen != *$'\n'"$file"$'\n'* ]] || continue
    seen+="$file"$'\n'
    [[ ${file%/*} == "$DROPIN_DIR" && -f $file && ! -L $DROPIN_DIR && ! -L $file && -O $file ]] \
      || dropin_refuse "$file is outside $DROPIN_DIR or is not a regular file owned by this account; move it into the unit drop-in directory or remove it"
    DROPIN_SRC+=("$file")
  done
}

dropin_env_line() {
  local name=$1 value=$2
  [[ $name =~ ^[A-Za-z_][A-Za-z0-9_]*$ && $value =~ ^[A-Za-z0-9_./:@+=~-]*$ ]] \
    || dropin_refuse "Environment=$name contains syntax this migration cannot preserve; use simple NAME=VALUE assignments"
  case $name in MESH_FRONT|MESH_FRONT_OWNS_STATE) dropin_refuse "$name is managed by the native pair" ;; esac
  if [[ $name == MESH_PORT ]]; then
    [[ $value == "$PORT" ]] || dropin_refuse "drop-in MESH_PORT=$value differs from the port this run uses, $PORT"
    return 0
  fi
  if [[ $name == MESH_OPAM_SWITCH ]]; then
    [[ -n $RUN_ROOT$MESH_RELEASE_TAG || $value == "${OPAM_SWITCH:-}" ]] \
      || dropin_refuse "drop-in MESH_OPAM_SWITCH differs from the switch this source install uses"
    [[ -n $RUN_ROOT$MESH_RELEASE_TAG ]] || return 0
  fi
  local i
  for i in "${!DROPIN_ENV_NAMES[@]}"; do
    [[ ${DROPIN_ENV_NAMES[i]} != "$name" ]] || { DROPIN_ENV_VALUES[i]=$value; return 0; }
  done
  DROPIN_ENV_NAMES+=("$name") DROPIN_ENV_VALUES+=("$value")
}

dropin_check_existing_env() {
  local i line existing name value found
  if [[ -e $WEB_ENV || -L $WEB_ENV ]]; then
    [[ -f $WEB_ENV && ! -L $WEB_ENV && -O $WEB_ENV ]] \
      || dropin_refuse "$WEB_ENV is not a regular file owned by this account"
  fi
  DROPIN_ENV_LINES=()
  for i in "${!DROPIN_ENV_NAMES[@]}"; do
    name=${DROPIN_ENV_NAMES[i]} value=${DROPIN_ENV_VALUES[i]} existing='' found=0
    if [[ -f $WEB_ENV ]]; then
      while IFS= read -r line || [[ -n $line ]]; do
        [[ $line != "$name="* ]] || { existing=${line#*=}; found=1; }
      done < "$WEB_ENV"
    fi
    if ((found)); then
      [[ $existing == "$value" ]] || dropin_refuse "$WEB_ENV already sets $name to a different value"
    else
      DROPIN_ENV_LINES+=("$name=$value")
    fi
  done
}

# Parse every active drop-in before mutation. Continuations, quoting, specifiers and unknown
# directives are refused rather than approximated.
plan_legacy_web_dropins() {
  local file raw section='' line number
  DROPIN_PLAN_READY=0 DROPIN_ENV_NAMES=() DROPIN_ENV_VALUES=() DROPIN_SRC=()
  ((NO_PYTHON)) || return 0
  # The first stage of a standalone --upgrade still reports the current mode. Its second
  # stage selects the native pair, so validate the rollback target before downloading it.
  if (( ! PAIR_TARGET )); then
    ((UPGRADE && ! PAIR_NOW)) && [[ -z $UPGRADE_FROM$PAIR_ACTION ]] || return 0
  fi
  legacy_python_web_unit || return 0
  dropin_sources
  ((${#DROPIN_SRC[@]})) || return 0
  for file in "${DROPIN_SRC[@]}"; do
    section=''
    number=0
    while IFS= read -r raw || [[ -n $raw ]]; do
      number=$((number + 1))
      [[ ! $raw =~ ^[[:space:]]*([#\;].*)?$ ]] || continue
      line=${raw#"${raw%%[![:space:]]*}"}
      if [[ $line =~ ^\[([^]]+)\]$ ]]; then
        section=${BASH_REMATCH[1]}
        [[ $section == Service ]] || dropin_refuse "$file:$number uses unsupported section [$section]"
        continue
      fi
      [[ $section == Service && $line != *'\'* && $line != *%* && ! $line =~ [[:cntrl:]] ]] \
        || dropin_refuse "$file:$number is not a simple [Service] setting"
      if [[ $line =~ ^Environment=([A-Za-z_][A-Za-z0-9_]*)=([^[:space:]\"\']*)$ ]]; then
        dropin_env_line "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
      elif [[ $line == UMask=0077 || $line == UMask=077 ]]; then
        : # Native pair web unit uses UMask=0077.
      else
        dropin_refuse "$file:$number uses an unsupported setting; supported settings are simple Environment=NAME=VALUE and UMask=0077"
      fi
    done < "$file"
  done
  dropin_check_existing_env
  DROPIN_PLAN_READY=1
}

confirm_legacy_web_dropins() {
  if ((DROPIN_PLAN_READY)); then
    ((MIGRATE_DROPINS)) || dropin_refuse "$UNIT has settings that pair mode does not read; review the migration and rerun with --migrate-dropins"
    return 0
  fi
  if ((NO_PYTHON && PAIR_TARGET)) && [[ -n $WEB_DROPINS ]]; then
    dropin_refuse "$UNIT has drop-ins but its base unit is not a known standalone unit; adapt it by hand before migrating to pair mode"
  fi
  if ((NO_PYTHON && PAIR_TARGET)) && [[ $WEB_KIND == user && -f $UNIT_DIR/$UNIT && ! -L $UNIT_DIR/$UNIT ]]; then
    dropin_refuse "$UNIT is not a known standalone unit written by this installer; adapt it by hand before migrating to pair mode"
  fi
}

dropin_backup_dir() {
  local dir=$UNIT_DIR/$UNIT.d.pre-pair n=1
  while [[ -e $dir || -L $dir ]]; do dir=$UNIT_DIR/$UNIT.d.pre-pair.$n; n=$((n + 1)); done
  printf '%s' "$dir"
}

discard_legacy_web_backup() {
  rm -f -- "$DROPIN_BACKUP/unit.before" "$DROPIN_BACKUP/web.env.before"
  rmdir -- "$DROPIN_BACKUP" 2>/dev/null || true
}

# Move the drop-ins and append their environment to web.env before removing the legacy unit.
apply_legacy_web_dropins() {
  local file
  ((DROPIN_PLAN_READY)) || return 0
  DROPIN_BACKUP=$(dropin_backup_dir)
  mkdir -m 700 -- "$DROPIN_BACKUP" || dropin_refuse "cannot create $DROPIN_BACKUP"
  DROPIN_MIGRATED=0 DROPIN_HAD_ENV=0 DROPIN_HAD_CONFIG_DIR=0 DROPIN_HAD_CONFIG_ROOT=0
  [[ ! -e $WEB_ENV ]] || DROPIN_HAD_ENV=1
  [[ ! -d ${WEB_ENV%/*} ]] || DROPIN_HAD_CONFIG_DIR=1
  [[ ! -d ${WEB_ENV%/*/*} ]] || DROPIN_HAD_CONFIG_ROOT=1
  cp -p -- "$UNIT_DIR/$UNIT" "$DROPIN_BACKUP/unit.before" \
    || { discard_legacy_web_backup; dropin_refuse "cannot back up $UNIT_DIR/$UNIT"; }
  if ((DROPIN_HAD_ENV)); then
    cp -p -- "$WEB_ENV" "$DROPIN_BACKUP/web.env.before" || { discard_legacy_web_backup; dropin_refuse "cannot back up $WEB_ENV"; }
  fi
  DROPIN_MIGRATED=1
  if ((${#DROPIN_ENV_LINES[@]})); then
    (umask 077; mkdir -p -- "${WEB_ENV%/*}") || { restore_legacy_web_dropins; dropin_refuse "cannot create ${WEB_ENV%/*}"; }
    for file in "${DROPIN_SRC[@]}"; do mv -- "$file" "$DROPIN_BACKUP/" || { restore_legacy_web_dropins; dropin_refuse "cannot move $file"; }; done
    { [[ ! -s $WEB_ENV ]] || printf '\n'; printf '# Migrated from %s by install.sh\n' "${DROPIN_SRC[0]}"; printf '%s\n' "${DROPIN_ENV_LINES[@]}"; } >> "$WEB_ENV" \
      || { restore_legacy_web_dropins; dropin_refuse "cannot append to $WEB_ENV"; }
    chmod 600 "$WEB_ENV" || { restore_legacy_web_dropins; dropin_refuse "cannot secure $WEB_ENV"; }
  else
    for file in "${DROPIN_SRC[@]}"; do mv -- "$file" "$DROPIN_BACKUP/" || { restore_legacy_web_dropins; dropin_refuse "cannot move $file"; }; done
  fi
  rmdir -- "$DROPIN_DIR" 2>/dev/null || true
}

restore_legacy_web_dropins() {
  local file
  ((DROPIN_MIGRATED)) || return 0
  DROPIN_MIGRATED=0
  mkdir -p -- "$DROPIN_DIR"
  for file in "${DROPIN_SRC[@]}"; do
    [[ ! -e $DROPIN_BACKUP/${file##*/} ]] || mv -f -- "$DROPIN_BACKUP/${file##*/}" "$file"
  done
  if ((DROPIN_HAD_ENV)); then
    [[ ! -e $DROPIN_BACKUP/web.env.before ]] || mv -f -- "$DROPIN_BACKUP/web.env.before" "$WEB_ENV"
  elif ((${#DROPIN_ENV_LINES[@]})); then
    rm -f -- "$WEB_ENV"
  fi
  ((DROPIN_HAD_CONFIG_DIR)) || rmdir -- "${WEB_ENV%/*}" 2>/dev/null || true
  ((DROPIN_HAD_CONFIG_ROOT)) || rmdir -- "${WEB_ENV%/*/*}" 2>/dev/null || true
  rmdir -- "$DROPIN_DIR" 2>/dev/null || true
  rmdir -- "$DROPIN_BACKUP" 2>/dev/null || true
  systemctl --user daemon-reload || true
}
