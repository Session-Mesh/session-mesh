(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The probe tests/restore-launch-vectors.test.ts runs beside server.py: a JSON
   array of cases on standard input, the array of their outcomes on standard
   output. Usage: probe <source dir>. The installation (board bridge, project
   hooks) is read from the process environment as agentmcp.py reads it at
   import; each case adds its own variables to that environment, as the
   Python driver adds them to os.environ. *)

let fail m =
  prerr_endline m;
  exit 2

let field k = function `Assoc f -> List.assoc_opt k f | _ -> None
let str k j = match field k j with Some (`String s) -> s | _ -> fail ("missing " ^ k)
let str_opt k j = match field k j with Some (`String s) -> Some s | Some `Null | None -> None | Some _ -> fail k
let json k j = match field k j with Some v -> v | None -> `Null

let strings k j =
  match field k j with Some (`List l) -> List.map (function `String s -> s | _ -> fail k) l | _ -> []

let process_env () =
  List.map
    (fun kv ->
      match String.index_opt kv '=' with
      | Some i -> (String.sub kv 0 i, String.sub kv (i + 1) (String.length kv - i - 1))
      | None -> (kv, ""))
    (Array.to_list (Unix.environment ()))

(* os.environ updated with the case's pairs *)
let environ_of case =
  let extra =
    match field "env" case with
    | Some (`Assoc l) -> List.map (function k, `String v -> (k, v) | _ -> fail "env") l
    | _ -> []
  in
  extra @ List.filter (fun (k, _) -> not (List.mem_assoc k extra)) (process_env ())

let outcome ok = function
  | Ok v -> `Assoc [ ("ok", ok v) ]
  | Error (G7b_error.Http h) ->
      `Assoc [ ("status", `Int (G7b_error.code h.status)); ("text", `String (G7b_error.text_of h)) ]
  | Error (G7b_error.Crash m) ->
      let name = match String.index_opt m ':' with Some i -> String.sub m 0 i | None -> m in
      `Assoc [ ("crash", `String name) ]
  | Error e -> `Assoc [ ("other", `String (G7b_error.message e)) ]

let words l = `List (List.map (fun s -> `String s) l)
let opt_str = function Some s -> `String s | None -> `Null

let account_folder case ~account ~kind:_ =
  match json "folders" case with `Assoc l -> (match List.assoc_opt account l with Some (`String f) -> Some f | _ -> None) | _ -> None

(* _profile_launch_context answered by the case: its context, or its refusal; the calls recorded *)
let profile case calls ~account ~agent ~revision =
  calls := `List [ `String account; `String agent; `String revision ] :: !calls;
  match json "profile" case with
  | `Assoc [ ("status", `Int 409); ("text", `String t) ] -> Error (G7b_error.conflict t)
  | `Null -> Ok None
  | c -> Ok (Some c)

let with_calls calls = function
  | `Assoc f -> `Assoc (f @ [ ("calls", `List (List.rev !calls)) ])
  | other -> other

let run ~install ~home case =
  let environ = environ_of case in
  match str "op" case with
  | "inject" -> (
      match Launch_agent.Agent.of_string (str "kind" case) with
      | None -> fail "kind"
      | Some kind -> (
          match Launch_inject.inject install kind (strings "argv" case) with
          | Ok argv -> `Assoc [ ("ok", words argv) ]
          | Error Launch_inject.Pi_mcp_disabled -> `Assoc [ ("crash", `String "ValueError") ]
          | Error Launch_inject.Unreadable_board_config -> `Assoc [ ("refused", `Bool true) ]))
  | "resume" ->
      let fs = Launch_fs.real ~env:(fun k -> List.assoc_opt k environ) in
      outcome words
        (Restore_launch.resume_argv ~install ~fs ~environ ~home (json "agent" case)
           (match json "context" case with `Null -> None | c -> Some c))
  | "found" ->
      `Assoc
        [ ("ok", `Bool (Restore_launch.conversation_found_in_root ~root:(str_opt "root" case) ~kind:(str "kind" case) ~sid:(str "sid" case))) ]
  | "missing" ->
      `Assoc
        [
          ( "ok",
            `Bool
              (Restore_launch.conversation_missing ~environ ~home ~account_folder:(account_folder case)
                 ~kind:(str "kind" case) ~sid:(str "sid" case) ~account:(str_opt "account" case)
                 ~bound_default_root:(str_opt "bound" case)) );
        ]
  | "pi_path" ->
      `Assoc [ ("ok", opt_str (Restore_launch.pi_session_path ~environ ~home (str "sid" case) (str_opt "dir" case))) ]
  | "identity" ->
      let entry, reason =
        Restore_launch.restore_identity_on_disk ~environ ~home ~account_folder:(account_folder case)
          (json "entry" case, str_opt "reason" case)
      in
      `Assoc [ ("ok", `List [ entry; opt_str reason ]) ]
  | "pi_offer" -> `Assoc [ ("ok", `Bool (Restore_launch.unavailable_pi_profile_offer (json "entry" case))) ]
  | ("launch_context" | "verified") as op ->
      let calls = ref [] in
      let native = json "native" case = `Bool true in
      let f =
        if op = "verified" then Restore_launch.verified_restore_context ~empty:false ~native ~environ ~home
        else Restore_launch.restore_launch_context ~native ~environ
      in
      with_calls calls
        (outcome (function Some c -> c | None -> `Null) (f ~profile:(profile case calls) (json "entry" case)))
  | op -> fail ("unknown op " ^ op)

let () =
  let source_dir = Sys.argv.(1) in
  let hooks =
    match Launch_json.decode (In_channel.with_open_bin (Filename.concat source_dir "agent-hooks.json") In_channel.input_all) with
    | Ok v -> v
    | Error _ -> fail "agent-hooks.json"
  in
  let install =
    match Launch_install.load ~env:Sys.getenv_opt ~source_dir ~hooks with
    | Ok i -> i
    | Error e -> fail (Launch_install.error_message e)
  in
  let home = match Sys.getenv_opt "HOME" with Some h -> h | None -> fail "HOME" in
  match Yojson.Safe.from_string (In_channel.input_all stdin) with
  | `List cases ->
      print_string (Yojson.Safe.to_string (`List (List.map (run ~install ~home) cases)));
      print_newline ()
  | _ -> fail "expected an array of cases"
