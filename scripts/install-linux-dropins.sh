# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

# shellcheck shell=bash disable=SC2034,SC2153,SC2154 # shares its variables with scripts/install-linux.sh and install.sh
# session-mesh installer, Linux: the drop-ins of session-mesh.service when the account moves to pair
# mode. Sourced by scripts/install-linux.sh; never run on its own. Written for bash 3.2 (indexed
# arrays only), as the other installer files.
#
# Pair mode runs session-mesh-web.service and session-mesh-backend.service, which take no drop-in:
# what a drop-in of session-mesh.service sets (systemctl --user edit) would not reach them. Before
# any change, plan_web_dropins reads every line of every drop-in in ~/.config/systemd/user/
# session-mesh.service.d/ and says where each goes:
#   Environment=NAME=VALUE   ~/.config/session-mesh/web.env, which both pair units read
#   Environment=MESH_PORT=N  the port the installer writes into every unit (installed_port)
#   UMask=0077               already set by the pair's units
#   UnsetEnvironment=NAME    already unset by the units for a session-scoped name (SESSION_UNSET);
#                            any other name is shown as not carried (the user manager does not set
#                            it now, though the pair would inherit it if it did later), and refused
#                            when the user manager sets it now
# Anything else (ExecStart=, EnvironmentFile=, other directives, systemd specifiers, escapes) is
# refused, listed, before any change; --migrate-dropins never overrides that refusal.
# confirm_web_dropins shows the plan, then asks on a terminal; without a terminal it needs
# --migrate-dropins, else it refuses before any change. dropin_apply moves the drop-in files into
# a backup directory (session-mesh.service.d.pre-pair) and appends to web.env; dropin_restore puts
# both back when the pair does not answer, before standalone mode starts again.

WEB_ENV=$HOME/.config/session-mesh/web.env
DROPIN_DIR=$UNIT_DIR/$UNIT.d
# The names every running web unit unsets (systemd/*.service.in, UnsetEnvironment=; render_unit
# for session-mesh.service, in standalone mode only): those of a mesh
# session, which a user manager may import (systemctl --user import-environment,
# dbus-update-activation-environment) from a shell opened in a session. Not MESH_LAUNCH_SETTINGS,
# MESH_ALLOW_NON_LOOPBACK or MESH_TRUST_PROXY: they configure the web server, possibly from web.env,
# and systemd applies UnsetEnvironment= after EnvironmentFile=.
SESSION_VARIABLES='DECK_SESSION DECK_SESSION_TOKEN DECK_HOST DECK_PORT MESH_SESSION MESH_SESSION_TOKEN'
SESSION_UNSET=" $SESSION_VARIABLES "

# The plan (plan_web_dropins). DROPIN_PLAN_READY=1: there are drop-ins and every line can be
# carried. DROPIN_SRC: the files, in systemd's order. DROPIN_ROWS: the preview, one entry per line
# printed. DROPIN_ENV_NAMES/VALUES/ROW: the final assignment of each variable for web.env and the
# preview row that shows it. DROPIN_ENV_LINES: the lines appended to web.env. DROPIN_BAD: the lines
# that cannot be carried, as "<file>:<n>: <line> (<reason>)".
DROPIN_PLAN_READY=0 DROPIN_MIGRATED=0 DROPIN_BACKUP='' DROPIN_HAD_ENV=0 DROPIN_CONF_DIR='' DROPIN_ENV_KEPT=0
DROPIN_SRC=() DROPIN_ROWS=() DROPIN_ENV_NAMES=() DROPIN_ENV_VALUES=() DROPIN_ENV_ROW=() DROPIN_ENV_LINES=() DROPIN_BAD=()
DROPIN_UNSET_NAMES=() DROPIN_UNSET_ROW=() DROPIN_UNSET_WHERE=() DROPIN_WORDS=() DROPIN_WHY=''

# A predicate shared with check_overriding_dropins: a release, bundle or switching install rewrites
# the units with its own command and environment, so it refuses a drop-in even in standalone mode.
dropins_refused_here() {
  [[ -n $MESH_RELEASE_TAG || -n $RUN_ROOT ]] || ((SWITCH_FROM_BUNDLE || SWITCH_FROM_RELEASE))
}

# Directory $1 holds a drop-in systemd reads (*.conf).
has_conf_dropins() {
  local entry
  for entry in "$1"/*.conf; do
    if [[ -e $entry || -L $entry ]]; then return 0; fi
  done
  return 1
}

# Splits the value of an Environment= or UnsetEnvironment= line into DROPIN_WORDS as systemd does:
# blanks separate words, "..." and '...' group text, also inside a word (A="b c" is A=b c), %% is
# a %. Fails, with DROPIN_WHY, on what the installer does not carry: another systemd specifier
# (%h, %u, ...), a backslash (C escapes), a control character, an unclosed quote.
dropin_tokenize() {
  local text=$1 i=0 n=${#1} c quote='' word='' started=0
  DROPIN_WORDS=() DROPIN_WHY=''
  if [[ ${text//$'\t'/ } =~ [[:cntrl:]] ]]; then DROPIN_WHY='a control character'; return 1; fi
  while ((i < n)); do
    c=${text:i:1}
    i=$((i + 1))
    # shellcheck disable=SC1003 # a backslash, meant literally
    if [[ $c == '\' ]]; then DROPIN_WHY='a backslash escape, which the installer does not carry'; return 1; fi
    if [[ $c == % ]]; then
      if [[ ${text:i:1} == % ]]; then word+=%; started=1; i=$((i + 1)); continue; fi
      DROPIN_WHY="the systemd specifier %${text:i:1}, which the installer does not expand"
      return 1
    fi
    if [[ -n $quote ]]; then
      if [[ $c == "$quote" ]]; then quote=''; else word+=$c; fi
      continue
    fi
    case $c in
      ' ' | $'\t')
        if ((started)); then DROPIN_WORDS+=("$word"); word='' started=0; fi ;;
      '"' | "'") quote=$c started=1 ;;
      *) word+=$c started=1 ;;
    esac
  done
  if [[ -n $quote ]]; then DROPIN_WHY='an unclosed quote'; return 1; fi
  if ((started)); then DROPIN_WORDS+=("$word"); fi
  return 0
}

# The line written into web.env for NAME=VALUE: unquoted when the value is plain, else in single
# quotes, which systemd's environment-file parser takes literally. Fails on a value it cannot
# write that way (a single quote, a control character).
dropin_env_line() {
  if [[ $2 =~ ^[A-Za-z0-9_./:,@+=%~-]*$ ]]; then printf '%s=%s' "$1" "$2"; return 0; fi
  [[ $2 != *"'"* && ! $2 =~ [[:cntrl:]] ]] || return 1
  printf "%s='%s'" "$1" "$2"
}

dropin_bad() { DROPIN_BAD+=("$1: $2 ($3)"); }
dropin_row() { DROPIN_ROWS+=("$1"); }

# One Environment= assignment NAME=VALUE of $3 (file:line), shown under the line $4.
dropin_assignment() {
  local word=$1 where=$2 name value k
  if [[ ! $word =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
    dropin_bad "$where" "$3" "'$word' is not NAME=VALUE"
    return 0
  fi
  name=${BASH_REMATCH[1]} value=${BASH_REMATCH[2]}
  case $name in
    MESH_PORT)
      if [[ $value == "$PORT" ]]; then
        dropin_row "         -> the port of every unit (MESH_PORT=$PORT)"
      else
        dropin_bad "$where" "$3" "MESH_PORT=$value is not the port this run uses, $PORT"
      fi ;;
    MESH_OPAM_SWITCH)
      # A release or bundle install writes no MESH_OPAM_SWITCH into its units: the drop-in's goes to
      # web.env like any variable (both stages of --upgrade agree). A source install writes its own.
      if [[ -n $RUN_ROOT$MESH_RELEASE_TAG ]]; then
        dropin_env_assignment "$name" "$value" "$where" "$3"
      elif [[ -n $OPAM_SWITCH && $value == "$OPAM_SWITCH" ]]; then
        dropin_row "         -> already in the units (MESH_OPAM_SWITCH=$OPAM_SWITCH)"
      else
        dropin_bad "$where" "$3" "the units of this install set MESH_OPAM_SWITCH themselves; rerun with MESH_OPAM_SWITCH=$value in the environment"
      fi ;;
    MESH_FRONT | MESH_FRONT_OWNS_STATE)
      dropin_bad "$where" "$3" "$name is set by the pair's units" ;;
    *) dropin_env_assignment "$name" "$value" "$where" "$3" ;;
  esac
}

# NAME=VALUE ($1, $2) of $3 (file:line, logical line $4) for web.env; a later one replaces it.
dropin_env_assignment() {
  local name=$1 value=$2 where=$3 k
  dropin_env_line "$name" "$value" >/dev/null \
    || { dropin_bad "$where" "$4" "the value of $name holds a single quote or a control character, which web.env cannot carry"; return 0; }
  for k in ${DROPIN_ENV_NAMES[@]+"${!DROPIN_ENV_NAMES[@]}"}; do
    [[ ${DROPIN_ENV_NAMES[k]} == "$name" ]] || continue
    DROPIN_ROWS[DROPIN_ENV_ROW[k]]="         -> replaced by $where"
    DROPIN_ENV_VALUES[k]=$value DROPIN_ENV_ROW[k]=${#DROPIN_ROWS[@]}
    dropin_row "         -> web.env: $name=$value"
    return 0
  done
  DROPIN_ENV_NAMES+=("$name") DROPIN_ENV_VALUES+=("$value") DROPIN_ENV_ROW+=("${#DROPIN_ROWS[@]}")
  dropin_row "         -> web.env: $name=$value"
}

# One setting KEY=VALUE of a drop-in, the logical line $3 at $4 (file:line).
dropin_setting() {
  local key=$1 value=$2 line=$3 where=$4 word
  case $key in
    Environment)
      if [[ -z $value ]]; then
        dropin_bad "$where" "$line" "an empty Environment= also clears the installer's own MESH_PORT and MESH_OPAM_SWITCH, which pair units cannot do"
        return 0
      fi
      dropin_tokenize "$value" || { dropin_bad "$where" "$line" "$DROPIN_WHY"; return 0; }
      dropin_row "      ${where##*:}: $line"
      for word in ${DROPIN_WORDS[@]+"${DROPIN_WORDS[@]}"}; do dropin_assignment "$word" "$where" "$line"; done ;;
    UnsetEnvironment)
      [[ -n $value ]] || { dropin_bad "$where" "$line" "an empty UnsetEnvironment= is not carried"; return 0; }
      dropin_tokenize "$value" || { dropin_bad "$where" "$line" "$DROPIN_WHY"; return 0; }
      dropin_row "      ${where##*:}: $line"
      for word in ${DROPIN_WORDS[@]+"${DROPIN_WORDS[@]}"}; do
        if [[ ! $word =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
          dropin_bad "$where" "$line" "UnsetEnvironment=$word is not carried: pair units cannot unset a NAME=VALUE pair"
          continue
        fi
        DROPIN_UNSET_NAMES+=("$word") DROPIN_UNSET_ROW+=("${#DROPIN_ROWS[@]}") DROPIN_UNSET_WHERE+=("$where")
        dropin_row "         -> $word: (checked below)"
      done ;;
    UMask)
      case $value in
        0077 | 077) dropin_row "      ${where##*:}: $line"
          dropin_row "         -> already set by the pair's units (UMask=0077)" ;;
        *) dropin_bad "$where" "$line" "the pair's units use UMask=0077" ;;
      esac ;;
    ExecStart | ExecStartPre | ExecStartPost | ExecCondition | ExecStop | ExecStopPost | ExecReload)
      dropin_bad "$where" "$line" "sets the web server's command; pair mode runs mesh-web" ;;
    EnvironmentFile)
      dropin_bad "$where" "$line" "the installer does not read that file; copy its lines into $WEB_ENV yourself" ;;
    *)
      dropin_bad "$where" "$line" "$key= is not carried to pair mode" ;;
  esac
}

# Reads drop-in $1 into the plan: comments and blank lines skipped, continuations joined (the
# backslash becomes a blank, as in systemd), only [Service] settings.
dropin_read_file() {
  local file=$1 raw line='' number=0 first=0 section='' continued=0
  dropin_row "    $file"
  while IFS= read -r raw || [[ -n $raw ]]; do
    number=$((number + 1))
    if ((continued)); then
      if [[ $raw =~ ^[[:space:]]*[#\;] ]]; then
        dropin_bad "$file:$first" "$line" "a comment inside a continued line"
        line='' continued=0
        continue
      fi
      line+=$raw
    else
      [[ ! $raw =~ ^[[:space:]]*([#\;].*)?$ ]] || continue
      line=$raw first=$number
    fi
    # shellcheck disable=SC1003 # a backslash, meant literally
    if [[ $line == *'\' ]]; then line="${line%\\} " continued=1; continue; fi
    continued=0
    # Leading and trailing blanks.
    line=${line#"${line%%[![:space:]]*}"}
    line=${line%"${line##*[![:space:]]}"}
    if [[ $line =~ ^\[([^]]*)\]$ ]]; then section=${BASH_REMATCH[1]}; continue; fi
    if [[ ! $line =~ ^([A-Za-z][A-Za-z0-9]*)[[:space:]]*=[[:space:]]*(.*)$ ]]; then
      dropin_bad "$file:$first" "$line" "not a setting systemd reads"
      continue
    fi
    if [[ -z $section ]]; then dropin_bad "$file:$first" "$line" "a setting before any section"; continue; fi
    if [[ $section != Service ]]; then dropin_bad "$file:$first" "$line" "[$section] settings are not carried to pair mode"; continue; fi
    dropin_setting "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "$line" "$file:$first"
  done < "$file"
  ((continued == 0)) || dropin_bad "$file:$first" "$line" "the file ends inside a continued line"
}

# UnsetEnvironment= names, once every assignment is known: refused when this plan also sets the
# name; already unset by the units for a session-scoped name; otherwise refused when the user
# manager sets it now (the pair's units could not unset it), else shown as not carried: it has no
# effect now, and the preview says that the pair would inherit it if the manager set it later.
dropin_check_unsets() {
  local k j name shown manager_ok=1 manager=' '
  ((${#DROPIN_UNSET_NAMES[@]})) || return 0
  if shown=$(systemctl --user show-environment 2>/dev/null); then
    while IFS= read -r j; do [[ -z $j ]] || manager+="${j%%=*} "; done <<< "$shown"
  else
    manager_ok=0
  fi
  for k in "${!DROPIN_UNSET_NAMES[@]}"; do
    name=${DROPIN_UNSET_NAMES[k]}
    for j in ${DROPIN_ENV_NAMES[@]+"${DROPIN_ENV_NAMES[@]}"}; do
      if [[ $j == "$name" ]]; then
        dropin_bad "${DROPIN_UNSET_WHERE[k]}" "UnsetEnvironment=$name" "the drop-ins both set and unset $name"
        continue 2
      fi
    done
    if [[ $SESSION_UNSET == *" $name "* ]]; then
      DROPIN_ROWS[DROPIN_UNSET_ROW[k]]="         -> $name: already unset by the pair's units"
    elif ((manager_ok == 0)); then
      dropin_bad "${DROPIN_UNSET_WHERE[k]}" "UnsetEnvironment=$name" "cannot check the user manager's environment (systemctl --user show-environment failed)"
    elif [[ $manager == *" $name "* ]]; then
      dropin_bad "${DROPIN_UNSET_WHERE[k]}" "UnsetEnvironment=$name" "the user manager sets $name and pair units cannot unset it: run systemctl --user unset-environment $name, then rerun"
    else
      DROPIN_ROWS[DROPIN_UNSET_ROW[k]]="         -> $name: not carried; the user manager does not set it now, but the pair's units would inherit it if the manager set it later (they cannot unset it)"
    fi
  done
}

# The value of a web.env line's right-hand side as systemd reads a simple one: '...' literally,
# "..." without escapes or expansions, else as written.
web_env_value() {
  local text=$1
  if [[ $text =~ ^\'([^\']*)\'$ ]]; then printf '%s' "${BASH_REMATCH[1]}"
  elif [[ $text =~ ^\"([^\"\\\$\`]*)\"$ ]]; then printf '%s' "${BASH_REMATCH[1]}"
  else printf '%s' "$text"; fi
}

# web.env as it is: a regular file of this account when it exists. Each planned line already there
# (the last assignment of its name, byte for byte) is skipped; a name it sets to another value is
# refused. Fills DROPIN_ENV_LINES.
web_env_check() {
  local k name value line existing raw
  DROPIN_ENV_LINES=() DROPIN_ENV_KEPT=0
  if [[ -e $WEB_ENV || -L $WEB_ENV ]]; then
    if [[ -L $WEB_ENV || ! -f $WEB_ENV || ! -O $WEB_ENV ]]; then
      DROPIN_BAD+=("$WEB_ENV: not a regular file of this account (a symbolic link is refused); the installer only appends to its own")
      return 0
    fi
  fi
  for k in ${DROPIN_ENV_NAMES[@]+"${!DROPIN_ENV_NAMES[@]}"}; do
    name=${DROPIN_ENV_NAMES[k]} value=${DROPIN_ENV_VALUES[k]}
    line=$(dropin_env_line "$name" "$value")
    existing=''
    if [[ -f $WEB_ENV ]]; then
      while IFS= read -r raw || [[ -n $raw ]]; do
        raw=${raw#"${raw%%[![:space:]]*}"}
        raw=${raw%"${raw##*[![:space:]]}"}
        [[ $raw != "$name="* ]] || existing=$raw
      done < "$WEB_ENV"
    fi
    if [[ -z $existing ]]; then
      DROPIN_ENV_LINES+=("$line")
    elif [[ $existing == "$line" ]] || [[ $(web_env_value "${existing#*=}") == "$value" ]]; then
      DROPIN_ROWS[DROPIN_ENV_ROW[k]]="         -> already in web.env: $line"
      DROPIN_ENV_KEPT=$((DROPIN_ENV_KEPT + 1))
    else
      DROPIN_BAD+=("$WEB_ENV already sets $name to another value than the drop-ins do: make them agree (edit one of them), then rerun")
    fi
  done
}

# The files to move: those systemd reads for the unit (DropInPaths, in its order), then any *.conf
# of DROPIN_DIR it did not list. Each must be a regular file of this account directly in
# DROPIN_DIR: the installer moves only those.
dropin_sources() {
  local file seen=$'\n'
  DROPIN_SRC=()
  dropin_files "$WEB_DROPINS"
  for file in ${DROPIN_FILES[@]+"${DROPIN_FILES[@]}"} "$DROPIN_DIR"/*.conf; do
    [[ -e $file || -L $file ]] || continue
    [[ $seen != *$'\n'"$file"$'\n'* ]] || continue
    seen+="$file"$'\n'
    # A drop-in for every service (service.d) or for every unit named session-* (session-.service.d)
    # applies to the pair's units as well: nothing to carry.
    case ${file%/*} in */service.d | */session-.service.d) continue ;; esac
    if [[ ${file%/*} != "$DROPIN_DIR" ]]; then
      DROPIN_BAD+=("$file: a drop-in outside $DROPIN_DIR; the installer moves only the drop-ins there: remove it or move its settings into a file there, run systemctl --user daemon-reload, then rerun")
    elif [[ -L $DROPIN_DIR || -L $file || ! -f $file || ! -O $file ]]; then
      DROPIN_BAD+=("$file: not a regular file of this account (a symbolic link is refused); the installer moves only those")
    else
      DROPIN_SRC+=("$file")
    fi
  done
}

# The backup directory dropin_apply will create (systemd does not read that name).
dropin_backup_dir() {
  local dir=$UNIT_DIR/$UNIT.d.pre-pair n=1
  while [[ -e $dir || -L $dir ]]; do dir=$UNIT_DIR/$UNIT.d.pre-pair.$n; n=$((n + 1)); done
  printf '%s' "$dir"
}

# What a refusal leaves, and the way to keep standalone mode for now when there is one (a source
# install: release, bundle and switching installs refuse a drop-in in standalone mode too).
dropin_state() {
  if ((DROPIN_FIRST_STAGE)); then printf '%s' 'nothing was changed'; else dropin_refusal_state; fi
}
dropin_keep_hint() {
  dropins_refused_here && return 0
  printf ' To keep standalone mode and the drop-ins for now: %s --pair disable (standalone mode goes away with server.py).' "$INSTALL_COMMAND_HINT"
}
# The command to rerun: the installed installer when it is the one running, else "this installer"
# (a release install whose release is not current yet).
dropin_rerun_command() {
  local command=$INSTALL_COMMAND_HINT
  if ((UPGRADE)); then printf '%s --upgrade' "$CURRENT/install.sh"; return 0; fi
  if [[ -n $MESH_RELEASE_TAG && $(link_tag "$CURRENT") != "$MESH_RELEASE_TAG" ]]; then command='this installer'; fi
  [[ $PAIR_ACTION != enable ]] || command+=' --pair enable'
  printf '%s' "$command"
}

# Reads and classifies the drop-ins; refuses, before any change, when one line cannot be carried.
# Sets DROPIN_PLAN_READY=1 when there are drop-ins to move. Changes nothing.
DROPIN_FIRST_STAGE=0
plan_web_dropins() {
  local file k
  DROPIN_PLAN_READY=0 DROPIN_ROWS=() DROPIN_BAD=() DROPIN_ENV_NAMES=() DROPIN_ENV_VALUES=() DROPIN_ENV_ROW=()
  DROPIN_UNSET_NAMES=() DROPIN_UNSET_ROW=() DROPIN_UNSET_WHERE=() DROPIN_CONF_DIR=''
  dropin_sources
  if ((${#DROPIN_SRC[@]} == 0 && ${#DROPIN_BAD[@]} == 0)); then return 0; fi
  for file in ${DROPIN_SRC[@]+"${DROPIN_SRC[@]}"}; do dropin_read_file "$file"; done
  dropin_check_unsets
  web_env_check
  if ((${#DROPIN_BAD[@]})); then
    local list='' item
    for item in "${DROPIN_BAD[@]}"; do list+=$'\n'"  $item"; done
    refuse "these settings of $UNIT's drop-ins cannot be carried to pair mode, whose units take no drop-in:$list
Move them aside (for a whole file: mv -- FILE FILE.disabled), run systemctl --user daemon-reload, then rerun (--migrate-dropins does not override this refusal); $(dropin_state).$(dropin_keep_hint)"
  fi
  for k in ${DROPIN_ENV_NAMES[@]+"${!DROPIN_ENV_NAMES[@]}"}; do
    [[ ${DROPIN_ENV_NAMES[k]} != MESH_CONF_DIR ]] || DROPIN_CONF_DIR=${DROPIN_ENV_VALUES[k]}
  done
  DROPIN_PLAN_READY=1
}

# The plan, on stdout.
dropin_preview() {
  local row what
  step "Drop-ins of $UNIT (pair mode does not read them)"
  for row in "${DROPIN_ROWS[@]}"; do printf '%s\n' "$row"; done
  if ((${#DROPIN_ENV_LINES[@]})); then
    if [[ -f $WEB_ENV ]]; then what="${#DROPIN_ENV_LINES[@]} line(s) appended"; else what="created with ${#DROPIN_ENV_LINES[@]} line(s)"; fi
    ((DROPIN_ENV_KEPT == 0)) || what+="; $DROPIN_ENV_KEPT already there"
    echo "    web.env: $WEB_ENV ($what)"
  elif ((DROPIN_ENV_KEPT)); then
    echo "    web.env: $WEB_ENV (unchanged; $DROPIN_ENV_KEPT line(s) already there)"
  fi
  echo "    backup: the drop-in files move to $(dropin_backup_dir); then systemd is reloaded and pair mode starts (if it does not answer, they come back with standalone mode)"
}

# Before the first change: the plan shown, then a yes on a terminal or --migrate-dropins; anything
# else refuses with the ways forward.
confirm_web_dropins() {
  local refusal
  ((DROPIN_PLAN_READY)) || return 0
  dropin_preview
  ((MIGRATE_DROPINS == 0)) || return 0
  refusal="$UNIT has drop-ins that pair mode does not read (listed above); $(dropin_state). To move them and switch: rerun on a terminal and answer yes, or rerun $(dropin_rerun_command) with --migrate-dropins.$(dropin_keep_hint)"
  if [[ -t 0 ]]; then
    ask_yes_no "Move these settings and switch to pair mode? [y/N] " && return 0
    refuse "drop-ins not moved: $refusal"
  fi
  refuse "$refusal"
}

# --upgrade, first stage (require_own_units): a web unit that is the installer's own but for its
# drop-ins may be upgraded when the drop-ins can be carried, and the second stage may move them: on
# a terminal it asks, else --migrate-dropins. Refuses before anything is downloaded otherwise.
web_dropins_ok_for_upgrade() {
  ((DROPIN_PLAN_READY == 0)) || return 0
  DROPIN_FIRST_STAGE=1
  plan_web_dropins
  DROPIN_FIRST_STAGE=0
  ((DROPIN_PLAN_READY)) || return 1
  if ((MIGRATE_DROPINS == 0)) && [[ ! -t 0 ]]; then
    dropin_preview
    refuse "$UNIT has drop-ins that pair mode does not read (listed above), and the upgrade moves to pair mode; nothing was changed. To move them: rerun on a terminal (the new release's installer asks), or rerun $CURRENT/install.sh --upgrade with --migrate-dropins."
  fi
  return 0
}

# Before any change: the directory of web.env can take the new file (dropin_apply writes it there
# before it moves a drop-in). Refuses otherwise.
dropin_check_writable() {
  local dir=${WEB_ENV%/*} probe
  ((DROPIN_PLAN_READY && ${#DROPIN_ENV_LINES[@]})) || return 0
  if [[ -d $dir ]]; then
    probe=$(mktemp "$dir/.web.env.XXXXXXXX" 2>/dev/null) && rm -f -- "$probe" && return 0
    refuse "cannot write in $dir, where web.env goes; $(dropin_state)"
  fi
  [[ -w ${dir%/*} || ! -e ${dir%/*} ]] || refuse "cannot create $dir, where web.env goes; $(dropin_state)"
}

# After a yes: web.env written first (a temporary file beside it, holding its previous bytes and the
# settings), then the drop-in files moved into the backup directory, then web.env replaced and the
# empty DROPIN_DIR removed. Status 1 at the first failure, with DROPIN_MIGRATED set as soon as
# anything changed: the caller then runs dropin_restore. Each step is checked explicitly: errexit
# does not apply inside a function called on the left of ||.
DROPIN_TMP=''
dropin_apply() {
  local file
  ((DROPIN_PLAN_READY)) || return 0
  DROPIN_BACKUP=$(dropin_backup_dir)
  mkdir -m 700 -- "$DROPIN_BACKUP" || return 1
  DROPIN_MIGRATED=1 DROPIN_HAD_ENV=0
  if [[ -f $WEB_ENV ]]; then
    # Set first: dropin_restore must never remove a web.env that existed, even if this copy fails.
    DROPIN_HAD_ENV=1
    cp -p -- "$WEB_ENV" "$DROPIN_BACKUP/web.env.before" || return 1
  fi
  if ((${#DROPIN_ENV_LINES[@]})); then
    # shellcheck disable=SC2174 # 0700 for the configuration directory only, when it is created
    mkdir -p -m 700 -- "${WEB_ENV%/*}" || return 1
    DROPIN_TMP=$(mktemp "${WEB_ENV%/*}/.web.env.XXXXXXXX") || return 1
    {
      if ((DROPIN_HAD_ENV)); then
        cat -- "$WEB_ENV" || return 1
        if [[ -s $WEB_ENV && -n $(tail -c 1 -- "$WEB_ENV") ]]; then echo; fi
      fi
      for file in "${DROPIN_SRC[@]}"; do printf '# Moved from %s by install.sh (standalone mode to pair mode)\n' "$file"; done
      printf '%s\n' "${DROPIN_ENV_LINES[@]}"
    } > "$DROPIN_TMP" || return 1
  fi
  for file in "${DROPIN_SRC[@]}"; do mv -- "$file" "$DROPIN_BACKUP/" || return 1; done
  if [[ -n $DROPIN_TMP ]]; then
    mv -f -- "$DROPIN_TMP" "$WEB_ENV" || return 1
    DROPIN_TMP=''
  fi
  if ! rmdir -- "$DROPIN_DIR" 2>/dev/null; then
    local left='' entry
    for entry in "$DROPIN_DIR"/* "$DROPIN_DIR"/.[!.]*; do [[ ! -e $entry && ! -L $entry ]] || left+=" ${entry##*/}"; done
    warn "$DROPIN_DIR still holds files systemd does not read (${left# }); they are left as they are"
  fi
  echo "drop-ins moved: their settings are in $WEB_ENV, the files are kept in $DROPIN_BACKUP"
}

# dropin_apply, undone at once when it fails midway, with what the run changed before it (current/
# and the unit files: undo_unit_writes); no service was stopped or restarted yet.
dropin_apply_or_restore() {
  dropin_apply && return 0
  dropin_restore
  undo_unit_writes
  refuse "could not move the drop-ins of $UNIT (see above); they and $WEB_ENV are back as they were, as are current/ and the unit files, and no service was restarted: fix the cause, then rerun"
}

# Undoes dropin_apply (nothing when it did not run, or already undone): the files back in
# DROPIN_DIR, web.env as it was, systemd reloaded so that standalone mode starts with them.
dropin_restore() {
  local file
  ((DROPIN_MIGRATED)) || return 0
  DROPIN_MIGRATED=0
  [[ -z $DROPIN_TMP ]] || rm -f -- "$DROPIN_TMP"
  DROPIN_TMP=''
  mkdir -p -- "$DROPIN_DIR"
  for file in "${DROPIN_SRC[@]}"; do
    [[ ! -e $DROPIN_BACKUP/${file##*/} ]] || mv -f -- "$DROPIN_BACKUP/${file##*/}" "$file"
  done
  if ((DROPIN_HAD_ENV)); then
    [[ ! -e $DROPIN_BACKUP/web.env.before ]] || mv -f -- "$DROPIN_BACKUP/web.env.before" "$WEB_ENV"
  elif ((${#DROPIN_ENV_LINES[@]})); then
    rm -f -- "$WEB_ENV"
  fi
  rmdir -- "$DROPIN_BACKUP" 2>/dev/null || true
  systemctl --user daemon-reload || true
  warn "the drop-ins of $UNIT are back (${DROPIN_SRC[*]}), and $WEB_ENV is as it was"
}
