(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


open G7b_error

type json = Yojson.Safe.t

module type ENV = sig
  val expand_user : string -> string
  val is_dir : string -> bool
  val allows_cwd : string -> bool
  val agent_presets : unit -> string list
  val preset_command : string -> string option
  val resumable : unit -> string list
  val agent_type : string -> string
  val parse_launch_options : string -> json -> string list G7b_error.r
  val stored_options : string -> string list G7b_error.r
  val effective_launch : string -> string list -> string list -> string list G7b_error.r
  val new_uuid : unit -> string
  val client_policy : known_agent:string -> G7b_launch.client_policy
  val choose_session : known_agent:string -> new_uuid:(unit -> string) -> string list ->
    string list * (string * string * string) option
  val managed_reference : preset:string -> json -> bool
  val new_session : extra:G7b_session.extra -> include_created:bool -> G7b_launch.start -> (string * json option) G7b_error.r
  val record_recent_folder : string -> unit
end

let account_unknown = "Unknown account alias (accounts.json on the runner)"
let managed_profile_refused = "Managed profile unavailable or changed; no session started"

let account_id = G7b_ids.account_id
let accounts_digest = G7b_ids.accounts_digest

let keys = function `Assoc l -> List.sort_uniq compare (List.map fst l) | _ -> []

module Make (E : ENV) = struct
  let api_new ~body =
    let* body = G7b_body.json_object body in
    let get k = G7b_py.get_or_null body k in
    let has k = Option.is_some (G7b_py.get body k) in
    let cwd = E.expand_user (G7b_pystr.str (if G7b_py.truthy (get "cwd") then get "cwd" else `String "~")) in
    if not (E.is_dir cwd) then Error (bad_request ("Folder not found: " ^ cwd))
    else if not (E.allows_cwd cwd) then Error (forbidden G7b_launch.outside_workspace_roots)
    else
      let presets = E.agent_presets () in
      let* kind =
        match G7b_py.get body "preset" with
        | None -> Ok "shell"
        | Some (`String k) when k = "shell" || k = "custom" || List.mem k presets -> Ok k
        | Some (`List _ | `Assoc _) -> Error (Crash "TypeError: unhashable type")
        | Some (`String _ | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _) ->
            Error (bad_request "Unknown or disabled preset")
      in
      let* options = if has "managed_profile" then Ok [] else E.parse_launch_options kind (get "options") in
      let text k = G7b_pystr.strip (G7b_pystr.str (if G7b_py.truthy (get k) then get k else `String "")) in
      let command = if kind = "custom" then Some (text "command") else E.preset_command kind in
      let name = text "name" in
      if name <> "" && not (G7b_body.valid_name name) then
        Error (bad_request "Invalid name (letters, digits, - and _)")
      else
        let agent = if List.mem kind presets then Some (E.agent_type kind) else None in
        let* account =
          match get "account" with
          | `Null -> Ok None
          | `String a when account_id a -> Ok (Some a)
          | `String _ | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ -> Error (bad_request account_unknown)
        in
        let managed = get "managed_profile" in
        let* () =
          if has "managed_profile" then
            let allowed = [ "cwd"; "include_created"; "managed_profile"; "name"; "preset" ] in
            if
              (not (E.managed_reference ~preset:kind managed))
              || (not (List.for_all (fun k -> List.mem k allowed) (keys body)))
              || Option.is_some account
            then Error (conflict managed_profile_refused)
            else Ok ()
          else Ok ()
        in
        let* stored = match agent with Some _ -> E.stored_options kind | None -> Ok [] in
        let* command, conversation =
          match agent with
          | Some agent when managed = `Null ->
              let* argv = E.effective_launch kind stored options in
              let argv, conversation = E.choose_session ~known_agent:agent ~new_uuid:E.new_uuid argv in
              Ok (Some (G7b_py.shlex_join argv), conversation)
          | Some _ | None -> Ok (command, None)
        in
        let base =
          if name <> "" then name
          else Printf.sprintf "%s-%s" (G7b_pystr.path_name cwd) (if kind <> "custom" then kind else "cmd")
        in
        let start =
          {
            (G7b_launch.start ~base ~cwd) with
            command;
            agent = (match agent with Some a when List.mem a (E.resumable ()) -> Some a | Some _ | None -> None);
            known_agent = agent;
            conversation;
            account;
            fresh = Option.fold ~none:false
              ~some:(fun known_agent -> (E.client_policy ~known_agent).fresh_on_new_session) agent;
          }
        in
        let extra = { G7b_session.no_extra with managed_profile = (if managed = `Null then None else Some managed) } in
        let include_created = get "include_created" = `Bool true in
        let* name, created = E.new_session ~extra ~include_created start in
        E.record_recent_folder cwd;
        let identity = match created with Some value when include_created -> [ ("created", value) ] | _ -> [] in
        Ok (G7b_body.json (`Assoc (("id", `String name) :: identity)))
end
