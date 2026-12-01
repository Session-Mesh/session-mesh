(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type tree = Yojson.Safe.t
type host_kind = Native | Python | Other

let starts_with ~prefix s =
  String.length s >= String.length prefix
  && String.sub s 0 (String.length prefix) = prefix

let host_kind exe =
  if
    starts_with ~prefix:"mesh-ptyhost" exe
    || starts_with ~prefix:"mesh_ptyhost" exe
  then Native
  else if starts_with ~prefix:"python" exe then Python
  else Other

let host_kind_name = function
  | Native -> "native"
  | Python -> "python"
  | Other -> "other"

type host_answer = Not_reached | Bad_reply | Failed | Listed of tree

let host_report ~identity ~executable answer =
  let kind =
    Option.map (fun e -> `String (host_kind_name (host_kind e))) executable
  in
  let raw, reply_valid, answered =
    match answer with
    | Not_reached -> (`List [], true, false)
    | Bad_reply -> (`List [], false, true)
    | Failed -> (`List [], true, true)
    | Listed t -> (t, true, true)
  in
  let reply_valid =
    if identity <> None && match raw with `List _ -> false | _ -> true then
      false
    else reply_valid
  in
  let caps =
    match raw with
    | `List items ->
        List.concat_map
          (function
            | `Assoc d -> (
                match List.assoc_opt "pty_capabilities" d with
                | Some (`List l) ->
                    List.filter_map
                      (function
                        | `String s when G5_json.py_len s <= 64 -> Some s
                        | _ -> None)
                      l
                | _ -> [])
            | _ -> [])
          items
    | _ -> []
  in
  let caps =
    List.filteri (fun i _ -> i < 32) (List.sort_uniq String.compare caps)
  in
  `Assoc
    [
      ("running", `Bool (identity <> None || answered));
      ("reply_valid", `Bool reply_valid);
      ("kind", Option.value kind ~default:`Null);
      ("executable", match executable with Some e -> `String e | None -> `Null);
      ("version", `Null);
      ("capabilities", `List (List.map (fun c -> `String c) caps));
    ]

type launch = {
  configured : bool;
  workspace_roots : string list;
  enabled_agents : string list;
  known_agents : string list;
  revision : string option;
  max_roots : int;
  max_path : int;
  defaults : tree;
  agent_options : (string * string list) list;
  options_revision : string;
  options_error : string option;
}

let strings l = `List (List.map (fun s -> `String s) l)

let launch_projection l : tree =
  let options =
    List.sort (fun (a, _) (b, _) -> String.compare a b) l.agent_options
    |> List.map (fun (k, tokens) ->
        (k, `String (String.concat " " (List.map G5_http.shlex_quote tokens))))
  in
  `Assoc
    [
      ("configured", `Bool l.configured);
      ("workspace_roots", strings l.workspace_roots);
      ("enabled_agents", strings (List.sort String.compare l.enabled_agents));
      ("known_agents", strings (List.sort String.compare l.known_agents));
      ("editable", `Bool (l.revision <> None));
      ("revision", match l.revision with Some r -> `String r | None -> `Null);
      ( "limits",
        `Assoc
          [ ("max_roots", `Int l.max_roots); ("max_path", `Int l.max_path) ] );
      ("defaults", l.defaults);
      ("agent_options", `Assoc options);
      ("agent_options_revision", `String l.options_revision);
      ( "agent_options_error",
        match l.options_error with Some e -> `String e | None -> `Null );
      ("agent_options_editable", `Bool (l.options_error = None));
    ]

let runner_max_length = [ ("operator_name", 40) ]
let runner_max_entries = [ ("recent_folders", 8) ]
let bounds l : tree = `Assoc (List.map (fun (k, n) -> (k, `Int n)) l)

let runner_settings_projection ~values ~usable_recent_folders ~max_length
    ~max_entries : tree =
  let fields = match values with `Assoc l -> l | _ -> [] in
  let recent =
    match List.assoc_opt "recent_folders" fields with
    | Some v -> v
    | None -> `List []
  in
  let usable =
    List.fold_left
      (fun acc f -> if List.mem f acc then acc else acc @ [ f ])
      []
      (usable_recent_folders recent)
  in
  let replaced = `List (List.map (fun f -> `String f) usable) in
  let fields =
    if List.mem_assoc "recent_folders" fields then
      List.map
        (fun (k, v) -> if k = "recent_folders" then (k, replaced) else (k, v))
        fields
    else fields @ [ ("recent_folders", replaced) ]
  in
  `Assoc
    [
      ("values", `Assoc fields);
      ("max_length", bounds max_length);
      ("max_entries", bounds max_entries);
    ]

let elevation ~seconds_left : tree =
  `Assoc
    [
      ("active", `Bool (seconds_left > 0));
      ("seconds_left", `Int seconds_left);
      ("duration", `Int G5_config_route.elevation_seconds);
    ]

let accounts_available ~file ~native =
  file <> `Refused && ((not native) || file = `Ok)

let finish ~report ~accounts ~accounts_available ~provisioning ~elevation_left :
    tree =
  let fields = match report with `Assoc l -> l | _ -> [] in
  let fields =
    if provisioning.G5_accounts_route.backends = [] then fields
    else
      List.map
        (fun (k, v) ->
          if k = "capabilities" then
            match v with
            | `Assoc c ->
                ( k,
                  `Assoc
                    (c
                    @ [ ("profile_provision", strings provisioning.backends) ])
                )
            | other -> (k, other)
          else (k, v))
        fields
  in
  `Assoc
    (fields
    @ [
        ("accounts", accounts); ("accounts_available", `Bool accounts_available);
      ]
    @ (if provisioning.backends = [] then []
       else [ ("managed_profile_offers", `List provisioning.profiles) ])
    @ [ ("elevation", elevation ~seconds_left:elevation_left) ])
