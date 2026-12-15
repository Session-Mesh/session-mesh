(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module R = Launch_agent.Resumable

type kind = R.t

type category =
  | Keep_value
  | Keep_multi
  | Keep_optional
  | Keep_flag
  | Drop_value
  | Drop_multi
  | Drop_optional
  | Drop_flag

let category_name = function
  | Keep_value -> "keep_value"
  | Keep_multi -> "keep_multi"
  | Keep_optional -> "keep_optional"
  | Keep_flag -> "keep_flag"
  | Drop_value -> "drop_value"
  | Drop_multi -> "drop_multi"
  | Drop_optional -> "drop_optional"
  | Drop_flag -> "drop_flag"

let rows groups =
  List.concat_map
    (fun (category, names) -> List.map (fun n -> (n, category)) names)
    groups

(* The tables of resumeargs.py, as each CLI's --help reads (see there). *)
let claude =
  rows
    [
      ( Keep_multi,
        [
          "--add-dir";
          "--allowedTools";
          "--allowed-tools";
          "--disallowedTools";
          "--disallowed-tools";
          "--mcp-config";
          "--betas";
          "--tools";
          "--plugin-dir";
        ] );
      ( Keep_value,
        [
          "--effort";
          "--agent";
          "--agents";
          "--name";
          "-n";
          "--debug-file";
          "--model";
          "--permission-mode";
          "--append-system-prompt";
          "--system-prompt";
          "--settings";
          "--fallback-model";
          "--setting-sources";
          "--autocompact";
          "--plugin-url";
          "--system-prompt-snapshot";
        ] );
      (Keep_optional, [ "--debug"; "-d" ]);
      ( Keep_flag,
        [
          "--dangerously-skip-permissions";
          "--allow-dangerously-skip-permissions";
          "--verbose";
          "--chrome";
          "--no-chrome";
          "--ide";
          "--strict-mcp-config";
          "--bare";
          "--ax-screen-reader";
          "--brief";
          "--disable-slash-commands";
          "--restricted";
          "--exclude-dynamic-system-prompt-sections";
          "--safe-mode";
        ] );
      (Drop_multi, [ "--file" ]);
      ( Drop_value,
        [
          "--session-id";
          "--output-format";
          "--input-format";
          "--json-schema";
          "--max-budget-usd";
          "--permission-prompts";
          "--permission-prompt-tool";
          "--environment";
          "--remote-control-session-name-prefix";
          "--messaging-socket-path";
        ] );
      ( Drop_optional,
        [
          "--resume";
          "-r";
          "--teleport";
          "--from-pr";
          "--worktree";
          "-w";
          "--tmux";
          "--cloud";
          "--remote-control";
          "--prompt-suggestions";
        ] );
      ( Drop_flag,
        [
          "--continue";
          "-c";
          "--fork-session";
          "--print";
          "-p";
          "--bg";
          "--background";
          "--desktop";
          "--forward-subagent-text";
          "--include-hook-events";
          "--include-partial-messages";
          "--replay-user-messages";
          "--no-session-persistence";
          "--help";
          "-h";
          "--version";
          "-v";
        ] );
    ]

let claude_restrictive =
  [
    "--permission-mode";
    "--disallowedTools";
    "--disallowed-tools";
    "--tools";
    "--settings";
    "--setting-sources";
    "--strict-mcp-config";
    "--restricted";
    "--safe-mode";
    "--bare";
    "--disable-slash-commands";
    "--system-prompt";
    "--append-system-prompt";
    "--agent";
    "--agents";
    "--plugin-dir";
    "--plugin-url";
  ]

let codex =
  rows
    [
      ( Keep_value,
        [
          "--model";
          "-m";
          "--config";
          "-c";
          "--profile";
          "-p";
          "--sandbox";
          "-s";
          "--ask-for-approval";
          "-a";
          "--cd";
          "-C";
          "--add-dir";
          "--enable";
          "--disable";
          "--local-provider";
          "--remote";
          "--remote-auth-token-env";
        ] );
      ( Keep_flag,
        [
          "--yolo";
          "--dangerously-bypass-approvals-and-sandbox";
          "--full-auto";
          "--search";
          "--oss";
          "--approve-for-me";
          "--no-daemon";
          "--strict-config";
          "--dangerously-bypass-hook-trust";
          "--no-alt-screen";
        ] );
      (Drop_value, [ "--image"; "-i" ]);
      (Drop_flag, [ "--last"; "--worktree" ]);
    ]

let codex_restrictive =
  [
    "--sandbox";
    "-s";
    "--ask-for-approval";
    "-a";
    "--config";
    "-c";
    "--profile";
    "-p";
    "--strict-config";
    "--disable";
    "--cd";
    "-C";
  ]

let opencode =
  rows
    [
      ( Keep_value,
        [ "--model"; "-m"; "--agent"; "--log-level"; "--replay-limit" ] );
      ( Keep_flag,
        [ "--auto"; "--pure"; "--mini"; "--no-replay"; "--print-logs" ] );
      ( Drop_value,
        [
          "--session"; "-s"; "--prompt"; "--port"; "--hostname"; "--mdns-domain";
        ] );
      (Drop_multi, [ "--cors" ]);
      ( Drop_flag,
        [
          "--continue";
          "-c";
          "--fork";
          "--mdns";
          "--help";
          "-h";
          "--version";
          "-v";
        ] );
    ]

let gemini =
  rows
    [
      (Keep_value, [ "--model"; "-m"; "--approval-mode" ]);
      ( Keep_multi,
        [
          "--policy";
          "--admin-policy";
          "--allowed-mcp-server-names";
          "--allowed-tools";
          "--extensions";
          "-e";
          "--include-directories";
        ] );
      ( Keep_flag,
        [
          "--sandbox";
          "-s";
          "--yolo";
          "-y";
          "--skip-trust";
          "--screen-reader";
          "--debug";
          "-d";
        ] );
      ( Drop_value,
        [
          "--prompt";
          "-p";
          "--prompt-interactive";
          "-i";
          "--resume";
          "-r";
          "--session-id";
          "--session-file";
          "--delete-session";
          "--output-format";
          "-o";
        ] );
      (Drop_optional, [ "--worktree"; "-w" ]);
      ( Drop_flag,
        [
          "--acp";
          "--experimental-acp";
          "--list-extensions";
          "-l";
          "--list-models";
          "--list-sessions";
          "--raw-output";
          "--accept-raw-output-risk";
          "--help";
          "-h";
          "--version";
          "-v";
        ] );
    ]

let gemini_restrictive =
  [
    "--sandbox";
    "-s";
    "--approval-mode";
    "--policy";
    "--admin-policy";
    "--allowed-mcp-server-names";
    "--allowed-tools";
    "--extensions";
    "-e";
  ]

let agy =
  rows
    [
      ( Keep_value,
        [
          "--model";
          "--effort";
          "--agent";
          "--mode";
          "--project";
          "--add-dir";
          "--settings";
        ] );
      ( Keep_flag,
        [
          "--dangerously-skip-permissions";
          "--sandbox";
          "--remote-agent";
          "--disable-slash-commands";
        ] );
      ( Drop_value,
        [
          "--conversation";
          "-i";
          "--prompt-interactive";
          "-p";
          "--print";
          "--prompt";
          "--print-timeout";
          "--input-format";
          "--output-format";
          "--json-schema";
          "--log-file";
        ] );
      ( Drop_flag,
        [
          "-c";
          "--continue";
          "--new-project";
          "--remote-control";
          "-h";
          "--help";
        ] );
    ]

let vibe =
  rows
    [
      ( Keep_value,
        [ "--agent"; "--enabled-tools"; "--disabled-tools"; "--add-dir" ] );
      (Keep_flag, [ "--auto-approve"; "--yolo"; "--smart-approve" ]);
      ( Drop_value,
        [
          "--workdir";
          "--model";
          "--output";
          "--max-turns";
          "--max-price";
          "--max-tokens";
          "--time-limit";
          "--system-prompt-file";
          "--output-dir";
        ] );
      (Drop_optional, [ "--worktree"; "--resume" ]);
      ( Drop_flag,
        [
          "--continue";
          "-c";
          "--setup";
          "--trust";
          "--check-upgrade";
          "--help";
          "-h";
          "--version";
          "-v";
        ] );
    ]

let copilot =
  rows
    [
      ( Keep_value,
        [
          "--add-dir";
          "--add-github-mcp-tool";
          "--add-github-mcp-toolset";
          "--additional-mcp-config";
          "--agent";
          "--auto-tier";
          "--context";
          "--disable-mcp-server";
          "--dynamic-retrieval";
          "--enable-mcp-server";
          "--extension-sdk-path";
          "--log-dir";
          "--log-level";
          "--max-ai-credits";
          "--max-autopilot-continues";
          "--mcp-github-auth";
          "--mode";
          "--model";
          "--plugin-dir";
          "--reasoning-effort";
          "--stream";
          "-C";
        ] );
      ( Keep_multi,
        [
          "--allow-tool";
          "--deny-tool";
          "--allow-url";
          "--deny-url";
          "--available-tools";
          "--excluded-tools";
          "--secret-env-vars";
        ] );
      (Keep_optional, [ "--mouse"; "--bash-env"; "--sync-session" ]);
      ( Keep_flag,
        [
          "--allow-all";
          "--yolo";
          "--allow-all-tools";
          "--allow-all-paths";
          "--allow-all-urls";
          "--allow-all-mcp-server-instructions";
          "--assisted-approval";
          "--autopilot";
          "--plan";
          "--banner";
          "--disable-builtin-mcps";
          "--disable-client-telemetry";
          "--disallow-temp-dir";
          "--enable-all-github-mcp-tools";
          "--enable-memory";
          "--experimental";
          "--no-experimental";
          "--no-ask-user";
          "--no-auto-update";
          "--no-bash-env";
          "--no-color";
          "--no-custom-instructions";
          "--no-mouse";
          "--no-remote";
          "--no-remote-export";
          "--no-eager-powershell-resolution";
          "--plain-diff";
          "--screen-reader";
        ] );
      ( Drop_value,
        [
          "--session-id";
          "--name";
          "-n";
          "--prompt";
          "-p";
          "--interactive";
          "-i";
          "--output-format";
          "--attachment";
          "--usage-output-file";
        ] );
      (Drop_optional, [ "--resume"; "-r"; "--connect"; "--share" ]);
      ( Drop_flag,
        [
          "--continue";
          "--acp";
          "--fleet";
          "--share-gist";
          "--silent";
          "-s";
          "--trust-folder";
          "--remote";
          "--remote-export";
          "--help";
          "-h";
          "--version";
          "-v";
        ] );
    ]

let copilot_restrictive =
  [
    "--deny-tool";
    "--deny-url";
    "--available-tools";
    "--excluded-tools";
    "--disable-mcp-server";
    "--disable-builtin-mcps";
    "--disallow-temp-dir";
    "--secret-env-vars";
    "--no-custom-instructions";
    "--max-ai-credits";
    "--agent";
    "--plan";
    "--mode";
    "--no-remote";
    "--no-remote-export";
  ]

let table : kind -> (string * category) list = function
  | Claude -> claude
  | Codex -> codex
  | Opencode -> opencode
  | Gemini -> gemini
  | Agy -> agy
  | Copilot -> copilot
  | Vibe -> vibe

let restrictive : kind -> string list = function
  | Claude -> claude_restrictive
  | Codex -> codex_restrictive
  | Opencode -> [ "--pure"; "--agent" ]
  | Gemini -> gemini_restrictive
  | Agy -> [ "--sandbox"; "--mode"; "--agent"; "--settings" ]
  | Copilot -> copilot_restrictive
  | Vibe -> [ "--agent"; "--enabled-tools"; "--disabled-tools" ]

let codex_subcommands =
  [
    "exec";
    "e";
    "review";
    "fork";
    "apply";
    "a";
    "login";
    "logout";
    "mcp";
    "proto";
    "cloud";
    "queue";
    "completion";
    "sandbox";
    "debug";
    "agents";
    "plugin";
    "app-server";
    "remote-control";
    "update";
    "doctor";
    "archive";
    "delete";
    "migrate-rollouts";
    "migrate-nfs-db";
    "unarchive";
    "exec-server";
    "features";
    "help";
  ]

let agy_subcommands =
  [
    "acp";
    "agent";
    "agents";
    "changelog";
    "help";
    "install";
    "mcp";
    "mic-serve";
    "models";
    "plugin";
    "plugins";
    "remote-control";
    "update";
  ]

let subcommands : kind -> string list = function
  | Claude -> []
  | Codex -> codex_subcommands
  | Opencode ->
      [
        "completion";
        "acp";
        "mcp";
        "attach";
        "run";
        "debug";
        "providers";
        "auth";
        "agent";
        "upgrade";
        "uninstall";
        "serve";
        "web";
        "models";
        "stats";
        "export";
        "import";
        "github";
        "pr";
        "session";
        "plugin";
        "plug";
        "db";
        "service";
        "pair";
        "api";
        "mini";
        "reload";
      ]
  | Gemini ->
      [
        "mcp";
        "extensions";
        "extension";
        "skills";
        "skill";
        "hooks";
        "hook";
        "gemma";
        "models";
      ]
  | Agy -> agy_subcommands
  | Copilot ->
      [
        "app";
        "login";
        "help";
        "init";
        "config";
        "update";
        "version";
        "workflow";
        "sessions";
        "memories";
        "plugin";
        "mcp";
        "skill";
        "instruction";
        "lsp";
        "sandbox";
        "completion";
      ]
  | Vibe -> [ "mcp"; "config"; "help"; "update" ]

let category kind name = List.assoc_opt name (table kind)

type cause = Option of string | Subcommand | Launcher
type one_shot = Opencode_run | Codex_exec | Copilot_print | Vibe_prompt

type strict =
  | Missing_value
  | Ambiguous_flag_value
  | Non_interactive
  | Unknown_option
  | Unknown_launcher
  | Dropped_setting of string

type error =
  | Weaker of { kind : kind; cause : cause; name : string }
  | One_shot of one_shot
  | Unparsable_shell
  | Strict of strict

let refused name =
  Printf.sprintf "resume refused rather than restarted without %s" name

let message = function
  | Weaker { cause = Option option; name; _ } ->
      Printf.sprintf
        "the saved command has an option Mesh cannot read (%s) and names %s: %s"
        option name (refused name)
  | Weaker { kind = Vibe; cause = Subcommand; name } ->
      Printf.sprintf "the saved command has a vibe subcommand and names %s: %s"
        name (refused name)
  | Weaker { cause = Subcommand; name; _ } ->
      Printf.sprintf "the saved command has a codex subcommand and names %s: %s"
        name (refused name)
  | Weaker { cause = Launcher; name; _ } ->
      Printf.sprintf
        "the saved command has a launcher Mesh cannot read and names %s: %s"
        name (refused name)
  | One_shot Opencode_run ->
      "the session was started with opencode run, which is not interactive: \
       resume refused"
  | One_shot Codex_exec ->
      "the session was started with codex exec, which is not interactive: \
       resume refused"
  | One_shot Copilot_print ->
      "the session was started with copilot -p or --acp, which is not \
       interactive: resume refused"
  | One_shot Vibe_prompt ->
      "the session was started with vibe --prompt, which is not interactive: \
       resume refused"
  | Unparsable_shell ->
      "the saved command is a shell string Mesh cannot parse: resume refused"
  | Strict Missing_value -> "missing saved option value"
  | Strict Ambiguous_flag_value -> "ambiguous saved flag value"
  | Strict Non_interactive -> "non-interactive saved command"
  | Strict Unknown_option -> "unknown saved option"
  | Strict Unknown_launcher -> "The saved launch command could not be identified"
  | Strict (Dropped_setting name) -> Printf.sprintf "Restart cannot preserve the launch option %s" name

let starts_dash w = String.starts_with ~prefix:"-" w
let option_name = Launch_text.before_equals

(* _go_word: agy's Go flags read -name as --name. *)
let go_word w =
  if
    starts_dash w
    && (not (String.starts_with ~prefix:"--" w))
    && Launch_text.code_points (option_name w) >= 3
  then "-" ^ w
  else w

(* _short_option. Every option name is ASCII, so a known -X is two bytes. *)
let short_option kind arg =
  if
    Launch_text.code_points arg < 3
    || arg.[0] <> '-'
    || arg.[1] = '-'
    || Char.code arg.[1] >= 0x80
    || arg.[2] = '='
  then None
  else
    let name = String.sub arg 0 2 in
    if category kind name <> None then
      Some (name, String.sub arg 2 (String.length arg - 2))
    else None

let restriction kind words =
  let words =
    match kind with
    | R.Codex -> Launch_codex_config.without_free words
    | _ -> words
  in
  List.find_map
    (fun word ->
      let word = match kind with R.Agy -> go_word word | _ -> word in
      let name =
        match short_option kind word with
        | Some (n, _) -> n
        | None -> option_name word
      in
      if starts_dash word && List.mem name (restrictive kind) then Some name
      else None)
    words

let refuse_weaker kind words cause =
  match restriction kind words with
  | Some name -> Error (Weaker { kind; cause; name })
  | None -> Ok ()

let optional_switch_values = [ "on"; "off"; "true"; "false" ]
let is_multi = function Keep_multi | Drop_multi -> true | _ -> false
let is_value = function Keep_value | Drop_value -> true | _ -> false
let is_flag = function Keep_flag | Drop_flag -> true | _ -> false

let is_keep = function
  | Keep_value | Keep_multi | Keep_optional | Keep_flag -> true
  | _ -> false

(* Only the first [k] cells are visited: the reading below steps through argv
   one option at a time. *)
let rec take k = function
  | x :: rest when k > 0 -> x :: take (k - 1) rest
  | _ -> []

let rec drop k = function _ :: rest when k > 0 -> drop (k - 1) rest | l -> l

(* _read_option on the words from the option on: (words kept, the rest). *)
let read_option category args ~has_value ~strict =
  let following = match args with _ :: next :: _ -> Some next | _ -> None in
  let takes_next = (not has_value) && following <> None in
  let next_is_option =
    match following with Some w -> starts_dash w | None -> false
  in
  if
    strict
    && (is_multi category || is_value category)
    && (not has_value)
    && ((not takes_next) || next_is_option)
  then Error (Strict Missing_value)
  else if strict && has_value && is_flag category then
    Error (Strict Ambiguous_flag_value)
  else
    let length =
      if is_multi category then
        if has_value then 1
        else
          let rec count k = function
            | w :: rest when not (starts_dash w) -> count (k + 1) rest
            | _ -> k
          in
          1 + count 0 (drop 1 args)
      else if
        takes_next
        && (is_value category
           || (category = Drop_optional && not next_is_option)
           || category = Keep_optional
              &&
              match following with
              | Some w -> List.mem w optional_switch_values
              | None -> false)
      then 2
      else 1
    in
    let rest = drop length args in
    if
      (not (is_keep category))
      || (category = Keep_value && (not has_value) && not takes_next)
    then Ok ([], rest)
    else Ok (take length args, rest)

let one_shot_of kind arg =
  match (kind, arg) with
  | R.Opencode, "run" -> Some Opencode_run
  | R.Codex, ("exec" | "e") -> Some Codex_exec
  | _ -> None

let vibe_short_flags = [ 'c'; 'h'; 'v' ]

let vibe_one_shot arg =
  List.mem (option_name arg) [ "-p"; "--prompt"; "--prompt-file" ]
  || Launch_text.code_points arg >= 3
     && arg.[0] = '-'
     && arg.[1] <> '-'
     &&
     let n = String.length arg in
     let rec go i =
       if i >= n then false
       else if arg.[i] = 'p' then true
       else if List.mem arg.[i] vibe_short_flags then go (i + 1)
       else false
     in
     go 1

type kept = Kept of string list | Subcommand_seen

let ( let* ) = Result.bind

let restart_replaces kind name =
  match kind with
  | R.Claude ->
      List.mem name
        [ "--session-id"; "--resume"; "-r"; "--continue"; "-c"; "--fork-session"; "--from-pr"; "--file";
          "--messaging-socket-path" ]
  | R.Codex -> List.mem name [ "--last"; "--image"; "-i" ]
  | _ -> false

let kept_options ?(restart = false) kind ~strict args =
  let args = match kind with R.Agy -> List.map go_word args | _ -> args in
  let rec loop kept subcommand_seen = function
    | [] -> Ok (Kept (List.rev kept))
    | arg :: rest
      when kind = R.Agy
           && (arg = "--" || (not (starts_dash arg)) || arg = "-")
           && not ((not subcommand_seen) && List.mem arg agy_subcommands) ->
        let* () =
          refuse_weaker kind rest (Option "a word after the first positional")
        in
        Ok (Kept (List.rev kept))
    | arg :: rest when (not (starts_dash arg)) || arg = "-" ->
        if (not subcommand_seen) && List.mem arg (subcommands kind) then
          match one_shot_of kind arg with
          | Some o -> Error (One_shot o)
          | None ->
              if strict then Error (Strict Non_interactive)
              else Ok Subcommand_seen
        else loop kept (subcommand_seen || arg = "resume") rest
    | arg :: _ when kind = R.Vibe && vibe_one_shot arg ->
        Error (One_shot Vibe_prompt)
    | arg :: rest as args -> (
        let short = short_option kind arg in
        let name =
          match short with Some (n, _) -> n | None -> option_name arg
        in
        match (category kind name, short) with
        | Some c, Some (n, tail) when is_flag c ->
            loop kept subcommand_seen (n :: ("-" ^ tail) :: rest)
        | None, _ ->
            if strict then Error (Strict Unknown_option)
            else
              let* () = refuse_weaker kind rest (Option (option_name arg)) in
              Ok (Kept (List.rev kept))
        | Some c, _ when restart &&
            ((not (is_keep c) && not (restart_replaces kind name)) || name = "--dangerously-bypass-hook-trust") ->
            Error (Strict (Dropped_setting name))
        | Some c, _ -> (
            match rest with
            | (("true" | "false") as v) :: rest'
              when kind = R.Opencode && c = Keep_flag
                   && (not (String.contains arg '='))
                   && short = None ->
                loop (v :: arg :: kept) subcommand_seen rest'
            | _ ->
                let* words, rest =
                  read_option c args
                    ~has_value:(short <> None || String.contains arg '=')
                    ~strict
                in
                loop (List.rev_append words kept) subcommand_seen rest))
  in
  loop [] false args

let settings_option_groups kind ~saved argv =
  let args =
    if saved then Option.value (Launch_entry.entry_args kind argv) ~default:[]
    else argv
  in
  let rec loop groups = function
    | [] -> (List.rev groups, [])
    | "--" :: _ as tail -> (List.rev groups, tail)
    | arg :: _ as args when starts_dash arg && arg <> "-" -> (
        let short = short_option kind arg in
        let name =
          match short with Some (n, _) -> n | None -> option_name arg
        in
        match category kind name with
        | None -> (List.rev groups, args)
        | Some c -> (
            match
              read_option c args
                ~has_value:(short <> None || String.contains arg '=')
                ~strict:false
            with
            | Ok (_, rest) ->
                loop
                  (take (List.length args - List.length rest) args :: groups)
                  rest
            | Error _ -> (List.rev groups, args)))
    | arg :: rest -> loop ([ arg ] :: groups) rest
  in
  loop [] args
