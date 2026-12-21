(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type timing = Startup | Per_use | Mixed
type 'a key = {
  name : string;
  parse : string -> 'a;
  default : 'a;
  describe : 'a -> string;
  timing : timing;
  help : string;
}

let process_lookup = Sys.getenv_opt

let read ?(getenv = process_lookup) key =
  match getenv key.name with None -> key.default | Some raw -> key.parse raw

let queue_max = 1024

let queue_limit = {
  name = "MESH_CODEX_QUEUE_MAX_TRACKED";
  default = queue_max; describe = string_of_int; timing = Startup;
  help = "Trimmed integer from 1 to 1024. Invalid values use the default.";
  parse = (fun raw -> match int_of_string_opt (String.trim raw) with
    | Some n when n >= 1 && n <= queue_max -> n
    | _ -> queue_max);
}

let queue_timeout =
  let default = 15. in
  { name = "MESH_CODEX_QUEUE_TIMEOUT_SECONDS";
    default; describe = Printf.sprintf "%g"; timing = Per_use;
    help = "Trimmed seconds from 1 to 60. Invalid values use the default.";
    parse = (fun raw -> match float_of_string_opt (String.trim raw) with
      | Some n when n >= 1. && n <= 60. -> n
      | _ -> default) }

let queue_wake = {
  name = "MESH_CODEX_QUEUE_WAKE";
  default = true; describe = string_of_bool; timing = Startup;
  help = "Only the exact string 0 disables queue wake.";
  parse = (fun raw -> raw <> "0");
}

let absolute_path name help = {
  name; timing = Startup; help; default = None;
  describe = (function None -> "unset" | Some path -> path);
  parse = (fun raw -> if Filename.is_relative raw then None else Some raw);
}

let runtime = absolute_path "MESH_PROJECT_OBSERVATION_RUNTIME"
    "Absolute runtime executable path. Requires an absolute entry path."
let entry = absolute_path "MESH_PROJECT_OBSERVATION_ENTRY"
    "Absolute entry path. Requires an absolute runtime executable path."

let observation_runtime ?getenv () =
  match read ?getenv runtime, read ?getenv entry with
  | Some exe, Some script -> Some (exe, script)
  | _ -> None

let history_helper = {
  name = "MESH_MESH_HISTORY_CMD"; timing = Per_use; default = None;
  describe = (fun _ -> "in process");
  help = "Absolute path to a regular file for registry and board requests. Empty or invalid overrides disable the operation.";
  parse = (fun raw -> Some raw);
}

type lifeline = Absent | Invalid | Pipe of int * int * int
let conversation_lifeline =
  let parse raw =
    match String.split_on_char ':' raw with
    | [number; device; inode] -> (
        match int_of_string_opt number, int_of_string_opt device, int_of_string_opt inode with
        | Some n, Some dev, Some ino when n > 2 -> Pipe (n, dev, ino)
        | _ -> Invalid)
    | _ -> Invalid
  in
  { name = "MESH_CONVERSATION_LIFELINE"; timing = Per_use; default = Absent;
    describe = (function Absent -> "no guard" | Invalid -> "invalid" | Pipe _ -> "pipe");
    help = "Descriptor above 2, device and inode separated by colons. Malformed values refuse the operation.";
    parse }

let history_command = {
  name = "MESH_HISTORY_CMD"; timing = Per_use; default = None;
  describe = (function None -> "local database" | Some path -> path);
  help = "Nonempty command override. Empty selects the local database.";
  parse = (function "" -> None | command -> Some command);
}

let history_disabled = {
  name = "MESH_HISTORY_DB_DISABLE"; timing = Per_use; default = false;
  describe = string_of_bool;
  help = "Any nonempty value disables the database, including 0.";
  parse = (fun value -> value <> "");
}

let snapshot () = Unix.environment ()

let nonempty name help = {
  name; timing = Per_use; default = None; help;
  describe = (function None -> "unset" | Some value -> value);
  parse = (function "" -> None | value -> Some value);
}

let home = {
  name = "HOME"; timing = Per_use; default = None;
  describe = (function None -> "unset" | Some value -> value);
  parse = Option.some;
  help = "Raw home directory. Attach, rename and open treat an empty value as root. Mesh Read requires an absolute path longer than one character. Worklog uses the account database if empty or missing.";
}

let wl_home = nonempty "WL_HOME" "Worklog repository. Empty uses home directory discovery."
let wl_host = nonempty "WL_HOST" "Host label. Empty uses the system host name."
let wl_now = nonempty "WL_NOW" "UTC timestamp override. Empty uses the system clock."
let wl_agent = nonempty "WL_AGENT" "Worklog agent. Empty allows session-based inference."
let wl_session = nonempty "WL_SESSION" "Session override. Empty allows agent session discovery."
let claude_session = nonempty "CLAUDE_CODE_SESSION_ID" "Worklog session candidate before OpenCode."
let opencode_session = nonempty "OPENCODE_SESSION_ID" "Worklog session candidate after Claude."

let wl_timeout_default = 30.
let normalize_wl_timeout seconds =
  if Float.is_finite seconds then Float.max 0.0 seconds else wl_timeout_default

let wl_timeout = {
  name = "WL_LOCK_TIMEOUT"; timing = Per_use; default = wl_timeout_default;
  describe = string_of_float;
  help = "Seconds. Invalid or non-finite uses 30. Negative values become zero.";
  parse = (fun raw ->
      Option.fold ~none:wl_timeout_default ~some:normalize_wl_timeout (float_of_string_opt raw));
}

let mesh_session = {
  name = "MESH_SESSION"; timing = Per_use; default = None;
  describe = (function None -> "unset" | Some value -> value);
  parse = Option.some;
  help = "Raw session name. Work identity ignores empty values. Mesh Open strips whitespace before checking for a session.";
}

let work_debug = {
  name = "WORK_MCP_DEBUG"; timing = Per_use; default = false;
  describe = string_of_bool; parse = (fun _ -> true);
  help = "Presence enables diagnostic messages, even when empty.";
}

let claude_code = nonempty "CLAUDECODE" "Nonempty Claude marker for work identity."
let claude_entrypoint = nonempty "CLAUDE_CODE_ENTRYPOINT" "Nonempty Claude entry point for work identity."
let codex_thread = nonempty "CODEX_THREAD_ID" "Nonempty Codex thread marker for work identity."

let work_registration = {
  name = "MESH_WORK_INSTANCE_REGISTRATION"; timing = Per_use; default = None;
  describe = (function None -> "unset" | Some path -> path);
  parse = Option.some;
  help = "Private instance registration file. Read again before returning an attachment.";
}

(* Shared Codex hooks must not inherit identity from an earlier session. *)
let tracker_only ?(getenv = process_lookup) name =
  if List.mem name [home.name; wl_home.name; wl_host.name; wl_now.name; wl_timeout.name]
  then getenv name
  else None

let session_token = {
  name = "MESH_SESSION_TOKEN"; timing = Per_use; default = None;
  describe = (fun _ -> "unset"); parse = Option.some;
  help = "Board MCP requires a nonempty session credential. Any nonempty value prevents owner-only work writes and supplies the board trace identity. Work traces remain anonymous. Event hooks and Mesh Open strip whitespace before use.";
}

let name key = key.name

let conf_dir = {
  name = "MESH_CONF_DIR"; timing = Per_use; default = None;
  describe = (function None -> "unset" | Some path -> path); parse = Option.some;
  help = "Raw configuration directory. Flow requires an absolute path. History falls back to ~/.config/session-mesh on empty input. The artifact worker requires a value, including empty. The project store falls back to the effective user’s .config/session-mesh on empty or absent input.";
}

let xdg_data_home = {
  name = "XDG_DATA_HOME"; timing = Per_use; default = None;
  describe = (function None -> "unset" | Some path -> path); parse = Option.some;
  help = "Raw data directory. OpenCode launch requires an exact match with the selected profile.";
}

let trace_journal = {
  name = "MESH_MCP_TRACE_JOURNAL"; timing = Startup; default = None;
  describe = (fun _ -> "unset"); parse = Option.some;
  help = "Raw journal path at observer creation. Only absolute paths enable journal writes.";
}

let raw_setting name timing help = {
  name; timing; default = None; describe = (fun _ -> "unset"); parse = Option.some; help;
}

let port = raw_setting "MESH_PORT" Mixed
    "Board MCP uses 7690 if absent. Otherwise it parses an OCaml integer in 1–65535. Empty is invalid for Board MCP. Rename, open and logout use 7690 for an empty value."

let notes_url = raw_setting "MESH_NOTES_MCP_URL" Per_use
    "Required Notes endpoint without query or fragment. Validated by the connector."

let notes_token_file = raw_setting "MESH_NOTES_TOKEN_FILE" Per_use
    "Required absolute canonical path to a private Notes credential file."

let cache_dir = raw_setting "MESH_CACHE_DIR" Per_use
    "History requires an absolute override and falls back to ~/.cache/session-mesh on empty input. Update checks ignore relative paths and fall back to an absolute HOME or no cache."

let update_notice = raw_setting "MESH_UPDATE_NOTICE" Per_use
    "The settings file takes precedence. Missing, blank or unknown levels select all."

let update_check = {
  name = "MESH_UPDATE_CHECK"; timing = Per_use; default = true;
  describe = string_of_bool; parse = (fun value -> value <> "0");
  help = "Only 0 disables checks. The settings file takes precedence and notice level off also disables checks.";
}

let update_debug = {
  name = "MESH_UPDATE_DEBUG"; timing = Startup; default = false;
  describe = string_of_bool; parse = String.equal "1";
  help = "Only 1 enables diagnostics when the update loop starts.";
}

(* Keep raw values until the settings file has supplied its overrides. *)
let update_source ?(getenv = process_lookup) name =
  if List.mem name [home.name; conf_dir.name; cache_dir.name; update_notice.name;
                    update_check.name; update_debug.name]
  then getenv name
  else None

let trace_plugin = raw_setting "MESH_MCP_TRACE_PLUGIN" Startup
    "Board MCP tries a nonempty plugin path before considering the built-in journal."

let history_db = raw_setting "MESH_HISTORY_DB" Per_use
    "History uses a nonempty path or history.sqlite in the cache directory. The command accepts a relative cache override."

(* Adapt the existing path resolvers without exposing unrelated variables. *)
let home_source name = if name = home.name then read home else None

let directory_source name =
  if name = home.name then read home
  else if name = conf_dir.name then read conf_dir
  else if name = cache_dir.name then read cache_dir
  else None

let logout_source name =
  if name = port.name then read port else directory_source name

(* Attach, rename and open expand a present but empty HOME to the root, while
   an absent HOME still triggers the account lookup in Mesh_paths. *)
let cli_path_source ?getenv name =
  if name = home.name then
    match read ?getenv home with Some "" -> Some "/" | value -> value
  else if name = conf_dir.name then read ?getenv conf_dir
  else if name = cache_dir.name then read ?getenv cache_dir
  else if name = port.name then read ?getenv port
  else None

let session_name_source name =
  if name = mesh_session.name then read mesh_session else None

let event_debug = {
  name = "MESH_EVENT_DEBUG"; timing = Per_use; default = false;
  describe = string_of_bool; parse = String.equal "1";
  help = "Only 1 enables diagnostics when an event hook fails.";
}

let event_source ?(getenv = process_lookup) name =
  if name = session_token.name || name = port.name || name = event_debug.name
  then getenv name
  else None

let runtime_dir = raw_setting "MESH_RUNTIME_DIR" Mixed
    "A nonempty path takes precedence over XDG_RUNTIME_DIR. Server ownership checks stay in the platform resolver."

let xdg_runtime_dir = raw_setting "XDG_RUNTIME_DIR" Per_use
    "Fallback runtime path. An empty value selects platform discovery when the Mesh override is also absent or empty."

let runtime_source name =
  if name = runtime_dir.name then read runtime_dir
  else if name = xdg_runtime_dir.name then read xdg_runtime_dir
  else None

let agent_stop_grace =
  let default = 3. in
  { name = "MESH_PTYHOST_AGENT_STOP_GRACE"; timing = Startup;
    default; describe = Printf.sprintf "%g";
    parse = (fun raw ->
      match float_of_string_opt (String.trim raw) with
      | Some seconds when Float.is_finite seconds && seconds >= 0. && seconds <= default ->
          seconds
      | _ -> default);
    help = "Trimmed finite seconds from 0 to 3 inclusive before the PTY host escalates an agent stop. Invalid values use the default." }

let pty_agent_uid = raw_setting "MESH_PTY_AGENT_UID" Startup
    "The host validates the isolated agent identity before launch."

let pty_observe_basename = raw_setting "MESH_PTY_OBSERVE_BASENAME" Startup
    "An absent basename disables the observation sink."

let human_lease_grace =
  let default = 600. in
  { name = "MESH_PTYHOST_HUMAN_LEASE_GRACE"; timing = Per_use;
    default; describe = Printf.sprintf "%g";
    parse = (fun raw ->
      match float_of_string_opt (String.trim raw) with
      | Some seconds when Float.is_finite seconds && seconds >= 0. -> seconds
      | _ -> default);
    help = "Finite nonnegative seconds after disconnect. The host caches the first lookup." }

let inherited name = raw_setting name Per_use
    "Inherited unchanged by the PTY child when present and not overridden."

let path = raw_setting "PATH" Per_use
    "Inherited by PTY children. History searches empty components as the current directory and skips lookup if absent."

let shell = inherited "SHELL"

let whitelist =
  [
    "HOME";
    "USER";
    "LOGNAME";
    "PATH";
    "SHELL";
    "LANG";
    "LC_ALL";
    "LC_CTYPE";
    "XDG_RUNTIME_DIR";
    "MESH_RUNTIME_DIR";
    "XDG_CONFIG_HOME";
    "XDG_DATA_HOME";
    "DBUS_SESSION_BUS_ADDRESS";
    "DISPLAY";
    "WAYLAND_DISPLAY";
    "SSH_AUTH_SOCK";
    "EDITOR";
    "VISUAL";
  ]

let pty_inherited =
  List.map (fun name ->
      match List.find_opt (fun k -> k.name = name)
              [home; path; shell; xdg_runtime_dir; runtime_dir; xdg_data_home] with
      | Some key -> key
      | None -> inherited name) whitelist

let history_roots = [
  nonempty "PI_CODING_AGENT_DIR" "Pi history base. Empty uses ~/.pi/agent.";
  nonempty "GEMINI_CLI_HOME" "Gemini history home. Empty uses the history home.";
  nonempty "COPILOT_HOME" "Copilot history base. Empty uses ~/.copilot.";
  nonempty "VIBE_HOME" "Vibe history base. Empty uses ~/.vibe.";
  nonempty "OPENCODE_DB" "Absolute database path or name under the OpenCode data directory. Empty and :memory: use opencode.db.";
]

(* Front_history parses the helper and disable switch through this same
   callback. Preserve raw nonempty values, including "0", until then. *)
let history_source ?(getenv = process_lookup) name =
  let allowed = history_command.name :: history_disabled.name ::
    List.map (fun k -> k.name) (home :: xdg_data_home :: history_roots) in
  if List.mem name allowed then
    match getenv name with Some "" | None -> None | value -> value
  else None

(* [repr(str)] for the ASCII and printable text a variable holds *)
let py_repr s =
  let quote = if String.contains s '\'' && not (String.contains s '"') then '"' else '\'' in
  let b = Buffer.create (String.length s + 2) in
  Buffer.add_char b quote;
  String.iter
    (fun c ->
      match c with
      | '\\' -> Buffer.add_string b "\\\\"
      | '\n' -> Buffer.add_string b "\\n"
      | '\r' -> Buffer.add_string b "\\r"
      | '\t' -> Buffer.add_string b "\\t"
      | c when c = quote -> Buffer.add_char b '\\'; Buffer.add_char b c
      | c when Char.code c < 32 || Char.code c = 127 ->
          Buffer.add_string b (Printf.sprintf "\\x%02x" (Char.code c))
      | c -> Buffer.add_char b c)
    s;
  Buffer.add_char b quote;
  Buffer.contents b

(* ---------------------------------------------------------------- grace *)

let grace_of_env raw =
  let default = 20. and low = 1. and high = 60. in
  match raw with
  | None -> (default, None)
  | Some r when String.trim r = "" -> (default, None)
  | Some r ->
      let t = String.trim r in
      let value =
        if String.exists (fun c -> c = 'x' || c = 'X') t then Float.nan
        else Option.value (float_of_string_opt t) ~default:Float.nan
      in
      if Float.is_finite value && low <= value && value <= high then
        (value, None)
      else
        ( default,
          Some
            (Printf.sprintf
               "MESH_HISTORY_RESUME_GRACE=%s ignored: expected a number of \
                seconds from %g to %g; using %g"
               (py_repr r) low high default) )

let history_resume_grace = {
  name = "MESH_HISTORY_RESUME_GRACE"; timing = Startup;
  default = grace_of_env None; describe = (fun (seconds, _) -> Printf.sprintf "%g" seconds);
  parse = (fun raw -> grace_of_env (Some raw));
  help = "Finite decimal seconds from 1 to 60. Blank uses the default. Invalid values also emit a warning.";
}

let executable_overrides = [
  raw_setting "MESH_BIN_DIR" Mixed "Nonempty override for the bundled binary directory. Must be absolute.";
  raw_setting "MESH_OPAM_SWITCH" Mixed "Named switch or absolute switch directory. Empty uses the active prefix or local switch.";
  raw_setting "OPAM_SWITCH_PREFIX" Mixed "Active switch prefix when no switch is specified.";
  raw_setting "OPAMROOT" Mixed "Root for named switches. Empty uses ~/.opam.";
]

let executable_settings = home :: executable_overrides

let platform_command = raw_setting "MESH_MESH_PLATFORM_CMD" Mixed
    "History resume and session actions require an absolute regular file when set. An empty value disables lookup."
let artifacts_command = raw_setting "MESH_ARTIFACTS_CMD" Per_use
    "Explicit artifacts worker. If absent, use the board helper."
let board_command = raw_setting "MESH_BOARD_MCP_CMD" Per_use
    "Explicit board helper. If absent, look up the bundled executable."
let cert_file = raw_setting "SSL_CERT_FILE" Per_use "Certificate file passed to the notes worker when set."
let cert_dir = raw_setting "SSL_CERT_DIR" Per_use "Certificate directory passed to the notes worker when set."

(* Forward raw values even when a consumer of the same key treats empty as unset. *)
let scoped keys getenv name =
  if List.exists (fun key -> key.name = name) keys then getenv name else None

let executable_source ?(getenv = process_lookup) name =
  scoped executable_settings getenv name

let resume_source ?(getenv = process_lookup) name =
  scoped (platform_command :: path :: wl_home :: executable_settings) getenv name

let artifact_env ?(getenv = process_lookup) ~for_work () =
  let keys =
    if for_work then [home; wl_home; work_registration]
    else [home; notes_url; notes_token_file; cert_file; cert_dir]
  in
  List.filter_map (fun key ->
      Option.map (fun v -> (key.name, v)) (getenv key.name)) keys

let claude_config = raw_setting "CLAUDE_CONFIG_DIR" Per_use
    "Carry uses an absolute override or falls back to ~/.claude."
let codex_home = raw_setting "CODEX_HOME" Per_use
    "Carry uses an absolute override or falls back to ~/.codex."
let image_test_hosts = raw_setting "MESH_UPDATE_IMAGE_TEST_HOSTS" Per_use
    "Nonempty fixture host mappings for the update image fetcher."
let claude_tui = raw_setting "MESH_CLAUDE_TUI" Startup
    "Only default selects the default interface. Otherwise use fullscreen."
let notes_adapter = raw_setting "MESH_NOTES_ADAPTER" Startup
    "Only 1 enables the notes adapter."
let project_hooks = {
  name = "MESH_PROJECT_HOOKS"; timing = Startup; default = true;
  describe = string_of_bool;
  parse = (function "0" | "off" | "false" | "no" -> false | _ -> true);
  help = "Switch named by the project context consumer in agent-hooks.json. Trimmed 0, off, false and no disable it, ignoring case.";
}

let carry_source ?(getenv = process_lookup) name =
  scoped [home; claude_config; codex_home] getenv name

let image_source ?(getenv = process_lookup) name =
  scoped [image_test_hosts; cache_dir; home] getenv name

let launch_source ?(getenv = process_lookup) name =
  scoped (claude_tui :: notes_adapter :: trace_journal :: trace_plugin :: executable_settings)
    getenv name

(* The hook table can rename the project switch. Only the switch parser
   consumes its value, independently of the executable search settings. *)
let project_hooks_enabled ?getenv ~normalize name =
  let parse raw = match normalize raw with
    | None -> true
    | Some value -> project_hooks.parse value
  in
  read ?getenv { project_hooks with name; parse }

let lifecycle_settings =
  [platform_command; history_helper; wl_home; claude_config; codex_home]
  @ executable_overrides @ pty_inherited

let lifecycle_source ?(getenv = process_lookup) name =
  scoped lifecycle_settings getenv name

let local_client_id = {
  name = "MESH_RUNNER_LOCAL_CLIENT_ID"; timing = Startup; default = None;
  describe = (fun _ -> "unset");
  parse = (fun id ->
    if String.length id >= 4 && String.length id <= 64
       && String.starts_with ~prefix:"lx-" id
       && String.for_all (function
            | 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' | '-' | '_' -> true
            | _ -> false) id
    then Some id else None);
  help = "Optional lx- identifier of 4 to 64 ASCII letters, digits, hyphens or underscores.";
}

(* Keep absence and empty input distinct for the injected web adapters.
   Their parsers also produce route-specific errors and startup warnings. *)
let host = raw_setting "MESH_HOST" Startup "Defaults to 127.0.0.1. Non-loopback hosts require explicit opt-in."
let listen_settings = [
  host;
  raw_setting "MESH_ALLOW_NON_LOOPBACK" Startup "Only 1 permits non-loopback hosts.";
  raw_setting "MESH_TRUST_PROXY" Startup "Only 1 enables forwarded address trust.";
  raw_setting "MESH_LOCAL_EXTENSION" Startup "Only 1 enables the local extension socket.";
]
let listing_settings = [
  raw_setting "MESH_AGY_QUIET_SECONDS" Startup "Finite decimal seconds from 1 to 600. Default 30.";
  raw_setting "MESH_SESSIONS_WAIT" Startup "One to six digits with optional decimal fraction. Default 2 seconds.";
  raw_setting "MESH_TEST_SESSIONS_COMPLETE" Startup "Only 1 waits for a complete listing.";
  raw_setting "MESH_TEST_INSTANCE" Startup "Only 1 enables fixture process discovery.";
  raw_setting "MESH_TEST_TERMINAL_PARENT" Startup "Optional integer parent PID for terminal fixtures.";
]
let push_settings = [
  raw_setting "MESH_PUSH" Startup "Enabled unless set to 0.";
  raw_setting "MESH_ANSWER_BUTTONS" Startup "Only 1 enables answer buttons.";
]
let forge_settings = [
  raw_setting "MESH_FORGE_WATCH_CONFIG" Startup "Presence logs a warning. The file is ignored.";
  raw_setting "MESH_FORGE_WATCH_AUTO_APPROVE" Startup "Comma-separated canonical hosts or * alone. Empty or invalid lists disable automatic approval.";
]
let dictation_settings = [
  raw_setting "MESH_WHISPER_URL" Startup "A nonempty endpoint enables the worker.";
  raw_setting "MESH_NODE" Startup "Absolute path to Node. If absent, use node from PATH.";
]
let work_settings = [
  raw_setting "MESH_WORK_READ_TIMEOUT" Startup "Positive decimal seconds with up to five integer digits. Default 5.";
  raw_setting "MESH_WORK_READ_CMD" Per_use "Absolute regular work-read file. If absent, search the installation.";
  raw_setting "MESH_WORK_WRITE_CMD" Per_use "Absolute regular work-write file. If absent, search the installation.";
  raw_setting "MESH_PROJECT_ROSTER_CLI" Per_use "Optional roster command for project artifacts.";
  raw_setting "MESH_PROJECT_ROSTER_PIPELINE_CLI" Per_use "Optional roster pipeline command for project artifacts.";
]
let launch_settings = raw_setting "MESH_LAUNCH_SETTINGS" Mixed
    "Optional physical absolute settings file. Empty and symbolic links are rejected."
let profile_command = raw_setting "MESH_MESH_PROFILE_CMD" Per_use
    "Absolute regular mesh-profile file. If absent, search the installation."
let confirm_seconds = raw_setting "MESH_CLAUDE_WAKE_CONFIRM_SECONDS" Startup
    "Trimmed decimal seconds from 1 to 300. Default 20."

type front = Listen | Listing | Push | Forge | Dictation | Work | Config | Report
           | Profile | View | Flow | Wake | Discovery | Files | Local_extension

let local_extension_settings =
  [ raw_setting "MESH_RUNNER_DOCUMENT_CLIENT_ID" Startup
      "Existing local client identity associated with document approval. Forwarded verbatim.";
    raw_setting "MESH_RUNNER_DOCUMENT_APPROVAL" Startup
      "Existing local document approval value. Forwarded verbatim.";
    raw_setting "MESH_RUNNER_UPLOAD_APPROVAL" Startup
      "Existing local upload approval value. Forwarded verbatim." ]

let front_source ?(getenv = process_lookup) area =
  let helper = path :: wl_home :: executable_settings in
  let discovery = home :: xdg_data_home :: history_roots in
  let keys = match area with
    | Listen -> port :: conf_dir :: home :: runtime_dir :: xdg_runtime_dir :: listen_settings
    | Listing -> cache_dir :: listing_settings @ discovery
    | Push -> push_settings
    | Forge -> forge_settings
    | Dictation -> dictation_settings
    | Work -> work_registration :: work_settings @ helper
    | Config -> [home; launch_settings]
    | Report -> host :: claude_config :: path :: executable_settings
    | Profile -> profile_command :: executable_settings
    | View -> platform_command :: xdg_data_home :: helper @ history_roots
    | Flow -> history_helper :: platform_command :: image_test_hosts :: cache_dir :: helper
    | Wake -> confirm_seconds :: codex_home :: pty_inherited
    | Discovery -> discovery
    | Files -> [path]
    | Local_extension -> home :: cache_dir :: local_extension_settings
  in
  fun name ->
    if area = Wake && List.mem name [queue_limit.name; queue_timeout.name; queue_wake.name]
    then getenv name
    else scoped keys getenv name

type packed = Key : 'a key -> packed
let registry = [Key queue_limit; Key queue_timeout; Key queue_wake; Key entry; Key runtime; Key history_helper; Key conversation_lifeline;
                Key history_command; Key history_disabled; Key wl_home; Key wl_host;
                Key wl_now; Key wl_agent; Key wl_session; Key claude_session; Key opencode_session; Key wl_timeout;
                Key mesh_session; Key work_debug; Key claude_code; Key claude_entrypoint; Key codex_thread; Key work_registration;
                Key session_token; Key conf_dir; Key trace_journal;
                Key port; Key notes_url; Key notes_token_file;
                Key cache_dir; Key update_notice; Key update_check; Key update_debug;
                Key trace_plugin; Key history_db; Key event_debug; Key agent_stop_grace; Key human_lease_grace;
                Key pty_agent_uid; Key pty_observe_basename; Key history_resume_grace;
                Key platform_command; Key artifacts_command; Key board_command; Key cert_file; Key cert_dir;
                Key claude_config; Key codex_home; Key image_test_hosts;
                Key claude_tui; Key notes_adapter; Key project_hooks;
                Key local_client_id; Key launch_settings; Key profile_command; Key confirm_seconds]
  @ List.map (fun key -> Key key)
      (listen_settings @ listing_settings @ push_settings @ forge_settings
       @ dictation_settings @ work_settings @ local_extension_settings)
  @ List.map (fun key -> Key key) (pty_inherited @ history_roots @ executable_overrides)

let documentation () =
  let row (Key k) =
    Printf.sprintf "| `%s` | %s | %s | %s |\n" k.name
      (match k.timing with Startup -> "Component startup" | Per_use -> "Per lookup" | Mixed -> "Startup or per lookup")
      (k.describe k.default) k.help
  in
  "# Typed environment settings\n\nGenerated by mesh_environment. See docs/architecture.md for remaining readers.\n\n| Variable | Read time | Default | Parsing |\n| --- | --- | --- | --- |\n"
  ^ String.concat "" (List.map row registry)
