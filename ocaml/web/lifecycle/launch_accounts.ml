(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type runner = args:string list -> stdin:string option -> timeout:float -> Helper_process.outcome option

type t = { run : runner; conf_dir : string; view : View_accounts.t }

let runner ~mgr ~clock ~command ~env : runner =
 fun ~args ~stdin ~timeout ->
  Option.map
    (fun executable ->
      Helper_process.run ~mgr ~clock ~env ~executable ~args:("accounts" :: args) ~stdin ~timeout
        Helper_process.Whole)
    command

let create ~mgr ~clock ~command ~env ~conf_dir ~view =
  { run = runner ~mgr ~clock ~command ~env; conf_dir; view }

type unavailable = { message : string; code : string option }

let accounts_file t = Filename.concat t.conf_dir "accounts.json"
let helper_unavailable message = Error { message; code = Some "helper-unavailable" }

(* str(answer.get("error")) of a refusal; repr-like text is the log's only *)
let error_text = function
  | `String s -> s
  | `Null -> "None"
  | other -> Yojson.Safe.to_string other

let run_program (run : runner) ?stdin ?(timeout = 10.) args =
  match run ~args ~stdin ~timeout with
  | None -> helper_unavailable "mesh-platform not found"
  | Some Helper_process.No_answer -> helper_unavailable "mesh-platform did not answer"
  | Some (Helper_process.Exited { code; output }) -> (
      match
        Mesh_jsonl_value.decode
          { Mesh_jsonl_value.max_bytes = String.length output + 1; max_depth = 128; invalid_utf8 = Reject }
          (String.trim output)
      with
      | Error _ -> Error { message = "invalid JSON answer"; code = None }
      | Ok (`Assoc _ as answer) when code = 0 -> Ok answer
      | Ok (`Assoc fields) ->
          let get k = match List.assoc_opt k fields with Some v -> v | None -> `Null in
          Error
            {
              message = error_text (get "error");
              code = (match get "code" with `String c -> Some c | _ -> None);
            }
      | Ok other -> Error { message = error_text other; code = None })

let program t ?stdin ?timeout args = run_program t.run ?stdin ?timeout args

let declared t =
  ignore (View_accounts.refresh t.view);
  (View_accounts.accounts t.view).Front_config.declared

let native_profile_mode t = View_accounts.native_profile_mode t.view

let refused { G5_aliases.status; text } =
  match status with
  | 409 -> G7b_error.conflict text
  | _ -> G7b_error.bad_request text

let log line = print_endline line; flush stdout

let account_environment t ~account ~agent =
  let prepare id =
    match program t [ "prepare"; accounts_file t; id ] with
    | Ok (`Assoc fields) -> List.assoc_opt "account" fields
    | Ok _ -> None
    | Error { message; _ } ->
        log (Printf.sprintf "account alias %s refused: %s" id message);
        None
  in
  let declared = match account with None -> [] | Some _ -> declared t in
  match
    G5_aliases.account_environment ~declared ~prepare ~account ~agent:(Option.value agent ~default:"")
  with
  | Ok env -> Ok (`Assoc (List.map (fun (k, (f : G5_ids.Folder.t)) -> (k, `String (f :> string))) env))
  | Error r when r.G5_aliases.text = G5_env.unknown
                 && (View_accounts.accounts t.view).Front_config.file = Front_config.Refused ->
      Error (G7b_error.bad_request G5_env.refused)
  | Error r -> Error (refused r)

let profile_launch_context t ~account ~agent ~expected_revision =
  let fetch ~backend ~account ~expected_revision =
    match
      program t ([ "launch-context"; accounts_file t; backend; account ] @ Option.to_list expected_revision)
    with
    | Ok (`Assoc fields) ->
        G5_aliases.Answered (match List.assoc_opt "context" fields with Some c -> c | None -> `Null)
    | Ok _ -> G5_aliases.Answered `Null
    | Error { message; code } ->
        if code <> Some "profile-context-changed" then log ("account launch context refused: " ^ message);
        G5_aliases.Unavailable code
  in
  match
    G5_aliases.profile_launch_context ~native:(native_profile_mode t) ~account
      ~agent:(Option.value agent ~default:"") ~expected_revision ~fetch
  with
  | Ok c -> Ok c
  | Error r -> Error (refused r)
