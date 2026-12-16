(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t
type environ = (string * string) list

let crash_of_shlex = function
  | Launch_shlex.No_closing_quotation ->
      G7b_error.Crash "ValueError: No closing quotation"
  | Launch_shlex.No_escaped_character ->
      G7b_error.Crash "ValueError: No escaped character"

let is_abs p = String.length p > 0 && p.[0] = '/'

(* ------------------------------------------------------- Codex hook trust *)

let hook_trust_flag = "--dangerously-bypass-hook-trust"
let os_defpath = "/bin:/usr/bin"

(* The code points of valid UTF-8. *)
let code_points s =
  List.rev
    (Uutf.String.fold_utf_8
       (fun acc _ d ->
         match d with `Uchar u -> u :: acc | `Malformed _ -> Uchar.rep :: acc)
       [] s)

(* Python's [\d] on a str: a decimal digit (general category Nd). *)
let decimal u =
  match Uucp.Gc.general_category u with
  | `Nd -> (
      match Uucp.Num.numeric_value u with
      | `Nums [ `Num n ] -> Some (Int64.to_int n)
      | `Nums _ | `NaN -> None)
  | `Lu | `Ll | `Lt | `Lm | `Lo | `Mn | `Mc | `Me | `Nl | `No | `Pc | `Pd | `Ps
  | `Pe | `Pi | `Pf | `Po | `Sm | `Sc | `Sk | `So | `Zs | `Zl | `Zp | `Cc | `Cf
  | `Cs | `Co | `Cn ->
      None

(* re.fullmatch(r"codex-cli (\d+)\.(\d+)\.(\d+)", text): the three groups'
   digit values. *)
let codex_version text =
  let prefix =
    List.map Uchar.of_char (List.of_seq (String.to_seq "codex-cli "))
  in
  let rec drop_prefix p s =
    match (p, s) with
    | [], rest -> Some rest
    | c :: p, d :: s when Uchar.equal c d -> drop_prefix p s
    | _ :: _, _ -> None
  in
  let rec digits acc = function
    | u :: rest when decimal u <> None ->
        digits (Option.get (decimal u) :: acc) rest
    | rest -> if acc = [] then None else Some (List.rev acc, rest)
  in
  let dot = Uchar.of_char '.' in
  match drop_prefix prefix (code_points text) with
  | None -> None
  | Some rest -> (
      match digits [] rest with
      | Some (a, d :: rest) when Uchar.equal d dot -> (
          match digits [] rest with
          | Some (b, d :: rest) when Uchar.equal d dot -> (
              match digits [] rest with
              | Some (c, []) -> Some (a, b, c)
              | Some (_, _ :: _) | None -> None)
          | Some (_, _) | None -> None)
      | Some (_, _) | None -> None)

(* int(digits), compared without overflow. *)
let rec significant = function 0 :: rest -> significant rest | l -> l

let at_least_0_135 (a, b, _c) =
  match significant a with
  | _ :: _ -> true
  | [] -> (
      match significant b with
      | [] | [ _ ] | [ _; _ ] -> false
      | [ x; y; z ] -> (x * 100) + (y * 10) + z >= 135
      | _ :: _ :: _ :: _ :: _ -> true)

let codex_hook_trust_executable (sys : Lh_sys.t) environ =
  let path = Option.value ~default:os_defpath (List.assoc_opt "PATH" environ) in
  match Lh_common.which sys "codex" ~path with
  | None -> None
  | Some executable when not (is_abs executable) -> None
  | Some executable -> (
      let probe_env =
        List.filter_map
          (fun key ->
            Option.map (fun v -> (key, v)) (List.assoc_opt key environ))
          [ "PATH"; "HOME" ]
      in
      match
        sys.run
          ~argv:[ executable; "--version" ]
          ~env:probe_env ~cwd:"/" ~timeout:3.
      with
      | Error (Lh_sys.Run_failed | Lh_sys.Undecodable) -> None
      | Ok out -> (
          match codex_version (Mesh_python_text.unicode_strip out) with
          | Some v when at_least_0_135 v -> Some executable
          | Some _ | None -> None))

let contains_sub s sub =
  let n = String.length s and m = String.length sub in
  let rec at i = i + m <= n && (String.sub s i m = sub || at (i + 1)) in
  at 0

let prepare_codex_hook_trust ~trusted_executable command =
  let flag = hook_trust_flag in
  if command = "" || not (contains_sub command flag) then Ok command
  else
    match Launch_shlex.split command with
    | Error e -> Error (crash_of_shlex e)
    | Ok words -> (
        match words with
        | "codex" :: rest when List.mem flag words -> (
            match trusted_executable () with
            | Some executable -> Ok (Launch_shlex.join (executable :: rest))
            | None ->
                Ok (Launch_shlex.join (List.filter (fun w -> w <> flag) words)))
        | _ :: _ | [] -> Ok command)

(* -------------------------------------------------------- home directory *)

let rstrip_slashes s =
  let n = ref (String.length s) in
  while !n > 0 && s.[!n - 1] = '/' do
    decr n
  done;
  String.sub s 0 !n

let path_home environ =
  let home =
    match List.assoc_opt "HOME" environ with
    | Some h -> Some h
    | None -> (
        try Some (Unix.getpwuid (Unix.getuid ())).Unix.pw_dir
        with Not_found -> None)
  in
  match home with
  | None -> None
  | Some h ->
      let h = rstrip_slashes h in
      let h = if h = "" then "/" else h in
      if h.[0] = '~' then None else Some h

let is_home_directory ~home ~realpath cwd =
  match realpath cwd with
  | None -> false
  | Some resolved -> (
      match home () with
      | None -> false
      | Some h -> (
          match realpath h with None -> false | Some r -> resolved = r))

(* --------------------------------------------------------- default account *)

let validate_default_restore ~environ ~known_agent ~revision =
  let changed =
    G7b_error.conflict "Default account context changed; resume refused"
  in
  if not (G7b_ids.accounts_digest (`String revision)) then Error changed
  else
    let unbound =
      G7b_error.conflict "Default account context unavailable; resume refused"
    in
    match known_agent with
    | None -> Error unbound
    | Some agent -> (
        match Account_context.default_context agent environ with
        | Error _ -> Error unbound
        | Ok c -> if c.context_revision = revision then Ok () else Error changed
        )

let dedup names =
  List.rev
    (List.fold_left
       (fun acc n -> if List.mem n acc then acc else n :: acc)
       [] names)

let default_label = "Default account"

let configuration_launch_context = function
  | `Assoc fields ->
      `Assoc (List.map (fun (k, v) -> (k, if k <> "unset" then v else
        match v with `List keys -> `List (List.filter (( = ) (`String "CLAUDE_CONFIG_DIR")) keys) | _ -> `List [])) fields)
  | other -> other

let default_switch_context ~environ ~agent ~expected_revision =
  match agent with
  | "opencode" ->
      Error
        (G7b_error.conflict "OpenCode switching requires two named profiles")
  | "pi" ->
      Error (G7b_error.conflict "Pi switching requires two named profiles")
  | _ -> (
      match Account_context.default_context agent environ with
      | Error _ ->
          Error
            (G7b_error.conflict
               "Default account context is unavailable; nothing was stopped")
      | Ok c ->
          let revision = c.context_revision in
          if expected_revision <> None && expected_revision <> Some revision
          then
            Error
              (G7b_error.conflict
                 "Account profile context changed; nothing was stopped")
          else
            let root = c.root in
            let variable =
              if agent = "codex" then "CODEX_HOME" else "CLAUDE_CONFIG_DIR"
            in
            let role, child =
              if agent = "codex" then ("state", "sessions")
              else ("history", "projects")
            in
            let unset =
              dedup
                (G5_env.provider_overrides @ G5_env.account_overrides variable
                 @ if c.claude_home = None then [] else [ variable ])
            in
            Ok
              (`Assoc
                 [
                   ("backend", `String agent);
                   ("id", `String "default");
                   ("label", `String default_label);
                   ("env", `Assoc [ (match c.claude_home with Some home -> ("HOME", `String home) | None -> (variable, `String root)) ]);
                   ( "roots",
                     `Assoc
                       [
                         ("config", `String root);
                         (role, `String (Lh_common.os_path_join root child));
                       ] );
                   ("unset", `List (List.map (fun n -> `String n) unset));
                   ("context_revision", `String revision);
                 ]))

(* ---------------------------------------------------------- profile launch *)

type profile = { env : (string * string) list; unset : string list }

(* dict.update / json.loads: a present key keeps its place, takes the value. *)
let set_key pairs (k, v) =
  if List.mem_assoc k pairs then
    List.map (fun (k', v') -> if k' = k then (k', v) else (k', v')) pairs
  else pairs @ [ (k, v) ]

let profile_of_json (j : json) =
  match j with
  | `Assoc fields -> (
      let env =
        match List.assoc_opt "env" fields with
        | Some (`Assoc pairs) ->
            List.fold_left
              (fun acc (k, v) ->
                match (acc, v) with
                | Some acc, `String s -> Some (set_key acc (k, s))
                | Some _, _ | None, _ -> None)
              (Some []) pairs
        | Some _ | None -> None
      in
      let unset =
        match List.assoc_opt "unset" fields with
        | Some (`List names) ->
            List.fold_right
              (fun n acc ->
                match (n, acc) with
                | `String s, Some acc -> Some (s :: acc)
                | _, Some _ | _, None -> None)
              names (Some [])
        | Some _ | None -> None
      in
      match (env, unset) with
      | Some env, Some unset -> Some { env; unset }
      | Some _, None | None, Some _ | None, None -> None)
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `List _ ->
      None

let profile_environ ~environ p =
  let kept = List.filter (fun (k, _) -> not (List.mem k p.unset)) environ in
  List.fold_left set_key kept p.env

let profile_command command = function
  | None -> command
  | Some p ->
      String.concat " "
        (("env" :: List.map (fun n -> "-u " ^ n) p.unset)
        @ List.map (fun (k, v) -> k ^ "=" ^ Launch_shlex.quote v) p.env
        @ [ command ])

let starts_with ~prefix s =
  String.length s >= String.length prefix
  && String.sub s 0 (String.length prefix) = prefix

let competing =
  [
    "--session-dir";
    "--continue";
    "-c";
    "--resume";
    "-r";
    "--session-id";
    "--fork";
    "--no-session";
  ]

let competing_prefixes =
  [ "--session-dir="; "--session-id="; "--session="; "--fork=" ]

let pi_command ~extension ~selected_transcript ~(runtime : Lh_pi.runtime)
    ~session_dir command =
  let session_dir =
    match session_dir with Some "" | None -> None | Some d -> Some d
  in
  match Launch_shlex.split command with
  | Error e -> Error (crash_of_shlex e)
  | Ok argv -> (
      match argv with
      | "pi" :: options -> (
          let refused =
            match session_dir with
            | None -> None
            | Some dir -> (
                if
                  List.exists
                    (fun flag ->
                      List.mem flag competing
                      || List.exists
                           (fun prefix -> starts_with ~prefix flag)
                           competing_prefixes)
                    options
                then
                  Some
                    (G7b_error.conflict
                       "Selected Pi profile refuses competing session options")
                else
                  let outside =
                    G7b_error.conflict
                      "Pi conversation is outside the selected profile"
                  in
                  let rec sessions i acc = function
                    | [] -> List.rev acc
                    | "--session" :: rest -> sessions (i + 1) (i :: acc) rest
                    | _ :: rest -> sessions (i + 1) acc rest
                  in
                  match sessions 0 [] options with
                  | [] -> None
                  | [ i ] -> (
                      match List.nth_opt options (i + 1) with
                      | None -> Some outside
                      | Some path ->
                          if selected_transcript path dir then None
                          else Some outside)
                  | _ :: _ :: _ -> Some outside)
          in
          match refused with
          | Some e -> Error e
          | None ->
              let overlay = Lh_types.Abs_path.to_string runtime.overlay in
              let executable = Lh_types.Abs_path.to_string runtime.executable in
              let environment =
                "PI_CODING_AGENT_DIR=" ^ Launch_shlex.quote overlay ^ " "
                ^
                match session_dir with
                | Some dir ->
                    "PI_CODING_AGENT_SESSION_DIR=" ^ Launch_shlex.quote dir
                    ^ " "
                | None -> ""
              in
              Ok
                (environment
                ^ Launch_shlex.join
                    (executable :: "--extension" :: extension
                     ::
                     (match session_dir with
                     | Some dir -> [ "--session-dir"; dir ]
                     | None -> [])
                    @ options)))
      | _ :: _ | [] -> Error (G7b_error.bad_request "Non-canonical Pi command"))

(* ---------------------------------------------------------- launch options *)

let options_max_chars = 2048
let options_max_tokens = 32
let options_max_token = 512

let count_code_points s =
  let n = ref 0 in
  String.iter (fun c -> if Char.code c land 0xC0 <> 0x80 then incr n) s;
  !n

let parse_launch_options ~enabled ~kind (value : json option) =
  let bad text = Error (G7b_error.bad_request text) in
  match value with
  | None | Some `Null -> Ok []
  | Some (`String s) -> (
      if Mesh_python_text.unicode_strip s = "" then Ok []
      else if not (List.mem kind enabled) then
        bad "Options are for a known agent only"
      else if count_code_points s > options_max_chars then
        bad
          (Printf.sprintf "Options are longer than %d characters"
             options_max_chars)
      else if String.exists (fun c -> c = '\n' || c = '\r' || c = '\000') s then
        bad "Options must be on one line"
      else
        match Launch_shlex.split s with
        | Error Launch_shlex.No_closing_quotation ->
            bad "Options cannot be read: No closing quotation"
        | Error Launch_shlex.No_escaped_character ->
            bad "Options cannot be read: No escaped character"
        | Ok tokens ->
            if List.mem "" tokens then bad "Options hold an empty argument"
            else if List.length tokens > options_max_tokens then
              bad
                (Printf.sprintf "Options are more than %d tokens"
                   options_max_tokens)
            else if
              List.exists
                (fun t -> count_code_points t > options_max_token)
                tokens
            then
              bad
                (Printf.sprintf "One option is longer than %d bytes"
                   options_max_token)
            else Ok tokens)
  | Some (`Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _) ->
      bad "Options must be a string"

(* ------------------------------------------------------------------ board entry *)

(* agentmcp._starts_board_executable *)
let starts_board_executable name command args =
  let executable = name ^ "-mcp" in
  match command with
  | Some (`String c) when String.length c > 0 && c.[0] = '/' -> Filename.basename c = executable && args = `List []
  | Some (`String "opam") -> (
      match args with
      | `List [ first; `String switch; third; fourth ] ->
          let prefix = "--switch=" in
          first = `String "exec"
          && String.starts_with ~prefix switch
          && (let d = String.sub switch (String.length prefix) (String.length switch - String.length prefix) in
              String.length d > 0 && d.[0] = '/')
          && third = `String "--" && fourth = `String executable
      | _ -> false)
  | _ -> false

(* agentmcp._is_board_server(name, server) for Claude (codex=False) *)
let claude_board_server name server =
  List.mem name [ "mesh-board"; "mesh-work"; "mesh-notes" ]
  ||
  match server with
  | `Assoc fields ->
      (* a repeated key keeps its last value, as json.loads *)
      let get k = List.fold_left (fun acc (k', v) -> if k = k' then Some v else acc) None fields in
      String.length name > String.length "-board"
      && String.ends_with ~suffix:"-board" name
      && starts_board_executable name (get "command") (Option.value (get "args") ~default:(`List []))
      && List.for_all (fun (k, _) -> k = "command" || k = "args") fields
  | _ -> false

(* whether _claude_without_board(value) differs from value: a JSON object whose mcpServers object
   names a board server *)
let value_has_board value =
  match Yojson.Safe.from_string value with
  | exception Yojson.Json_error _ -> false
  | `Assoc fields -> (
      let last k = List.fold_left (fun acc (k', v) -> if k = k' then Some v else acc) None fields in
      match last "mcpServers" with
      | Some (`Assoc servers) ->
          let names = List.sort_uniq compare (List.map fst servers) in
          List.exists
            (fun name ->
              let server = List.fold_left (fun acc (k, v) -> if k = name then Some v else acc) None servers in
              claude_board_server name (Option.value server ~default:`Null))
            names
      | _ -> false)
  | _ -> false

let claude_board_entry argv =
  let rec scan = function
    | [] -> false
    | "--mcp-config" :: rest ->
        let rec values acc = function
          | v :: rest when not (String.starts_with ~prefix:"-" v) -> values (v :: acc) rest
          | rest -> (acc, rest)
        in
        let vs, rest = values [] rest in
        List.exists value_has_board vs || scan rest
    | arg :: rest when String.starts_with ~prefix:"--mcp-config=" arg ->
        let p = String.length "--mcp-config=" in
        value_has_board (String.sub arg p (String.length arg - p)) || scan rest
    | _ :: rest -> scan rest
  in
  scan argv
