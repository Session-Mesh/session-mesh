(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Wake = Mesh_agent_wake
module Pi_wake = Mesh_pi_wake
module Signal = Client_signal
open Mesh_mail_ids

type json = Yojson.Safe.t

type environment = { home : string; cache_dir : string option; getenv : string -> string option }

type condition = { await : unit -> unit; broadcast : unit -> unit }

type runtime = {
  environment : environment;
  host : json -> (json, Pty_error.t) result;
  claude : Claude_poster.t;
  codex : Codex_wake.t;
  now : unit -> float;
  still_idle : name:string -> generation:int option -> bool;
  condition : condition;
  changed : unit -> unit;
  pi : Pi_wake.t;
}

let create_runtime ~environment ~host ~now ~still_idle ~condition ~changed ~claude ~codex () =
  let pi = Pi_wake.create ~changed in
  { environment; host; claude; codex; now; still_idle; condition; changed; pi }

let environment t = t.environment
let now t = t.now ()
let send_host t request = t.host request
let trigger t = t.changed ()

type outcome = {
  delivery : Wake.reply Signal.delivery;
  definite_refusal : bool;
}

type target_facts = {
  identity : Identity.t;
  host : json;
  idle_since : float option;
  idle_generation : int option;
  turn : string option;
}

type observation = { listed : json list; live : Identity.t list }

type readiness = Ready | Waiting | Unsupported
type enrichment = { readiness : readiness; extras : (string * json) list }

type stream_item = Pi_wake.item = Notice of { notification_id : Hex32.t; count : int } | Close
type stream = { take : unit -> stream_item option; disconnect : unit -> unit }
type stream_refusal = Closing | Already_connected | Stream_unsupported

let get_field json key = match json with
  | `Assoc fields -> List.assoc_opt key fields
  | _ -> None

let number = function `Int n -> Some (float_of_int n) | `Float f when Float.is_finite f -> Some f | _ -> None

let capable_declaration item =
  match get_field item "pty_capabilities" with
  | Some (`List values) ->
      let strings = List.filter_map (function `String s -> Some s | _ -> None) values in
      List.length strings = List.length values
      && List.length (List.sort_uniq compare strings) = List.length strings
      && List.mem "agent_wake_v1" strings && List.mem "human_input_lease_v1" strings
  | _ -> false

let idle_extras facts =
  [ ("idle_since", Option.fold ~none:`Null ~some:(fun f -> `Float f) facts.idle_since);
    ("idle_generation", Option.fold ~none:`Null ~some:(fun n -> `Int n) facts.idle_generation) ]

let basic_target facts =
  let capable = capable_declaration facts.host in
  { readiness = (if capable then Ready else Waiting);
    extras = idle_extras facts }

let identity_name identity = Name.to_string identity.Identity.name
let identity_created identity = Stamp.to_float identity.Identity.created

let reply ?(ok = false) reason : Wake.reply =
  { ok; accepted = false; reason = Some reason }

let get json key =
  match json with
  | `Assoc fields -> List.assoc_opt key fields
  | _ -> None

let delivered_reply (reply : Wake.reply) =
  if reply.ok && (reply.accepted || reply.reason = Some "already_notified") then
    Signal.Submitted reply
  else if List.mem reply.reason [ Some "unconfirmed"; Some "not_confirmed" ] then
    Signal.Uncertain reply
  else Signal.Deferred reply

let run_pi (rt : runtime) (r : Wake.request) =
  let result = Pi_wake.notify rt.pi ~now:(rt.now ()) ~name:r.name
      ~created:r.created ~notification_id:r.notification_id ~count:r.count in
  rt.condition.broadcast ();
  match result with
  | Pi_wake.Accepted ->
      { delivery = Signal.Received { Wake.ok = true; accepted = true; reason = None };
        definite_refusal = false }
  | Pi_wake.Not_connected ->
      { delivery = Signal.Deferred (reply "not_connected"); definite_refusal = true }
  | Pi_wake.Not_confirmed ->
      { delivery = Signal.Uncertain (reply "not_confirmed"); definite_refusal = false }

let run_claude (rt : runtime) state (r : Wake.request) =
  let name = Name.to_string r.name and created = Stamp.to_float r.created in
  let socket = match List.assoc_opt "wake_socket" r.extras with
    | Some (`Assoc _ as w) -> (match get w "path", get w "turn" with
        | Some (`String path), turn -> Some { Claude_poster.path;
            turn = (match turn with Some (`String s) -> Some s | _ -> None) }
        | _ -> None)
    | _ -> None
  in
  let notification_id = Hex32.to_string r.notification_id in
  let holds () = Claude_poster.holds state ~name ~created ~notification_id in
  let recorded =
    match socket, List.assoc_opt "wake_socket" r.extras with
    | Some _, Some fields when get fields "first_interaction_tracked" = Some (`Bool true) ->
        (match rt.host (`Assoc [("op", `String "record_interaction_if"); ("name", `String name);
                                ("created", Stamp.to_json r.created)]) with
         | Ok reply -> get reply "ok" = Some (`Bool true) | Error _ -> false)
    | _ -> true in
  let posted = if recorded && (socket <> None || holds ()) then
      Claude_poster.post state ~name ~created:(Stamp.to_json r.created)
        ~notification_id ~count:r.count socket else None in
  match posted with
  | Some Claude_poster.Accepted ->
      { delivery = Signal.Received { Wake.ok = true; accepted = true; reason = None };
        definite_refusal = false }
  | Some (Claude_poster.Refused reason) ->
      if reason = "not_idle" && not (holds ()) then
        { delivery = Signal.Deferred (reply reason); definite_refusal = true }
      else { delivery = Signal.Uncertain (reply reason); definite_refusal = false }
  | None -> { delivery = Signal.Unavailable "no_socket"; definite_refusal = false }

let run_codex state (r : Wake.request) =
  let reply = Codex_wake.post state r ~wake:(List.assoc_opt "wake_codex" r.extras) in
  let refused = not reply.accepted &&
    List.mem reply.reason [ Some "throttled"; Some "stale_incarnation" ] in
  { delivery = delivered_reply reply; definite_refusal = refused }

let run_terminal (rt : runtime) claude (r : Wake.request) =
  if Claude_poster.holds claude ~name:(Name.to_string r.name)
       ~created:(Stamp.to_float r.created)
       ~notification_id:(Hex32.to_string r.notification_id)
  then { delivery = Signal.Uncertain (reply "unconfirmed"); definite_refusal = false }
  else match List.assoc_opt "idle_since" r.extras with
  | None | Some `Null ->
      { delivery = Signal.Deferred (reply "not_idle"); definite_refusal = true }
  | Some _ ->
      let message = match Wake.request_to_json r with
        | `Assoc l -> `Assoc (List.filter (fun (k, _) ->
            not (List.mem k ["idle_generation"; "wake_socket"; "wake_codex"])) l)
        | other -> other in
      match rt.host message with
      | Error _ ->
          { delivery = Signal.Transport_failure; definite_refusal = false }
      | Ok json -> (match Wake.reply_of_json json with
          | None -> { delivery = Signal.Transport_failure; definite_refusal = false }
          | Some result ->
              let refused = not result.accepted && not result.ok &&
                List.mem result.reason [Some "human_dirty"; Some "switch_input_fenced";
                  Some "unsupported_foreground"; Some "input_refused"; Some "not_idle"] in
              let generation = match List.assoc_opt "idle_generation" r.extras with
                | Some (`Int g) -> Some g | _ -> None in
              if result.ok && result.accepted && not
                  (rt.still_idle ~name:(Name.to_string r.name) ~generation) then
                ignore (rt.host (`Assoc ["op", `String "cancel_submit";
                  "name", `String (Name.to_string r.name);
                  "created", Stamp.to_json r.created]));
              { delivery = delivered_reply result; definite_refusal = refused })

module type S = sig
  type t
  val create : runtime -> t
  val policy : Signal.policy
  val send : t -> Wake.request -> outcome
  val observe : t -> observation -> unit
  val target : t -> target_facts -> enrichment
  val unconfirmed : t -> (string * float) list
  val note_inbox_read : t -> name:string -> created:float -> unit
  val sweep : t -> unit
  val next_expiry : t -> float option
  val close : t -> unit
  val connect : t -> Identity.t -> (stream, stream_refusal) result
  val acknowledge : t -> Identity.t -> Hex32.t -> bool
end

module Pi = struct
  type t = runtime
  let create x = x
  let policy = Signal.Native_only Signal.Pi_extension
  let send t r = run_pi t r
  let observe _ _ = ()
  let target t facts =
    let readiness = if Pi_wake.connected t.pi facts.identity then Ready else Waiting in
    { readiness; extras = [] }
  let unconfirmed _ = []
  let note_inbox_read _ ~name:_ ~created:_ = ()
  let sweep t = Pi_wake.sweep t.pi ~now:(t.now ())
  let next_expiry t = Pi_wake.next_expiry t.pi
  let close t = Pi_wake.close t.pi; t.condition.broadcast ()
  let connect t identity =
    match Pi_wake.connect t.pi identity with
    | Error `Closing -> Error Closing
    | Error `Already_connected -> Error Already_connected
    | Ok connection -> Ok {
        take = (fun () -> Pi_wake.take connection);
        disconnect = (fun () -> Pi_wake.disconnect t.pi connection);
      }
  let acknowledge t identity id = Pi_wake.acknowledge t.pi ~now:(t.now ()) identity id
end

module Claude = struct
  type t = runtime * Claude_poster.t
  let create rt = (rt, rt.claude)
  let policy = Signal.Native_or_terminal Signal.Claude_socket
  let send (rt, poster) r =
    match run_claude rt poster r with
    | { delivery = Signal.Unavailable _; _ } as unavailable ->
        (match policy with
         | Signal.Native_or_terminal _ -> run_terminal rt poster r
         | Signal.Native_only _ | Signal.Terminal_only | Signal.No_channel _ -> unavailable)
    | delivered -> delivered
  let observe (_rt, poster) observation =
    let listed = observation.listed in
    ignore (Claude_poster.sweep poster
      (List.map (fun item -> match get_field item "meta" with
        | Some (`Assoc _ as meta) -> Option.value (get_field meta "nonce") ~default:`Null
        | _ -> `Null) listed));
    Claude_poster.retain poster (List.filter_map (fun item ->
      match get_field item "name", Option.bind (get_field item "created") number with
      | Some (`String name), Some created -> Some (name, created)
      | _ -> None) listed)
  let target (_rt, poster) facts =
    let base = basic_target facts in
    let meta = get_field facts.host "meta" in
    let nonce = Option.bind meta (fun m -> get_field m "nonce") |> Option.value ~default:`Null in
    let socket = match Claude_poster.target poster nonce with
      | None -> []
      | Some path -> ["wake_socket", `Assoc ["path", `String path;
          "turn", Option.fold ~none:`Null ~some:(fun t -> `String t) facts.turn;
          "first_interaction_tracked", `Bool (match get_field facts.host "first_interaction_nonce" with
            | Some (`String _) -> true | _ -> false)]] in
    { base with extras = base.extras @ socket }
  let unconfirmed (_, poster) = Claude_poster.unconfirmed poster
  let note_inbox_read (_, poster) ~name ~created = Claude_poster.note_inbox_read poster ~name ~created
  let sweep _ = ()
  let next_expiry _ = None
  let close _ = ()
  let connect _ _ = Error Stream_unsupported
  let acknowledge _ _ _ = false
end

module Codex = struct
  type t = runtime * Codex_wake.t * (string * float * Codex_wake.resolution) list ref
  let create rt = (rt, rt.codex, ref [])
  let policy = Signal.Native_only Signal.Codex_queue
  let send (_, t, _) r = run_codex t r
  let observe (_, codex, exact) observation =
    exact := Codex_wake.resolutions_for codex ~listed:observation.listed
      ~live:(List.map Identity.to_json observation.live)
  let target (_, codex, exact) facts =
    if not (Codex_wake.enabled codex) then { readiness = Unsupported; extras = [] }
    else
      match List.find_map (fun (name, created, resolution) ->
        if name = identity_name facts.identity && Float.equal created (identity_created facts.identity)
        then Some resolution else None) !exact with
      | Some (Codex_wake.Exact (thread, _)) -> { readiness = Ready;
          extras = ["wake_codex", `Assoc ["thread", `String thread]] }
      | Some (Refused _) -> { readiness = Unsupported; extras = [] }
      | Some Awaiting | None -> { readiness = Waiting; extras = [] }
  let unconfirmed (_, codex, _) = Codex_wake.unconfirmed codex
  let note_inbox_read (_, codex, _) ~name ~created = Codex_wake.note_inbox_read codex ~name ~created
  let sweep _ = ()
  let next_expiry _ = None
  let close _ = ()
  let connect _ _ = Error Stream_unsupported
  let acknowledge _ _ _ = false
end

module Terminal = struct
  type t = runtime * Claude_poster.t
  let create rt = (rt, rt.claude)
  let policy = Signal.Terminal_only
  let send (rt, claude) r = run_terminal rt claude r
  let observe _ _ = ()
  let target _ facts = basic_target facts
  let unconfirmed _ = []
  let note_inbox_read _ ~name:_ ~created:_ = ()
  let sweep _ = ()
  let next_expiry _ = None
  let close _ = ()
  let connect _ _ = Error Stream_unsupported
  let acknowledge _ _ _ = false
end

module Unsupported = struct
  type t = runtime
  let create runtime = runtime
  let policy = Signal.No_channel "wake_unsupported"
  let send _ _ = { delivery = Signal.Unavailable "wake_unsupported"; definite_refusal = true }
  let observe _ _ = ()
  let target _ _ = { readiness = Unsupported; extras = [] }
  let unconfirmed _ = []
  let note_inbox_read _ ~name:_ ~created:_ = ()
  let sweep _ = ()
  let next_expiry _ = None
  let close _ = ()
  let connect _ _ = Error Stream_unsupported
  let acknowledge _ _ _ = false
end

module Pi_stream = struct
  type connection = Pi_wake.connection
  type item = Pi_wake.item = Notice of { notification_id : Hex32.t; count : int } | Close
  type refusal = Closing | Already_connected
  let connect t identity = match Pi_wake.connect t.pi identity with
    | Ok c -> Ok c | Error `Closing -> Error Closing | Error `Already_connected -> Error Already_connected
  let disconnect t c = Pi_wake.disconnect t.pi c
  let take c = Pi_wake.take c
  let acknowledge t identity id = Pi_wake.acknowledge t.pi ~now:(t.now ()) identity id
  let sweep t = Pi_wake.sweep t.pi ~now:(t.now ())
  let next_expiry t = Pi_wake.next_expiry t.pi
  let close t = Pi_wake.close t.pi; t.condition.broadcast ()
  let await t = t.condition.await ()
end
