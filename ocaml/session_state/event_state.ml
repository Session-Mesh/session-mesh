(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Y = Yojson.Safe
module E = Hook_event

module Incarnation = struct
  type t = { name : string; nonce : string }

  let make ~name ~nonce = { name; nonce }
  let name t = t.name
end

module Key = struct
  type t = Incarnation.t

  let equal (a : t) (b : t) = a = b
  let hash (a : t) = Hashtbl.hash a
end

module H = Hashtbl.Make (Key)

let bucket_capacity = 30
let bucket_rate = 10.
let dedup_max = 64
let wall_clock_step_tolerance = 1.0

type t = {
  states : E.t H.t;
  seen : string list H.t;  (* newest last, at most [dedup_max] *)
  buckets : (float * float) H.t;
  compared : (string * string option) list H.t;
  mutable generation : int;
  generations : int H.t;
  pinned : string H.t;
  pi_sequences : ((int * float) * float) list H.t;  (* insertion order, oldest first *)
  mutable samples : int;
  mutable agree : int;
  mutable unobservable : int;
  mutable disagreements : (string * int) list;
}

let create () =
  { states = H.create 16; seen = H.create 16; buckets = H.create 16; compared = H.create 16; generation = 0;
    generations = H.create 16; pinned = H.create 16; pi_sequences = H.create 16; samples = 0; agree = 0;
    unobservable = 0; disagreements = [] }

let take_token t inc ~mono =
  let tokens, then_ =
    match H.find_opt t.buckets inc with Some b -> b | None -> (float_of_int bucket_capacity, mono)
  in
  let tokens = Float.min (float_of_int bucket_capacity) (tokens +. ((mono -. then_) *. bucket_rate)) in
  if tokens +. 1e-9 < 1. then (
    H.replace t.buckets inc (tokens, mono);
    false)
  else (
    H.replace t.buckets inc (Float.max 0. (tokens -. 1.), mono);
    true)

let duplicate t inc = function
  | None -> false
  | Some id ->
      let ids = Option.value (H.find_opt t.seen inc) ~default:[] in
      if List.mem id ids then true
      else
        let ids = ids @ [ id ] in
        let ids = if List.length ids > dedup_max then List.tl ids else ids in
        H.replace t.seen inc ids;
        false

type foreign = Foreign_source | Foreign_conversation

let foreign_reason = function
  | Foreign_source -> "foreign_source"
  | Foreign_conversation -> "foreign_conversation"

let foreign t inc (event : E.t) ~agent =
  match agent with
  | None -> None
  | Some agent -> (
      let detail = match event.detail with Some d -> d | None -> [] in
      let source = List.assoc_opt "source" detail in
      if source <> Some (`String agent) then Some Foreign_source
      else if agent <> "agy" then None
      else
        let conversation = List.assoc_opt "session" detail in
        match H.find_opt t.pinned inc with
        | None -> (
            (match conversation with Some (`String c) -> H.replace t.pinned inc c | _ -> ());
            None)
        | Some pinned -> if conversation = Some (`String pinned) then None else Some Foreign_conversation)

let sequence (event : E.t) =
  match event.detail with
  | None -> None
  | Some d -> (
      match List.assoc_opt "seq" d with
      | Some (`Int _ | `Intlit _ | `Float _ as v) -> Jx.num v
      | _ -> None)

let older (old : E.t) (event : E.t) =
  match (sequence event, sequence old) with
  | Some n, Some o -> n <= o
  | _ -> event.at < old.at && not (old.kind = E.Done && event.kind <> E.Done)

let apply t inc (event : E.t) ~pi_process =
  let old = H.find_opt t.states inc in
  let accepted =
    match (pi_process, sequence event) with
    | Some proc, Some seq ->
        let recent = Option.value (H.find_opt t.pi_sequences inc) ~default:[] in
        (match List.assoc_opt proc recent with
        | Some previous when seq <= previous -> false
        | _ ->
            let recent = List.remove_assoc proc recent @ [ (proc, seq) ] in
            let recent = if List.length recent > dedup_max then List.tl recent else recent in
            H.replace t.pi_sequences inc recent;
            true)
    | _ -> ( match old with Some o when older o event -> false | _ -> true)
  in
  if accepted then (
    H.replace t.states inc event;
    t.generation <- t.generation + 1;
    H.replace t.generations inc t.generation;
    H.replace t.compared inc []);
  accepted

let heuristic = function
  | `Assoc _ as agent -> (
      match Jx.get "status" agent with
      | `String ("busy" | "shell") -> Some "working"
      | `String "idle" -> Some "done"
      | `String "waiting" -> (
          match Jx.get "waiting_for" agent with
          | `String "permission prompt" -> Some "waiting_permission"
          | `String "input needed" -> Some "waiting_question"
          | _ -> None)
      | _ -> None)
  | _ -> None

let compare_hook t inc agent =
  match H.find_opt t.states inc with
  | None -> ()
  | Some event ->
      let hook = E.kind_to_string event.kind in
      let h = heuristic agent in
      let sample = (hook, h) in
      let compared = Option.value (H.find_opt t.compared inc) ~default:[] in
      if not (List.mem sample compared) then (
        H.replace t.compared inc (sample :: compared);
        t.samples <- t.samples + 1;
        match h with
        | _ when hook = "error" -> t.unobservable <- t.unobservable + 1
        | None -> t.unobservable <- t.unobservable + 1
        | Some h when h = hook -> t.agree <- t.agree + 1
        | Some h ->
            let key = hook ^ "->" ^ h in
            let n = Option.value (List.assoc_opt key t.disagreements) ~default:0 in
            t.disagreements <- (key, n + 1) :: List.remove_assoc key t.disagreements)

let current_type t inc = Option.map (fun (e : E.t) -> e.kind) (H.find_opt t.states inc)

let idle_since t inc ~wall ~mono =
  match H.find_opt t.states inc with
  | Some event when event.kind = E.Done ->
      let wall_elapsed = wall -. event.received in
      if wall_elapsed < mono -. event.received_steady -. wall_clock_step_tolerance then None
      else Some event.at
  | _ -> None

let idle_generation t inc ~wall ~mono =
  match idle_since t inc ~wall ~mono with None -> None | Some _ -> H.find_opt t.generations inc

let still_idle t ~name generation =
  match generation with
  | None -> false
  | Some g ->
      H.fold
        (fun inc value acc ->
          acc
          || (Incarnation.name inc = name && value = g
             && match H.find_opt t.states inc with Some e -> e.kind = E.Done | None -> false))
        t.generations false

let report t =
  `Assoc
    [ ("v", `Int 0);
      ( "mapping",
        `Assoc
          [ ("busy", `String "working"); ("shell", `String "working");
            ("waiting_permission", `String "waiting_permission");
            ("waiting_question", `String "waiting_question"); ("idle", `String "done") ] );
      ("samples", `Int t.samples); ("agree", `Int t.agree); ("unobservable", `Int t.unobservable);
      ( "disagreements",
        `Assoc
          (List.map (fun (k, n) -> (k, `Int n))
             (List.sort (fun (a, _) (b, _) -> compare a b) t.disagreements)) ) ]

let expose ?(prune = true) ?read_at t ~mesh ~raw =
  let live =
    List.filter_map
      (fun s ->
        match (Jx.get "name" s, Jx.get "meta" s) with
        | `String name, (`Assoc _ as meta) -> (
            match Jx.get "nonce" meta with `String nonce -> Some (Incarnation.make ~name ~nonce) | _ -> None)
        | _ -> None)
      raw
  in
  let is_live inc = List.exists (Key.equal inc) live in
  (* A round can finish discovering processes after a newer session has
     reported an event. Its older host list cannot say that session ended. *)
  let received_since_read inc =
    match (read_at, H.find_opt t.states inc) with
    | Some before, Some event -> event.received_steady >= before
    | _ -> false
  in
  if prune then (
    let keep tbl =
      let drop = H.fold (fun k _ acc -> if is_live k || received_since_read k then acc else k :: acc) tbl [] in
      List.iter (H.remove tbl) drop
    in
    keep t.states; keep t.seen; keep t.buckets; keep t.compared; keep t.generations; keep t.pinned;
    keep t.pi_sequences);
  (* dict {name: nonce} of the live set: the last incarnation of a name wins *)
  let nonce_by_name =
    List.fold_left (fun acc inc -> (Incarnation.name inc, inc) :: List.remove_assoc (Incarnation.name inc) acc) [] live
  in
  List.map
    (fun entry ->
      let name = match Jx.get "name" entry with `String n -> n | _ -> invalid_arg "mesh entry without a name" in
      match List.assoc_opt name nonce_by_name with
      | None -> Jx.set "hook" `Null entry
      | Some inc ->
          compare_hook t inc (Jx.get "agent" entry);
          Jx.set "hook"
            (match H.find_opt t.states inc with Some e -> E.hook_json e | None -> `Null)
            entry)
    mesh
