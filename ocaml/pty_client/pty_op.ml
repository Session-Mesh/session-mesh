(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Pty_value

type ack =
  | Acked
  | Not_acked
  | Refused_because of string
  | Other_ack of Json.t

type 'a row = Row of 'a | Unreadable of Json.t

type session = {
  name : Name.t;
  created : Created.t;
  meta : Json.t option;
  pid : int option;
  cwd : string option;
  activity : float option;
  last_input : float option;
  attached : int option;
  raw : Json.t;
}

type bound = { name : Name.t; creation_receipt : string; created : Created.t }
type stop = Stopped of Created.t | Not_stopped of string
type cancel = Cancelled of bool | Cancel_stale | Cancel_other of Json.t
type notify = { ok : bool; accepted : bool; reason : string option }

type process_binding = {
  agent_pid : int;
  agent_incarnation : string;
  agent_input_at : Created.t option;
}

type fence = {
  name : Name.t;
  created : Created.t;
  creation_receipt : string;
  fence_id : string;
}

type _ t =
  | List : session row list t
  | List_bound : bound row list t
  | New : {
      name : Name.t;
      cwd : string;
      command : string option;
      env : (string * string) list;
      meta : Json.obj;
    }
      -> unit t
  | Kill_if : { name : Name.t; created : Created.t } -> ack t
  | Start_if : {
      name : Name.t;
      created : Created.t;
      command : string;
      meta : Json.obj option;
      fence_id : string option;
    }
      -> ack t
  | Stop_agent_if : {
      name : Name.t;
      created : Created.t;
      agent : string;
      fence_id : string option;
      process : process_binding option;
    }
      -> stop t
  | Cancel_submit : { name : Name.t; created : Created.t } -> cancel t
  | Notify_if : {
      name : Name.t;
      created : Created.t;
      agent : string;
      notification_id : string;
      count : int;
      through_seq : int;
      idle_since : Created.t;
    }
      -> notify t
  | Switch_input_acquire : fence -> ack t
  | Switch_input_release : fence -> ack t
  | Processes : int list -> Json.t t
  | Update_notice : Json.obj option t
  | Update_notes : Json.obj option t

let name : type a. a t -> string = function
  | List -> "list"
  | List_bound -> "list_bound"
  | New _ -> "new"
  | Kill_if _ -> "kill_if"
  | Start_if _ -> "start_if"
  | Stop_agent_if _ -> "stop_agent_if"
  | Cancel_submit _ -> "cancel_submit"
  | Notify_if _ -> "notify_if"
  | Switch_input_acquire _ -> "switch_input_acquire"
  | Switch_input_release _ -> "switch_input_release"
  | Processes _ -> "processes"
  | Update_notice -> "update_notice"
  | Update_notes -> "update_notes"

let str s = `String s
let name_json n = str (Name.to_string n)
let opt key f = function None -> [] | Some v -> [ (key, f v) ]

let fence_fields (f : fence) =
  [
    ("name", name_json f.name);
    ("created", Created.to_json f.created);
    ("creation_receipt", str f.creation_receipt);
    ("fence_id", str f.fence_id);
  ]

let request : type a. a t -> Yojson.Safe.t =
 fun op ->
  let fields =
    match op with
    | List | List_bound | Update_notice | Update_notes -> []
    | New { name; cwd; command; env; meta } ->
        [
          ("name", name_json name);
          ("cwd", str cwd);
          ("command", match command with None -> `Null | Some c -> str c);
          ("env", `Assoc (List.map (fun (k, v) -> (k, str v)) env));
          ("meta", Json.obj_to_yojson meta);
        ]
    | Kill_if { name; created } | Cancel_submit { name; created } ->
        [ ("name", name_json name); ("created", Created.to_json created) ]
    | Start_if { name; created; command; meta; fence_id } ->
        [
          ("name", name_json name);
          ("created", Created.to_json created);
          ("command", str command);
        ]
        @ opt "meta" Json.obj_to_yojson meta
        @ opt "fence_id" str fence_id
    | Stop_agent_if { name; created; agent; fence_id; process } ->
        [
          ("name", name_json name);
          ("created", Created.to_json created);
          ("agent", str agent);
        ]
        @ opt "fence_id" str fence_id
        @ (match process with
          | None -> []
          | Some p ->
              [
                ("agent_pid", `Int p.agent_pid);
                ("agent_incarnation", str p.agent_incarnation);
              ]
              @ opt "agent_input_at" Created.to_json p.agent_input_at)
    | Notify_if
        {
          name;
          created;
          agent;
          notification_id;
          count;
          through_seq;
          idle_since;
        } ->
        [
          ("name", name_json name);
          ("created", Created.to_json created);
          ("agent", str agent);
          ("notification_id", str notification_id);
          ("count", `Int count);
          ("through_seq", `Int through_seq);
          ("idle_since", Created.to_json idle_since);
        ]
    | Switch_input_acquire f | Switch_input_release f -> fence_fields f
    | Processes pids -> [ ("pids", `List (List.map (fun p -> `Int p) pids)) ]
  in
  `Assoc (("op", `String (name op)) :: fields)

let encode op = Py_json.dumps (request op)

(* ---- answers *)

let ( let* ) = Result.bind

(* Python's [x is True] / [x is False]. *)
let ack reply =
  match reply with
  | `Assoc [ ("ok", `Bool true) ] -> Acked
  | `Assoc [ ("ok", `Bool false) ] -> Not_acked
  | `Assoc [ ("ok", `Bool false); ("reason", `String r) ]
  | `Assoc [ ("reason", `String r); ("ok", `Bool false) ] ->
      Refused_because r
  | _ -> Other_ack (Json.of_yojson reply)

let float_field key row =
  match member key row with
  | Some (`Float f) -> Some f
  | Some (`Int n) -> Some (float_of_int n)
  | Some _ | None -> None

let session_row row : session row =
  match (member "name" row, Option.bind (member "created" row) Created.of_json)
  with
  | Some (`String text), Some created -> (
      match Name.of_string text with
      | None -> Unreadable (Json.of_yojson row)
      | Some name ->
          Row
            {
              name;
              created;
              meta = Option.map Json.of_yojson (member "meta" row);
              pid =
                (match member "pid" row with Some (`Int p) -> Some p | _ -> None);
              cwd =
                (match member "cwd" row with
                | Some (`String c) -> Some c
                | _ -> None);
              activity = float_field "activity" row;
              last_input = float_field "last_input" row;
              attached =
                (match member "attached" row with
                | Some (`Int n) -> Some n
                | _ -> None);
              raw = Json.of_yojson row;
            })
  | _ -> Unreadable (Json.of_yojson row)

let bound_row row : bound row =
  match
    ( member "name" row,
      member "creation_receipt" row,
      Option.bind (member "created" row) Created.of_json )
  with
  | Some (`String text), Some (`String creation_receipt), Some created -> (
      match Name.of_string text with
      | Some name -> Row { name; creation_receipt; created }
      | None -> Unreadable (Json.of_yojson row))
  | _ -> Unreadable (Json.of_yojson row)

let rows what f = function
  | `List items -> Ok (List.map f items)
  | _ -> Error (what ^ ": a list")

let reason_ok r =
  let n = String.length r in
  n >= 1 && n <= 40
  && String.for_all (fun c -> (c >= 'a' && c <= 'z') || c = '_') r

let stop reply =
  match reply with
  | `Assoc _ -> (
      let created = Option.bind (member "created" reply) Created.of_json in
      match (member "ok" reply, created) with
      | Some (`Bool true), Some created -> Stopped created
      | _ ->
          Not_stopped
            (match member "reason" reply with
            | Some (`String r) when reason_ok r -> r
            | _ -> "refused"))
  | _ -> Not_stopped "refused"

let cancel reply =
  match reply with
  | `Assoc [ ("ok", `Bool true); ("cancelled", `Bool b) ]
  | `Assoc [ ("cancelled", `Bool b); ("ok", `Bool true) ] ->
      Cancelled b
  | `Assoc [ ("ok", `Bool false); ("reason", `String "stale_incarnation") ]
  | `Assoc [ ("reason", `String "stale_incarnation"); ("ok", `Bool false) ] ->
      Cancel_stale
  | _ -> Cancel_other (Json.of_yojson reply)

let notify reply =
  match reply with
  | `Assoc _ ->
      Ok
        {
          ok = (match member "ok" reply with Some v -> truthy v | None -> false);
          accepted = member "accepted" reply = Some (`Bool true);
          reason =
            (match member "reason" reply with
            | Some (`String r) -> Some r
            | _ -> None);
        }
  | _ -> Error "notify_if: an object"

let decode : type a. a t -> Yojson.Safe.t -> (a, string) result =
 fun op reply ->
  match op with
  | List -> rows "list" session_row reply
  | List_bound -> rows "list_bound" bound_row reply
  | New _ -> Ok ()
  | Kill_if _ -> Ok (ack reply)
  | Start_if _ -> Ok (ack reply)
  | Switch_input_acquire _ -> Ok (ack reply)
  | Switch_input_release _ -> Ok (ack reply)
  | Stop_agent_if _ -> Ok (stop reply)
  | Cancel_submit _ -> Ok (cancel reply)
  | Notify_if _ ->
      let* n = notify reply in
      Ok n
  | Processes _ -> Ok (Json.of_yojson reply)
  | Update_notice -> (
      match member "ok" reply with
      | Some (`Bool true) ->
          Ok (Option.bind (member "update" reply) Json.obj_of_yojson)
      | _ -> Ok None)
  | Update_notes -> (
      match Option.bind (member "notes" reply) Json.obj_of_yojson with
      | Some notes -> (
          match member "body" (Json.obj_to_yojson notes) with
          | Some (`String _) -> Ok (Some notes)
          | _ -> Ok None)
      | None -> Ok None)
