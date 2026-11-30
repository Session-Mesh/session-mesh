(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Py = Lifecycle_py

type json = Yojson.Safe.t

let max_entries = 200
let keep_seconds = 14 * 86400
let keep = Float.of_int keep_seconds

type agent_type = Claude | Codex | Opencode | Copilot | Gemini | Pi | Unknown_agent
type status = Busy | Waiting | Shell | Idle | Unknown_status

let agent_type : json -> agent_type = function
  | `String "claude" -> Claude
  | `String "codex" -> Codex
  | `String "opencode" -> Opencode
  | `String "copilot" -> Copilot
  | `String "gemini" -> Gemini
  | `String "pi" -> Pi
  | _ -> Unknown_agent

let agent_type_name = function
  | Claude -> "claude"
  | Codex -> "codex"
  | Opencode -> "opencode"
  | Copilot -> "copilot"
  | Gemini -> "gemini"
  | Pi -> "pi"
  | Unknown_agent -> "unknown"

let status : json -> status = function
  | `String "busy" -> Busy
  | `String "waiting" -> Waiting
  | `String "shell" -> Shell
  | `String "idle" -> Idle
  | _ -> Unknown_status

let status_name = function
  | Busy -> "busy"
  | Waiting -> "waiting"
  | Shell -> "shell"
  | Idle -> "idle"
  | Unknown_status -> "unknown"

module Name = Respawn_snapshot.Name

let name_of_json = function `String s -> Name.of_string s | _ -> None

type stop = {
  name : Name.t;
  created : json;
  agent_type : agent_type;
  last_status : status;
  observed_stopped_at : json;
}

type live = { l_name : Name.t; l_created : json; l_agent : agent_type; l_status : status }
type available
type unavailable

type _ listing =
  | Listed : { mesh : json list; external_ : json list; order : float option } -> available listing
  | Unavailable : unavailable listing

type row = {
  r_name : Name.t option;
  r_created : json option;
  source : [ `Mesh | `External | `Restart_recovery | `Observed_stop ];
  r_agent_type : agent_type;
  lifecycle : [ `Active | `Lost_recovery | `Stopped_observed ];
  r_status : status;
  time_basis : [ `Created | `Unknown | `Lost_at | `Observed_stopped_at ];
  time : json option;
}

type projection = { observed : bool; sessions : row list }

let opt f = function Some v -> f v | None -> `Null

let row_to_json r : json =
  `Assoc
    [
      ("name", opt (fun (n : Name.t) -> `String (n :> string)) r.r_name);
      ("created", opt Fun.id r.r_created);
      ( "source",
        `String
          (match r.source with
          | `Mesh -> "mesh"
          | `External -> "external"
          | `Restart_recovery -> "restart-recovery"
          | `Observed_stop -> "observed-stop") );
      ("agent_type", `String (agent_type_name r.r_agent_type));
      ( "lifecycle",
        `String
          (match r.lifecycle with
          | `Active -> "active"
          | `Lost_recovery -> "lost-recovery"
          | `Stopped_observed -> "stopped-observed") );
      ("last_observed_agent_status", `String (status_name r.r_status));
      ( "time_basis",
        `String
          (match r.time_basis with
          | `Created -> "created"
          | `Unknown -> "unknown"
          | `Lost_at -> "lost_at"
          | `Observed_stopped_at -> "observed_stopped_at") );
      ("time", opt Fun.id r.time);
    ]

let projection_to_json p : json =
  `Assoc
    [
      ("state", `String (if p.observed then "observed" else "unavailable"));
      ("retention", `Assoc [ ("max_entries", `Int max_entries); ("keep_seconds", `Int keep_seconds) ]);
      ("sessions", `List (List.map row_to_json p.sessions));
    ]

(* ------------------------------------------------------------ entries *)

let ns (n : Name.t) = (n :> string)
let same_key (n1, c1) (n2, c2) = String.equal (ns n1) (ns n2) && Py.equal c1 c2
let key_of_stop s = (s.name, s.created)
let key_of_live l = (l.l_name, l.l_created)
let mem_key k keys = List.exists (same_key k) keys

let session_status session =
  match Py.get session "agent" with `Assoc _ as agent -> status (Py.get agent "status") | _ -> Unknown_status

let live_of (session : json) =
  match session with
  | `Assoc _ -> (
      let created = Py.get session "created" in
      match name_of_json (Py.get session "name") with
      | Some name when Py.is_number created ->
          Some
            {
              l_name = name;
              l_created = created;
              l_agent = agent_type (Py.get session "known_agent");
              l_status = session_status session;
            }
      | _ -> None)
  | _ -> None

let stop_of (raw : json) =
  match raw with
  | `Assoc _ -> (
      let created = Py.get raw "created" and observed = Py.get raw "observed_stopped_at" in
      match name_of_json (Py.get raw "name") with
      | Some name when Py.is_number created && Py.is_number observed ->
          Some
            {
              name;
              created;
              agent_type = agent_type (Py.get raw "agent_type");
              last_status = status (Py.get raw "last_observed_agent_status");
              observed_stopped_at = observed;
            }
      | _ -> None)
  | _ -> None

let stops_of_json (raw : json) =
  match Py.get raw "observed_stops" with `List values -> List.filter_map stop_of values | _ -> []

let stop_to_json s : json =
  `Assoc
    [
      ("agent_type", `String (agent_type_name s.agent_type));
      ("created", s.created);
      ("last_observed_agent_status", `String (status_name s.last_status));
      ("name", `String (s.name :> string));
      ("observed_stopped_at", s.observed_stopped_at);
    ]

let ledger_text stops =
  Yojson.Safe.to_string (`Assoc [ ("observed_stops", `List (List.map stop_to_json stops)); ("version", `Int 1) ])

let stop_equal a b = Py.equal (stop_to_json a) (stop_to_json b)
let ledgers_equal a b = List.length a = List.length b && List.for_all2 stop_equal a b

let rec take n = function [] -> [] | x :: r -> if n <= 0 then [] else x :: take (n - 1) r

(* _prune: inside the retention window, newest first, one per identity, capped. *)
let prune entries now =
  let t s = Py.to_float s.observed_stopped_at in
  let inside = List.filter (fun s -> 0. <= now -. t s && now -. t s < keep) entries in
  let newest = List.stable_sort (fun a b -> Float.compare (-.t a) (-.t b)) inside in
  let kept =
    List.fold_left
      (fun acc s -> if mem_key (key_of_stop s) (List.map key_of_stop acc) then acc else s :: acc)
      [] newest
  in
  take max_entries (List.rev kept)

(* ----------------------------------------------------------- recovery *)

type recovery = { v_name : Name.t; v_created : json; v_agent : agent_type; lost_at : json }

let recovery_of now (raw : json) =
  match raw with
  | `Assoc _ -> (
      let created = Py.get raw "created" and lost_at = Py.get raw "lost_at" in
      match name_of_json (Py.get raw "name") with
      | Some name
        when Py.is_number created && Py.is_number lost_at
             && 0. <= now -. Py.to_float lost_at
             && now -. Py.to_float lost_at < keep ->
          Some { v_name = name; v_created = created; v_agent = agent_type (Py.get raw "agent_type"); lost_at }
      | _ -> None)
  | _ -> None

(* Python's tuple order: numbers by value, names by code point (ASCII here). *)
let lexi cmps = List.fold_left (fun acc c -> if acc <> 0 then acc else Lazy.force c) 0 cmps

let recoveries (values : json) now =
  let raws = match values with `List l -> l | _ -> [] in
  let selected =
    List.fold_left
      (fun acc raw ->
        match recovery_of now raw with
        | None -> acc
        | Some e -> (
            let k = (e.v_name, e.v_created) in
            match List.find_opt (fun (k', _) -> same_key k k') acc with
            | None -> acc @ [ (k, e) ]
            | Some (_, prev) ->
                if Py.to_float e.lost_at > Py.to_float prev.lost_at then
                  List.map (fun (k', v) -> if same_key k k' then (k', e) else (k', v)) acc
                else acc))
      [] raws
    |> List.map snd
  in
  let c = Py.to_float and neg x = -.Py.to_float x in
  let bounded =
    take max_entries
      (List.stable_sort
         (fun a b ->
           lexi
             [
               lazy (Float.compare (neg a.v_created) (neg b.v_created));
               lazy (String.compare (ns a.v_name) (ns b.v_name));
               lazy (Float.compare (neg a.lost_at) (neg b.lost_at));
             ])
         selected)
  in
  List.stable_sort
    (fun a b ->
      lexi
        [
          lazy (Float.compare (neg a.lost_at) (neg b.lost_at));
          lazy (String.compare (ns a.v_name) (ns b.v_name));
          lazy (Float.compare (c a.v_created) (c b.v_created));
        ])
    bounded

let recovery_row v =
  {
    r_name = Some v.v_name;
    r_created = Some v.v_created;
    source = `Restart_recovery;
    r_agent_type = v.v_agent;
    lifecycle = `Lost_recovery;
    r_status = Unknown_status;
    time_basis = `Lost_at;
    time = Some v.lost_at;
  }

let stop_row s =
  {
    r_name = Some s.name;
    r_created = Some s.created;
    source = `Observed_stop;
    r_agent_type = s.agent_type;
    lifecycle = `Stopped_observed;
    r_status = s.last_status;
    time_basis = `Observed_stopped_at;
    time = Some s.observed_stopped_at;
  }

let mesh_row l =
  {
    r_name = Some l.l_name;
    r_created = Some l.l_created;
    source = `Mesh;
    r_agent_type = l.l_agent;
    lifecycle = `Active;
    r_status = l.l_status;
    time_basis = `Created;
    time = Some l.l_created;
  }

let external_row (session : json) =
  match session with
  | `Assoc _ ->
      let agent = Py.get session "agent" in
      let kind = match agent with `Assoc _ -> agent_type (Py.get agent "type") | _ -> Unknown_agent in
      Some
        {
          r_name = None;
          r_created = None;
          source = `External;
          r_agent_type = kind;
          lifecycle = `Active;
          r_status = session_status session;
          time_basis = `Unknown;
          time = None;
        }
  | _ -> None

(* -------------------------------------------------------------- state *)

(* Keyed lists keep Python's dict order: first insertion, last value. *)
type state = { baseline : live list; pending : stop list; order : float }

let initial = { baseline = []; pending = []; order = Float.neg_infinity }

let upsert key_of items x =
  if List.exists (fun y -> same_key (key_of y) (key_of x)) items then
    List.map (fun y -> if same_key (key_of y) (key_of x) then x else y) items
  else items @ [ x ]

let projection_of ~observed current recovered kept =
  { observed; sessions = current @ List.map recovery_row recovered @ List.map stop_row kept }

let start state ~disk ~recovery ~now =
  let recovered = recoveries recovery now in
  let recovery_keys = List.map (fun v -> (v.v_name, v.v_created)) recovered in
  let kept = prune (disk @ state.pending) now in
  let kept = List.filter (fun s -> not (mem_key (key_of_stop s) recovery_keys)) kept in
  (recovered, recovery_keys, kept)

module Witness = struct
  type decision = {
    projection : projection;
    write : stop list option;
    after_write_ok : state;
    after_write_failed : state;
  }

  let observe state ~disk (Listed { mesh; external_; order } : available listing) ~recovery ~now =
    let recovered, recovery_keys, kept = start state ~disk ~recovery ~now in
    let live = List.fold_left (upsert key_of_live) [] (List.filter_map live_of mesh) in
    let current = List.map mesh_row live @ List.filter_map external_row external_ in
    let fresh = match order with None -> true | Some o -> o >= state.order in
    if not fresh then
      {
        projection = projection_of ~observed:true current recovered kept;
        write = None;
        after_write_ok = state;
        after_write_failed = state;
      }
    else
      let witnessed =
        List.fold_left
          (fun acc l ->
            let k = key_of_live l in
            if
              mem_key k (List.map key_of_live live)
              || mem_key k (List.map key_of_stop acc)
              || mem_key k recovery_keys
            then acc
            else
              acc
              @ [
                  {
                    name = l.l_name;
                    created = l.l_created;
                    agent_type = l.l_agent;
                    last_status = l.l_status;
                    observed_stopped_at = `Float now;
                  };
                ])
          kept state.baseline
      in
      let kept = prune witnessed now in
      let next = { baseline = live; pending = []; order = Option.value order ~default:state.order } in
      let write = if ledgers_equal kept disk then None else Some kept in
      {
        projection = projection_of ~observed:true current recovered kept;
        write;
        after_write_ok = next;
        after_write_failed =
          { next with pending = List.fold_left (upsert key_of_stop) [] kept };
      }

  let unavailable state ~disk (Unavailable : unavailable listing) ~recovery ~now =
    let recovered, _, kept = start state ~disk ~recovery ~now in
    projection_of ~observed:false [] recovered kept
end

module type STORE = sig
  type t

  val with_lock : t -> (unit -> 'a) -> 'a
  val read : t -> string option
  val write : t -> string -> (unit, string) result
end

module Make (S : STORE) = struct
  type t = { store : S.t; mutable state : state }

  let create store = { store; state = initial }

  let disk t =
    match S.read t.store with
    | None -> []
    | Some text -> ( match Py.decode text with Some raw -> stops_of_json raw | None -> [])

  let snapshot (type a) t (listing : a listing) ~recovery ~now =
    S.with_lock t.store @@ fun () ->
    match listing with
    | Unavailable -> Witness.unavailable t.state ~disk:(disk t) listing ~recovery ~now
    | Listed _ ->
        let d = Witness.observe t.state ~disk:(disk t) listing ~recovery ~now in
        (match d.write with
        | None -> t.state <- d.after_write_ok
        | Some stops -> (
            match S.write t.store (ledger_text stops) with
            | Ok () -> t.state <- d.after_write_ok
            | Error _ -> t.state <- d.after_write_failed));
        d.projection
end
