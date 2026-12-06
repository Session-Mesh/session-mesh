(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Pyjson = Mesh_project_reads.Pyjson
module Store = Demo_store.Make (Demo_file_backend)

type json = Yojson.Safe.t

type backends = {
  host : json -> Host_request.outcome;
  board : string -> string option;
  demo : Demo_file_backend.t;
  assets : Demo_render.Assets.t option;
  new_id : unit -> Demo_state.Demo_id.t;
  blocking : 'a. (unit -> 'a) -> 'a;
}

(* An aiohttp HTTPException raised in the middle of a handler: its reply. *)
exception Stop of Json_api.reply

let stop reply = raise (Stop reply)

(* [HTTPBadRequest()], [HTTPNotFound()], [HTTPConflict()]: "<status>: <reason>" *)
let bare code =
  Json_api.text code
    (Printf.sprintf "%d: %s" code (Http.Status.reason_phrase_of_code code))

let internal request = Json_api.error ~request Json_api.Internal_server_error
let no_store = "no-store"

(* ---------------------------------------------------------------- arguments *)

let valid_name s =
  let n = String.length s in
  n >= 1 && n <= 48
  && String.for_all
       (function
         | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true | _ -> false)
       s

let python_blank = function
  | ' ' | '\t' | '\n' | '\r' | '\011' | '\012' | '\028' .. '\031' -> true
  | _ -> false

let python_int text =
  let n = String.length text in
  let i = ref 0 and j = ref n in
  while !i < n && python_blank text.[!i] do
    incr i
  done;
  while !j > !i && python_blank text.[!j - 1] do
    decr j
  done;
  let s = String.sub text !i (!j - !i) in
  let negative, digits =
    if s <> "" && (s.[0] = '+' || s.[0] = '-') then
      (s.[0] = '-', String.sub s 1 (String.length s - 1))
    else (false, s)
  in
  let len = String.length digits in
  let rec well_formed k previous_digit =
    if k = len then previous_digit
    else
      match digits.[k] with
      | '0' .. '9' -> well_formed (k + 1) true
      | '_' -> previous_digit && k + 1 < len && well_formed (k + 1) false
      | _ -> false
  in
  if len = 0 || not (well_formed 0 false) then None
  else
    (* clamped: beyond OCaml's integers no revision can match *)
    let value =
      String.fold_left
        (fun acc c ->
          match c with
          | '0' .. '9' ->
              let d = Char.code c - 48 in
              if acc > (max_int - d) / 10 then max_int else (acc * 10) + d
          | _ -> acc)
        0 digits
    in
    Some
      (if negative then if value = max_int then min_int else -value else value)

let target (view : Request_view.t) = Request_view.target view

(* The path's segments as aiohttp's resolver sees them (yarl's path_safe): an
   escaped slash is not a separator. A name with an escape fails NAME_RE here
   as its decoded form fails it in Python. *)
let segment view k =
  Option.value ~default:""
    (List.nth_opt
       (String.split_on_char '/' (Request_target.path_safe (target view)))
       k)

let query view =
  Term_query.of_string
    (Option.value ~default:"" (Request_target.query (target view)))

let key_set q = List.sort_uniq compare (Term_query.keys q)

(* [float(request.query["created"])] then [math.isfinite] *)
let created_param q =
  match Term_query.first q "created" with
  | None -> stop (bare 400)
  | Some raw -> (
      match Term_negotiation.python_float raw with
      | Some f when Float.is_finite f -> f
      | Some _ | None -> stop (bare 400))

(* [int(request.query["version"]) if "version" in request.query else None] *)
let version_param q =
  match Term_query.first q "version" with
  | None -> None
  | Some raw -> (
      match python_int raw with Some v -> Some v | None -> stop (bare 400))

(* ---------------------------------------------------------------- the host *)

let host_list b ~request =
  match b.host (`Assoc [ ("op", `String "list") ]) with
  | Host_request.Reply reply -> reply
  | Host_request.Refused text -> stop (Json_api.text 400 text)
  | Host_request.Refused_not_text -> stop (internal request)
  | Host_request.Unreachable ->
      stop (Json_api.text 503 Host_request.unreachable_text)

(* [for row in listed]: a list's rows; a dict's keys and a string's
   characters are never rows; anything else is not iterable (TypeError). *)
let rows_of ~request = function
  | `List rows -> rows
  | `Assoc _ | `String _ -> []
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `Tuple _ | `Variant _ ->
      stop (internal request)

(* [board._live]: name -> created, a later row of a name replacing the value
   at the place of the first; [math.isfinite] of an integer beyond a double
   raises (500). *)
let live ~request rows =
  List.fold_left
    (fun acc row ->
      match row with
      | `Assoc fields -> (
          match
            (List.assoc_opt "name" fields, List.assoc_opt "created" fields)
          with
          | Some (`String name), Some ((`Int _ | `Float _) as created) ->
              let finite =
                match created with `Float f -> Float.is_finite f | _ -> true
              in
              if not finite then acc
              else if List.mem_assoc name acc then
                List.map
                  (fun (n, c) -> if n = name then (n, created) else (n, c))
                  acc
              else acc @ [ (name, created) ]
          | Some (`String _), Some (`Intlit _) -> stop (internal request)
          | _ -> acc)
      | _ -> acc)
    [] rows

let same a b =
  match (a, b) with
  | None, None -> true
  | Some x, Some y -> Pyjson.equal x y
  | Some _, None | None, Some _ -> false

let live_list b ~request =
  live ~request (rows_of ~request (host_list b ~request))

(* ---------------------------------------------------------------- whiteboard *)

type board_error = Not_live | Conflict | Value of string | Storage of string

let storage_unavailable = "Whiteboard storage unavailable"

(* [board._request]: one frame to the store, its reply judged as Python
   judges it after [fsutil.native_frame]. *)
let board_request b op fields =
  let frame =
    Yojson.Safe.to_string
      (`Assoc (("version", `Int 1) :: ("op", `String op) :: fields))
  in
  let decoded =
    match b.blocking (fun () -> b.board frame) with
    | None -> None
    | Some text -> (
        match Pyjson.decode ~max_bytes:(String.length text + 1) text with
        | Ok (`Assoc reply) -> (
            match List.assoc_opt "version" reply with
            | Some (`Int 1) -> Some reply
            | _ -> None)
        | Ok _ | Error _ -> None)
  in
  match decoded with
  | None -> Error (Storage storage_unavailable)
  | Some reply -> (
      let keys = List.sort compare (List.map fst reply) in
      if keys = [ "result"; "version" ] then Ok (List.assoc "result" reply)
      else
        match (keys, List.assoc_opt "error" reply) with
        | [ "error"; "version" ], Some (`Assoc error) -> (
            let message = List.assoc_opt "message" error in
            match (List.assoc_opt "kind" error, message) with
            | Some (`String "not_live"), _ -> Error Not_live
            | Some (`String "conflict"), _ -> Error Conflict
            | Some (`String "value"), Some (`String m) -> Error (Value m)
            | Some (`String "storage"), Some (`String m) -> Error (Storage m)
            | _ -> Error (Storage storage_unavailable))
        | _ -> Error (Storage storage_unavailable))

let sessions_of live =
  `List
    (List.map
       (fun (name, created) ->
         `Assoc [ ("name", `String name); ("created", created) ])
       live)

type board_mode = Board | Latest | List | Read | Diff

(* [_revision_version]: ASCII decimal digits, at most 9 of them, at most 10^9 *)
let revision_version q key =
  match Term_query.first q key with
  | Some raw
    when raw <> ""
         && String.length raw <= 9
         && String.for_all (function '0' .. '9' -> true | _ -> false) raw ->
      let v = int_of_string raw in
      if v > 1_000_000_000 then stop (bare 400) else v
  | Some _ | None -> stop (bare 400)

(* [api_board_get_for] and [_board_revision_response]: list, the store, list
   again, the same incarnation. *)
let board_read b ~request ~view ~name mode =
  let listed = host_list b ~request in
  let q = query view in
  let op, fields =
    match mode with
    | Board -> ("get", [])
    | Latest -> ("latest_change", [])
    | List -> ("revisions", [])
    | Read -> ("revision", [ ("revision", `Int (revision_version q "version")) ])
    | Diff ->
        let before = revision_version q "from_version" in
        let after = revision_version q "to_version" in
        ("revision_diff", [ ("before", `Int before); ("after", `Int after) ])
  in
  let listed_live = live ~request (rows_of ~request listed) in
  let fields =
    (("name", `String name) :: fields)
    @ [ ("sessions", sessions_of listed_live) ]
  in
  let result =
    match board_request b op fields with
    | Ok result -> result
    | Error Not_live -> stop (bare 404)
    | Error (Storage message) -> stop (Json_api.text 503 message)
    | Error (Conflict | Value _) -> stop (internal request)
  in
  let confirmed = live_list b ~request in
  if
    not (same (List.assoc_opt name confirmed) (List.assoc_opt name listed_live))
  then
    stop
      (Json_api.text 409
         (match mode with
         | Board -> "Session replaced: reload the whiteboard"
         | Latest | List | Read | Diff -> "Session replaced"));
  let body =
    match mode with
    | List -> `Assoc [ ("revisions", result) ]
    | Board | Latest | Read | Diff -> result
  in
  Json_api.json_response ~cache_control:no_store 200 (Pyjson.dumps_default body)

(* ---------------------------------------------------------------- demo scene *)

let demo_name name =
  match Board_ids.Name.of_string name with
  | Some n -> n
  | None -> invalid_arg "a checked session name is UTF-8"

let demo_created f =
  match Board_ids.Created.of_float f with
  | Some c -> c
  | None -> invalid_arg "a checked creation time is finite"

(* [_demo_json_response]: no-store, and the frame's sandbox flags for a
   scene or a summary of the formats Python names. *)
let demo_reply ?format value =
  let reply =
    Json_api.json_response ~cache_control:no_store 200
      (Pyjson.dumps_default value)
  in
  let extra =
    match format with
    | None -> []
    | Some f ->
        List.filter
          (fun (n, _) -> n <> "Cache-Control")
          (Demo_call.Response.headers f)
  in
  (reply, extra)

let scene_reply scene =
  demo_reply ~format:(Demo_scene.format scene) (Demo_call.Response.scene scene)

let failure_reply f =
  let status, text = Demo_call.status f in
  Json_api.text status text

(* [_demo_catalog_call], [_demo_owner_catalog_call] and [_demo_scene_get]:
   the incarnation checked before and after the store. *)
let guarded b ~request ~name ~created op =
  let list_sessions () =
    Demo_call.live_of_rows (rows_of ~request (host_list b ~request))
  in
  match
    Demo_call.guarded ~list_sessions ~name:(demo_name name)
      ~expected:(Some (demo_created created))
      (fun listed -> b.blocking (fun () -> op listed))
  with
  | Ok v -> v
  | Error f -> stop (failure_reply f)

let guarded_optional b ~request ~name ~created op =
  let list_sessions () =
    Demo_call.live_of_rows (rows_of ~request (host_list b ~request))
  in
  match
    Demo_call.optional
      (Demo_call.guarded ~list_sessions ~name:(demo_name name)
         ~expected:(Some (demo_created created))
         (fun listed -> b.blocking (fun () -> op listed)))
  with
  | Ok v -> v
  | Error f -> stop (failure_reply f)

(* [_read_demo_scene_body]: at most 64 KiB, JSON *)
let scene_body (ctx : Route_handler.context) =
  let cap = Demo_scene.Submitted.body_limit in
  match Json_api.read_body ~cap ctx.body with
  | Error `Unreadable -> `Unreadable
  | Ok body when Json_api.over ~cap body ->
      stop
        (Json_api.error ~request:ctx.request
           (Json_api.Entity_too_large { max_size = cap }))
  | Ok body -> (
      match Demo_scene.Submitted.of_body body.bytes with
      | Ok s -> `Scene s
      | Error Demo_scene.Submitted.Body_too_large ->
          stop
            (Json_api.error ~request:ctx.request
               (Json_api.Entity_too_large { max_size = cap }))
      | Error Demo_scene.Submitted.Not_json ->
          stop (Json_api.text 400 "Invalid demo scene"))

(* [_read_demo_restore_body] *)
let restore_body (ctx : Route_handler.context) =
  let cap = Demo_call.Restore.limit in
  match Json_api.read_body ~cap ctx.body with
  | Error `Unreadable -> `Unreadable
  | Ok body -> (
      match Demo_call.Restore.of_body body.bytes with
      | Ok r -> `Restore r
      | Error `Too_large ->
          stop
            (Json_api.error ~request:ctx.request
               (Json_api.Entity_too_large { max_size = cap }))
      | Error `Invalid -> stop (Json_api.text 400 "Invalid demo restore"))

(* [_demo_owner_identity] *)
let owner_identity view ~name_at =
  let name = segment view name_at in
  if not (valid_name name) then stop (bare 400);
  (name, created_param (query view))

let demo_id_param q =
  match Term_query.first q "demo_id" with
  | Some id -> id
  | None -> stop (Json_api.text 400 "Demo ID required")

(* [_demo_scene_get] with a version and a demo id *)
let scene_get b ~request ~name ~created ~version ~demo_id =
  guarded_optional b ~request ~name ~created (fun listed ->
      match demo_id with
      | None -> Store.get b.demo listed (demo_name name) ~version
      | Some demo_id ->
          Store.get_demo b.demo listed (demo_name name) ~demo_id ~version)

(* ---------------------------------------------------------------- handlers *)

(* The handler's run: an HTTPException ends it with its reply. *)
let answer f =
  match f () with
  | `Unreadable -> Json_api.unreadable
  | `Reply (reply, extra) -> Json_api.respond ~extra reply
  | exception Stop reply -> Json_api.respond reply

let plain reply = `Reply (reply, [])

let self_identity agent =
  let live = Auth.agent_session agent in
  ( Session_token.Session_name.to_string (Session_token.live_session live),
    Session_token.live_created live )

(* whiteboard, the session's own *)
let board_self mode b agent (ctx : Route_handler.context) =
  answer (fun () ->
      let view = Auth.view agent in
      let q = query view in
      (match (mode, key_set q) with
      | Board, _ -> ()
      | (List | Latest), [] -> ()
      | Read, [ "version" ] -> ()
      | Diff, [ "from_version"; "to_version" ] -> ()
      | (List | Latest | Read | Diff), _ -> stop (bare 400));
      let name, _ = self_identity agent in
      plain (board_read b ~request:ctx.request ~view ~name mode))

(* whiteboard, a named one (the owner) *)
let board_named mode b owner (ctx : Route_handler.context) =
  answer (fun () ->
      let view = Auth.view owner in
      let name = segment view 3 in
      let keys = key_set (query view) in
      let query_ok =
        match mode with
        | Board -> true
        | List -> keys = []
        | Read -> keys = [ "version" ]
        | Diff -> keys = [ "from_version"; "to_version" ]
        | Latest -> false
      in
      if not (valid_name name && query_ok) then stop (bare 400);
      plain (board_read b ~request:ctx.request ~view ~name mode))

let demo_self_get b agent (ctx : Route_handler.context) =
  answer (fun () ->
      let name, created = self_identity agent in
      `Reply
        (scene_reply
           (scene_get b ~request:ctx.request ~name ~created ~version:None
              ~demo_id:None)))

let demo_self_revisions b agent (ctx : Route_handler.context) =
  answer (fun () ->
      let name, created = self_identity agent in
      let summary =
        guarded b ~request:ctx.request ~name ~created (fun listed ->
            Store.revisions b.demo listed (demo_name name))
      in
      plain
        (Json_api.json_response ~cache_control:no_store 200
           (Pyjson.dumps_default (Demo_call.Response.summary summary))))

let demo_self_put b agent (ctx : Route_handler.context) =
  answer (fun () ->
      match scene_body ctx with
      | `Unreadable -> `Unreadable
      | `Scene scene ->
          let name, created = self_identity agent in
          `Reply
            (scene_reply
               (guarded b ~request:ctx.request ~name ~created (fun listed ->
                    Store.replace b.demo listed (demo_name name) scene))))

let demo_self_catalog b agent (ctx : Route_handler.context) =
  answer (fun () ->
      let name, created = self_identity agent in
      let rows =
        guarded b ~request:ctx.request ~name ~created (fun listed ->
            Store.list_demos b.demo listed (demo_name name))
      in
      `Reply (demo_reply (Demo_call.Response.rows rows)))

let demo_self_create b agent (ctx : Route_handler.context) =
  answer (fun () ->
      match scene_body ctx with
      | `Unreadable -> `Unreadable
      | `Scene scene ->
          let name, created = self_identity agent in
          let made =
            guarded b ~request:ctx.request ~name ~created (fun listed ->
                Store.create_demo b.demo ~new_id:b.new_id listed
                  (demo_name name) scene)
          in
          `Reply (demo_reply (Demo_call.Response.created made)))

let demo_self_selected_get b agent (ctx : Route_handler.context) =
  answer (fun () ->
      let demo_id = demo_id_param (query (Auth.view agent)) in
      let name, created = self_identity agent in
      match
        guarded b ~request:ctx.request ~name ~created (fun listed ->
            Store.get_demo b.demo listed (demo_name name) ~demo_id ~version:None)
      with
      | Some scene -> `Reply (scene_reply scene)
      | None -> `Reply (demo_reply `Null))

let demo_self_selected_put b agent (ctx : Route_handler.context) =
  answer (fun () ->
      let demo_id = demo_id_param (query (Auth.view agent)) in
      match scene_body ctx with
      | `Unreadable -> `Unreadable
      | `Scene scene ->
          let name, created = self_identity agent in
          `Reply
            (scene_reply
               (guarded b ~request:ctx.request ~name ~created (fun listed ->
                    Store.update_demo b.demo listed (demo_name name) ~demo_id
                      scene))))

let named_summary (id, summary) =
  demo_reply ~format:summary.Demo_store.format
    (Demo_call.Response.named_summary id summary)

let demo_self_selected_revisions b agent (ctx : Route_handler.context) =
  answer (fun () ->
      let q = query (Auth.view agent) in
      if key_set q <> [ "demo_id" ] then
        stop (Json_api.text 400 "Invalid revisions request");
      let demo_id = demo_id_param q in
      let name, created = self_identity agent in
      `Reply
        (named_summary
           (guarded b ~request:ctx.request ~name ~created (fun listed ->
                Store.demo_revisions b.demo listed (demo_name name) ~demo_id))))

let restore_with b ~request ~name ~created (r : Demo_call.Restore.t) =
  scene_reply
    (guarded b ~request ~name ~created (fun listed ->
         Store.restore_demo b.demo listed (demo_name name) ~demo_id:r.demo_id
           ~version:r.version ~expected_version:r.expected_version))

let demo_self_selected_restore b agent (ctx : Route_handler.context) =
  answer (fun () ->
      match restore_body ctx with
      | `Unreadable -> `Unreadable
      | `Restore r ->
          let name, created = self_identity agent in
          `Reply (restore_with b ~request:ctx.request ~name ~created r))

(* /api/demo-scene/{name}... : the name is the third segment *)
let demo_owner_get b owner (ctx : Route_handler.context) =
  answer (fun () ->
      let view = Auth.view owner in
      let name, created = owner_identity view ~name_at:3 in
      let version = version_param (query view) in
      `Reply
        (scene_reply
           (scene_get b ~request:ctx.request ~name ~created ~version
              ~demo_id:None)))

let demo_owner_catalog b owner (ctx : Route_handler.context) =
  answer (fun () ->
      let name, created = owner_identity (Auth.view owner) ~name_at:3 in
      let rows =
        guarded b ~request:ctx.request ~name ~created (fun listed ->
            Store.list_demos b.demo listed (demo_name name))
      in
      `Reply (demo_reply (Demo_call.Response.rows rows)))

let demo_owner_selected b owner (ctx : Route_handler.context) =
  answer (fun () ->
      let view = Auth.view owner in
      let name, created = owner_identity view ~name_at:3 in
      let q = query view in
      let demo_id = demo_id_param q in
      let version = version_param q in
      `Reply
        (scene_reply
           (scene_get b ~request:ctx.request ~name ~created ~version
              ~demo_id:(Some demo_id))))

let demo_owner_selected_revisions b owner (ctx : Route_handler.context) =
  answer (fun () ->
      let view = Auth.view owner in
      let q = query view in
      if key_set q <> [ "created"; "demo_id" ] then
        stop (Json_api.text 400 "Invalid revisions request");
      let demo_id = demo_id_param q in
      let name, created = owner_identity view ~name_at:3 in
      `Reply
        (named_summary
           (guarded b ~request:ctx.request ~name ~created (fun listed ->
                Store.demo_revisions b.demo listed (demo_name name) ~demo_id))))

let demo_owner_selected_restore b owner (ctx : Route_handler.context) =
  answer (fun () ->
      let view = Auth.view owner in
      if key_set (query view) <> [ "created" ] then
        stop (Json_api.text 400 "Invalid restore request");
      match restore_body ctx with
      | `Unreadable -> `Unreadable
      | `Restore r ->
          let name, created = owner_identity view ~name_at:3 in
          `Reply (restore_with b ~request:ctx.request ~name ~created r))

(* /demo-scene/{name}/{version} and /demo-scene/{name}/{demo_id}/{version} *)
let frame ~with_demo b owner (ctx : Route_handler.context) =
  answer (fun () ->
      let view = Auth.view owner in
      let name = segment view 2 in
      if not (valid_name name) then stop (bare 400);
      let version =
        match python_int (segment view (if with_demo then 4 else 3)) with
        | Some v when v >= 0 && v <= 0x7fff_ffff -> v
        | Some _ | None -> stop (bare 400)
      in
      let created = created_param (query view) in
      let demo_id = if with_demo then Some (segment view 3) else None in
      let assets =
        match b.assets with
        | Some assets -> assets
        | None -> stop (internal ctx.request)
      in
      let scene =
        scene_get b ~request:ctx.request ~name ~created ~version:(Some version)
          ~demo_id
      in
      `Reply
        ( {
            Json_api.status = 200;
            content_type = "text/html; charset=utf-8";
            cache_control = Some no_store;
            body = Demo_render.render assets scene;
          },
          [
            ("Content-Security-Policy", Demo_render.csp_for assets scene);
            ("X-Content-Type-Options", "nosniff");
            ("Referrer-Policy", "no-referrer");
            ("Cross-Origin-Resource-Policy", "same-origin");
          ] ))


(* ---------------------------------------------------------------- the writes *)

(* What a write tells the pages: the hub's registry and open queue. *)
type hub = {
  board_updated :
    name:Board_ids.Name.t -> version:json -> identity:float -> agent:bool -> bool;
      (** [_publish_board_update] *)
  demo_open : session:Board_ids.Name.t -> identity:float -> demo_id:string -> unit;
      (** [record_demo_scene_open(name, created, demo_id)] *)
}

(* [json_object]: the body whole under aiohttp's [client_max_size], a JSON
   object or 400 *)
let json_object (ctx : Route_handler.context) =
  let cap = 1024 * 1024 in
  match Json_api.read_body ~cap ctx.body with
  | Error `Unreadable -> `Unreadable
  | Ok body when Json_api.over ~cap body ->
      stop
        (Json_api.error ~request:ctx.request
           (Json_api.Entity_too_large { max_size = cap }))
  | Ok body -> (
      match Json_api.decode_object ~max_bytes:cap body.bytes with
      | Ok fields -> `Object fields
      | Error `Invalid -> stop (Json_api.text 400 "JSON object expected"))

(* [_restore_body]: exactly the two revisions, integers from 0 to 10^9 *)
let restore_revisions fields =
  if List.sort compare (List.map fst fields) <> [ "expected_version"; "version" ]
  then stop (bare 400);
  let revision key =
    match List.assoc key fields with
    | `Int n when n >= 0 && n <= 1_000_000_000 -> n
    | _ -> stop (bare 400)
  in
  let version = revision "version" in
  (version, revision "expected_version")

(* [api_board_put_for] and [_board_restore_for]: list, the store, list again,
   the same incarnation, then the pages are told. The identity published is
   the one the second list shows. *)
let board_write b h ~request ~name ~provenance ~agent op fields ~on_error =
  let listed_live = live ~request (rows_of ~request (host_list b ~request)) in
  let fields =
    (("name", `String name) :: fields)
    @ [
        ("provenance", `String provenance);
        ("at", `Float (Wall_clock.now ()));
        ("sessions", sessions_of listed_live);
      ]
  in
  let saved =
    match board_request b op fields with
    | Ok saved -> saved
    | Error e -> stop (on_error e)
  in
  let confirmed = live_list b ~request in
  if
    not (same (List.assoc_opt name confirmed) (List.assoc_opt name listed_live))
  then stop (Json_api.text 409 "Session replaced: reload the whiteboard");
  let identity, version =
    match (List.assoc_opt name confirmed, saved) with
    | Some identity, `Assoc fields -> (
        match List.assoc_opt "version" fields with
        | Some version -> (identity, version)
        | None -> stop (internal request))
    | _ -> stop (internal request)
  in
  let identity =
    match identity with
    | `Int n -> float_of_int n
    | `Float f -> f
    | _ -> stop (internal request)
  in
  (* SIGNALS.publish raises on an envelope it refuses: a 500 *)
  if not (h.board_updated ~name:(demo_name name) ~version ~identity ~agent) then
    stop (internal request);
  Json_api.json_response ~cache_control:no_store 200
    (Pyjson.dumps_default saved)

let put_error = function
  | Not_live -> bare 404
  | Conflict -> bare 409
  | Storage message -> Json_api.text 503 message
  | Value message -> Json_api.text 400 message

let restore_error = function
  | Not_live -> bare 404
  | Conflict -> Json_api.text 409 "Whiteboard version out of date"
  | Value _ -> Json_api.text 404 "Whiteboard revision unavailable"
  | Storage message -> Json_api.text 503 message

let put_with b h ~request ~name ~provenance ~agent fields =
  board_write b h ~request ~name ~provenance ~agent "replace"
    [ ("document", `Assoc fields) ]
    ~on_error:put_error

let restore_with_board b h ~request ~name ~provenance ~agent fields =
  let version, expected = restore_revisions fields in
  board_write b h ~request ~name ~provenance ~agent "restore"
    [ ("revision", `Int version); ("expected_revision", `Int expected) ]
    ~on_error:restore_error

let board_put_self b h agent (ctx : Route_handler.context) =
  answer (fun () ->
      match json_object ctx with
      | `Unreadable -> `Unreadable
      | `Object fields ->
          let name, _ = self_identity agent in
          plain
            (put_with b h ~request:ctx.request ~name ~provenance:"mcp-session"
               ~agent:true fields))

let board_restore_self b h agent (ctx : Route_handler.context) =
  answer (fun () ->
      match json_object ctx with
      | `Unreadable -> `Unreadable
      | `Object fields ->
          let name, _ = self_identity agent in
          plain
            (restore_with_board b h ~request:ctx.request ~name
               ~provenance:"mcp-session" ~agent:true fields))

let owner_name owner =
  let name = segment (Auth.view owner) 3 in
  if not (valid_name name) then stop (bare 400);
  name

let board_put_named b h owner (ctx : Route_handler.context) =
  answer (fun () ->
      let name = owner_name owner in
      match json_object ctx with
      | `Unreadable -> `Unreadable
      | `Object fields ->
          plain
            (put_with b h ~request:ctx.request ~name ~provenance:"owner"
               ~agent:false fields))

let board_restore_named b h owner (ctx : Route_handler.context) =
  answer (fun () ->
      let name = owner_name owner in
      match json_object ctx with
      | `Unreadable -> `Unreadable
      | `Object fields ->
          plain
            (restore_with_board b h ~request:ctx.request ~name
               ~provenance:"owner" ~agent:false fields))

(* [api_demo_scene_self_open_named]: the body at most 128 bytes, the
   incarnation checked before and after the store, then the open queued *)
let demo_open_named b h agent (ctx : Route_handler.context) =
  answer (fun () ->
      let cap = Demo_call.Open_named.limit in
      match Json_api.read_body ~cap ctx.body with
      | Error `Unreadable -> `Unreadable
      | Ok body when Json_api.over ~cap body ->
          stop
            (Json_api.error ~request:ctx.request
               (Json_api.Entity_too_large { max_size = cap }))
      | Ok body -> (
          match Demo_call.Open_named.of_body body.bytes with
          | Error `Too_large ->
              stop
                (Json_api.error ~request:ctx.request
                   (Json_api.Entity_too_large { max_size = cap }))
          | Error `Invalid -> stop (Json_api.text 400 "Invalid demo ID")
          | Ok demo_id ->
              let name, created = self_identity agent in
              let created_float = created in
              let created = `Float created in
              let replaced () = Json_api.text 409 "Demo session replaced" in
              let listed = host_list b ~request:ctx.request in
              let listed_rows = rows_of ~request:ctx.request listed in
              if
                not
                  (same (Some created)
                     (List.assoc_opt name
                        (live ~request:ctx.request listed_rows)))
              then stop (replaced ());
              (match
                 b.blocking (fun () ->
                     Store.get_demo b.demo
                       (Demo_call.live_of_rows listed_rows)
                       (demo_name name) ~demo_id ~version:None)
               with
              | Ok _ -> ()
              | Error (Demo_store.Invalid _ | Demo_store.Demo_not_found) ->
                  stop (Json_api.text 404 "Demo missing")
              | Error (Demo_store.Storage _ as e) ->
                  stop (Json_api.text 503 (Demo_store.error_message e))
              | Error
                  ( Demo_store.Not_live | Demo_store.Conflict _
                  | Demo_store.Capacity ) ->
                  stop (internal ctx.request));
              if
                not
                  (same (Some created)
                     (List.assoc_opt name (live_list b ~request:ctx.request)))
              then stop (replaced ());
              h.demo_open ~session:(demo_name name) ~identity:created_float ~demo_id;
              plain (Json_api.json_response 200 {|{"ok": true}|})))

let write_routes b h =
  let open Route_registry in
  Route_handler.
    [
      Native (put_api_board_self, board_put_self b h);
      Native (post_api_board_self_revision_restore, board_restore_self b h);
      Native (put_api_board_name, board_put_named b h);
      Native (post_api_board_name_revision_restore, board_restore_named b h);
      Native (post_api_demo_scene_self_open_named, demo_open_named b h);
    ]

let routes b =
  let open Route_registry in
  Route_handler.
    [
      Native (get_api_board_self, board_self Board b);
      Native (get_api_board_self_revisions, board_self List b);
      Native (get_api_board_self_revision, board_self Read b);
      Native (get_api_board_self_revision_diff, board_self Diff b);
      Native (get_api_board_self_latest_change, board_self Latest b);
      Native (get_api_demo_scene_self, demo_self_get b);
      Native (get_api_demo_scene_self_revisions, demo_self_revisions b);
      Native (put_api_demo_scene_self, demo_self_put b);
      Native (get_api_demo_scene_self_catalog, demo_self_catalog b);
      Native (post_api_demo_scene_self_catalog, demo_self_create b);
      Native (get_api_demo_scene_self_selected, demo_self_selected_get b);
      Native (put_api_demo_scene_self_selected, demo_self_selected_put b);
      Native
        ( get_api_demo_scene_self_selected_revisions,
          demo_self_selected_revisions b );
      Native
        (post_api_demo_scene_self_selected_restore, demo_self_selected_restore b);
      Native (get_api_demo_scene_name_catalog, demo_owner_catalog b);
      Native (get_api_demo_scene_name_selected, demo_owner_selected b);
      Native
        ( get_api_demo_scene_name_selected_revisions,
          demo_owner_selected_revisions b );
      Native
        ( post_api_demo_scene_name_selected_restore,
          demo_owner_selected_restore b );
      Native (get_api_demo_scene_name, demo_owner_get b);
      Native (get_demo_scene_name_demo_id_version, frame ~with_demo:true b);
      Native (get_demo_scene_name_version, frame ~with_demo:false b);
      Native (get_api_board_name_revisions, board_named List b);
      Native (get_api_board_name_revision, board_named Read b);
      Native (get_api_board_name_revision_diff, board_named Diff b);
      Native (get_api_board_name, board_named Board b);
    ]

(* The lock of the board store, created private before the store opens it
   (the helper runs under umask 077; this process keeps the user's). *)
let private_lock path =
  match
    Unix.openfile path
      [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_APPEND; Unix.O_CLOEXEC ]
      0o600
  with
  | fd -> Unix.close fd
  | exception Unix.Unix_error _ -> ()

let real_backends ~net ~clock ~conf_dir ~static_dir ~pty_socket =
  let assets =
    match Demo_render.Assets.load ~dir:static_dir with
    | Ok assets -> Some assets
    | Error message ->
        prerr_endline
          ("mesh-web: demo viewer assets: " ^ message
         ^ "; the demo frames will answer 500");
        None
  in
  let scenes = Filename.concat conf_dir "demo-scenes.json" in
  let board = Filename.concat conf_dir "board.json" in
  match
    (Board_ids.Store_path.of_string scenes, Board_ids.Store_path.of_string board)
  with
  | None, _ | _, None -> Error "the configuration directory is not absolute"
  | Some scenes, Some board_path ->
      let pty = Term_session.unix_pty ~net pty_socket in
      Ok
        {
          host = (fun request -> Host_request.request pty ~clock request);
          board =
            (fun frame ->
              Mesh_native_frame.board
                ~conf_dir:
                  (Filename.dirname (Board_ids.Store_path.to_string board_path))
                ~in_process:(fun frame ->
                  match
                    private_lock (Board_ids.Store_path.lock_file board_path);
                    Board_protocol.handle_file ~path:board_path frame
                  with
                  | Ok reply -> Some reply
                  | Error Board_protocol.Malformed_frame -> None
                  | exception
                      ( Unix.Unix_error _ | Sys_error _ | Invalid_argument _
                      | Failure _ ) ->
                      None)
                frame);
          demo = Demo_file_backend.of_scenes_path scenes;
          assets;
          new_id = Demo_state.Demo_id.random;
          blocking = (fun f -> Eio_unix.run_in_systhread ~label:"g2-store" f);
        }
