(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module P = Mesh_discover.Process_table
module Y = Yojson.Safe

let sample_every_seconds = 10
let max_tracked_identities = 200

module type EFFECTS = sig
  val wall_clock : unit -> float
  val monotonic : unit -> float
  val snapshot : unit -> P.t option
  val association : P.t -> shell:Pid.t -> (Pid.t * Agent.t) option
  val read_process : Pid.t -> Procfs.Reading.t option
  val read_start_ticks : Pid.t -> int option
  val clock_ticks : unit -> int option
end

type error = Non_finite_metric

(* ------------------------------------------------------------ JSON rows *)

(* dict.get; the pre-condition says a key is not repeated *)
let field row key = match row with `Assoc l -> List.assoc_opt key l | _ -> None
let str_field row key = match field row key with Some (`String s) -> Some s | _ -> None
let is_mesh_active row = str_field row "source" = Some "mesh" && str_field row "lifecycle" = Some "active"

(* dict(source) with key set: replaced in place, appended when new *)
let set_key l key value =
  if List.mem_assoc key l then List.map (fun (k, v) -> if k = key then (k, value) else (k, v)) l
  else l @ [ (key, value) ]

module Identity = struct
  type t = { name : string; created : Num.t }

  let compare a b = match String.compare a.name b.name with 0 -> Num.compare a.created b.created | c -> c
  let equal a b = compare a b = 0

  (* _identity *)
  let of_row row =
    match (str_field row "name", Option.bind (field row "created") Num.of_json) with
    | Some name, Some created when name <> "" -> Some { name; created }
    | _ -> None
end

module IMap = Map.Make (Identity)

(* _raw_entry: the pid of the first entry of the host's list that has this identity and a valid pid *)
let raw_entry raw identity =
  match raw with
  | `List items ->
      List.find_map
        (fun item ->
          match Identity.of_row item with
          | Some id when Identity.equal id identity -> Option.bind (field item "pid") Pid.of_json
          | Some _ | None -> None)
        items
  | _ -> None

(* ------------------------------------------------------------ witnesses *)

module Witness = struct
  type t = {
    shell : Pid.t;
    shell_start : Procfs.Start_ticks.t;
    agent_pid : Pid.t;
    agent : Agent.t;
    agent_start : Procfs.Start_ticks.t;
  }

  let equal a b =
    Pid.equal a.shell b.shell
    && Procfs.Start_ticks.equal a.shell_start b.shell_start
    && Pid.equal a.agent_pid b.agent_pid && Agent.equal a.agent b.agent
    && Procfs.Start_ticks.equal a.agent_start b.agent_start
end

type resources = { rss : Metric.t; cpu : Metric.t }

type cached = { witness : Witness.t; monotonic : float option; resources : resources }
type baseline = { b_witness : Witness.t; ticks : Procfs.Cpu_ticks.t; b_monotonic : float option }

type t = {
  effects : (module EFFECTS);
  mutable baselines : baseline IMap.t;
  mutable latest : cached IMap.t;
  lock : Mutex.t;
}

let create effects = { effects; baselines = IMap.empty; latest = IMap.empty; lock = Mutex.create () }

let reset t =
  Mutex.protect t.lock (fun () ->
      t.baselines <- IMap.empty;
      t.latest <- IMap.empty)

(* ------------------------------------------------------------ resources *)

let obs now = now

let both ~rss ~cpu = { rss; cpu }

let not_live () =
  both
    ~rss:(Metric.unknown Metric.Not_current_mesh_agent Metric.Not_live)
    ~cpu:(Metric.unknown Metric.Not_current_mesh_agent Metric.Not_live)

let not_recognized now =
  let observed_at = obs now in
  both
    ~rss:(Metric.unknown ?observed_at Metric.Not_recognized_agent Metric.Not_collected)
    ~cpu:(Metric.unknown ?observed_at Metric.Not_recognized_agent Metric.Not_collected)

let association_changed now =
  let observed_at = obs now in
  both
    ~rss:(Metric.unknown ?observed_at Metric.Not_recognized_agent Metric.Association_changed)
    ~cpu:(Metric.unknown ?observed_at Metric.Not_recognized_agent Metric.Association_changed)

let procfs_unavailable now =
  let observed_at = obs now in
  both
    ~rss:(Metric.unavailable ?observed_at Metric.Procfs_statm Metric.Procfs_unavailable)
    ~cpu:(Metric.unavailable ?observed_at Metric.Procfs_stat Metric.Procfs_unavailable)

let over_capacity now =
  let observed_at = obs now in
  both
    ~rss:(Metric.unknown ?observed_at Metric.Not_current_mesh_agent Metric.Sampling_capacity)
    ~cpu:(Metric.unknown ?observed_at Metric.Not_current_mesh_agent Metric.Sampling_capacity)

type pending = { index : int; identity : Identity.t; agent : Agent.t; shell : Pid.t; now : Num.t }

type precheck = Settled of resources | Pending of pending

let finite_opt f = if Float.is_finite f then Some f else None

(* _prechecked_resources *)
let precheck ~raw ~listed ~now ~tracked index row =
  match Identity.of_row row with
  | Some identity when listed && (match row with `Assoc _ -> true | _ -> false) && is_mesh_active row -> (
      match Option.bind (field row "agent_type") Agent.of_json with
      | None -> Settled (not_recognized now)
      | Some agent -> (
          match raw_entry raw identity with
          | None -> Settled (not_recognized now)
          | Some shell ->
              if not (List.exists (Identity.equal identity) tracked) then Settled (over_capacity now)
              else (
                match now with
                | None -> Settled (not_recognized now)
                | Some now -> Pending { index; identity; agent; shell; now })))
  | Some _ | None -> Settled (not_live ())

(* _tracked_identities: the first 200 live recognized identities, in order *)
let tracked_identities rows raw listed =
  if not listed then []
  else
    let candidates =
      List.filter_map
        (fun row ->
          match Identity.of_row row with
          | Some identity
            when is_mesh_active row
                 && Option.bind (field row "agent_type") Agent.of_json <> None
                 && raw_entry raw identity <> None ->
              Some identity
          | Some _ | None -> None)
        rows
    in
    let unique =
      List.fold_left (fun acc id -> if List.exists (Identity.equal id) acc then acc else id :: acc) [] candidates
    in
    List.filteri (fun i _ -> i < max_tracked_identities) (List.sort Identity.compare unique)

let prune t tracked =
  let keep id _ = List.exists (Identity.equal id) tracked in
  t.baselines <- IMap.filter keep t.baselines;
  t.latest <- IMap.filter keep t.latest

let discard t identity =
  t.latest <- IMap.remove identity t.latest;
  t.baselines <- IMap.remove identity t.baselines

(* _cache_is_fresh / _cache_can_expire *)
let cache_is_fresh cached monotonic =
  match (monotonic, cached.monotonic) with
  | Some m, Some c -> m >= c && m -. c < float_of_int sample_every_seconds
  | _ -> false

let cache_can_expire cached monotonic =
  match (monotonic, cached.monotonic) with Some m, Some c -> m >= c | _ -> false

(* _derive_resources *)
let derive_resources (module E : EFFECTS) t pending witness (reading : Procfs.Reading.t) monotonic =
  let now = pending.now in
  let sid_ok = reading.sid = Pid.to_int witness.Witness.shell in
  let start_ok =
    match Procfs.Start_ticks.of_int reading.start_ticks with
    | Some s -> Procfs.Start_ticks.equal s witness.agent_start
    | None -> false
  in
  match
    ( sid_ok && start_ok,
      Procfs.Cpu_ticks.of_int reading.cpu_ticks,
      Option.bind (Procfs.Rss.of_int reading.rss_bytes) (fun r -> Num.of_int (Procfs.Rss.to_int r)) )
  with
  | true, Some ticks, Some rss ->
      let rss_metric =
        Metric.reported Metric.Procfs_statm ~value:rss ~observed_at:now ~window:{ Metric.start = now; end_ = now }
      in
      let first_sample = Metric.unknown ~observed_at:now Metric.Procfs_stat Metric.First_sample in
      let prior = IMap.find_opt pending.identity t.baselines in
      t.baselines <- IMap.add pending.identity { b_witness = witness; ticks; b_monotonic = monotonic } t.baselines;
      let cpu =
        match prior with
        | None -> first_sample
        | Some { b_witness; ticks = old_ticks; b_monotonic } -> (
            match (monotonic, b_monotonic) with
            | Some m, Some om
              when Witness.equal b_witness witness && m > om
                   && Procfs.Cpu_ticks.to_int ticks >= Procfs.Cpu_ticks.to_int old_ticks -> (
                match Option.bind (E.clock_ticks ()) Procfs.Clock_hz.of_int with
                | None -> Metric.unavailable ~observed_at:now Metric.Procfs_stat Metric.Procfs_unavailable
                | Some hz -> (
                    let delta = Procfs.Cpu_ticks.to_int ticks - Procfs.Cpu_ticks.to_int old_ticks in
                    let percent =
                      float_of_int delta /. float_of_int (Procfs.Clock_hz.to_int hz) /. (m -. om) *. 100.
                    in
                    match (Num.of_float percent, Num.of_float om, Num.of_float m) with
                    | Some value, Some start, Some end_ when percent >= 0. ->
                        Metric.derived Metric.Procfs_stat ~value ~observed_at:now ~window:{ Metric.start; end_ }
                    | _ -> first_sample))
            | _ -> first_sample)
      in
      let result = { rss = rss_metric; cpu } in
      t.latest <- IMap.add pending.identity { witness; monotonic; resources = result } t.latest;
      result
  | _ -> procfs_unavailable (Some now)

(* _witness: the association proof, kept in memory and never in a response *)
let witness (module E : EFFECTS) table ~shell ~agent =
  match E.association table ~shell with
  | Some (agent_pid, found) when Agent.equal found agent -> (
      let shell_start = E.read_start_ticks (shell : Pid.t) in
      let agent_start = if Pid.equal agent_pid shell then shell_start else E.read_start_ticks agent_pid in
      match (Option.bind shell_start Procfs.Start_ticks.of_int, Option.bind agent_start Procfs.Start_ticks.of_int) with
      | Some shell_start, Some agent_start -> Some { Witness.shell; shell_start; agent_pid; agent; agent_start }
      | _ -> None)
  | Some _ | None -> None

let reading_matches_witness (reading : Procfs.Reading.t) (w : Witness.t) =
  reading.sid = Pid.to_int w.shell
  && match Procfs.Start_ticks.of_int reading.start_ticks with Some s -> Procfs.Start_ticks.equal s w.agent_start | None -> false

(* _resources_for_rows *)
let resources_for_rows ((module E : EFFECTS) as effects) t rows ~raw ~listed ~now ~monotonic ~tracked =
  let prechecked = List.mapi (precheck ~raw ~listed ~now ~tracked) rows in
  let resources =
    Array.of_list (List.map (function Settled r -> r | Pending _ -> not_live ()) prechecked)
  in
  let pending = List.filter_map (function Pending p -> Some p | Settled _ -> None) prechecked in
  (if pending <> [] then
     match E.snapshot () with
     | None -> List.iter (fun p -> resources.(p.index) <- not_recognized (Some p.now)) pending
     | Some before ->
         let observed =
           List.filter_map
             (fun p ->
               let w = witness effects before ~shell:p.shell ~agent:p.agent in
               let cached = IMap.find_opt p.identity t.latest in
               let changed = match cached with Some c -> (match w with Some w -> not (Witness.equal c.witness w) | None -> true) | None -> false in
               if changed then (
                 discard t p.identity;
                 resources.(p.index) <- association_changed (Some p.now);
                 None)
               else
                 match w with
                 | None ->
                     resources.(p.index) <- not_recognized (Some p.now);
                     None
                 | Some w -> (
                     match cached with
                     | Some c when cache_is_fresh c monotonic ->
                         resources.(p.index) <- c.resources;
                         None
                     | Some _ | None -> (
                         (match cached with
                          | Some c when not (cache_can_expire c monotonic) -> discard t p.identity
                          | Some _ | None -> ());
                         match E.read_process w.agent_pid with
                         | None ->
                             resources.(p.index) <- procfs_unavailable (Some p.now);
                             None
                         | Some reading ->
                             if not (reading_matches_witness reading w) then (
                               discard t p.identity;
                               resources.(p.index) <- association_changed (Some p.now);
                               None)
                             else Some (p, w, reading))))
             pending
         in
         if observed <> [] then (
           let after = E.snapshot () in
           List.iter
             (fun (p, w, reading) ->
               match after with
               | Some table
                 when (match witness effects table ~shell:w.Witness.shell ~agent:p.agent with
                      | Some w' -> Witness.equal w' w
                      | None -> false) ->
                   resources.(p.index) <- derive_resources effects t p w reading monotonic
               | Some _ | None ->
                   discard t p.identity;
                   resources.(p.index) <- association_changed (Some p.now))
             observed));
  resources

(* ------------------------------------------------------------- the rows *)

(* _duration *)
let duration row now =
  let unknown = Metric.unknown Metric.Management_lifecycle Metric.No_lifecycle_window in
  match
    (Identity.of_row row, Option.bind (field row "created") Num.of_json, Option.bind (field row "time") Num.of_json)
  with
  | Some _, Some start, Some time -> (
      let active = is_mesh_active row in
      match if active then now else Some time with
      | None -> Ok unknown
      | Some stop ->
          if Num.compare stop start < 0 then Ok unknown
          else (
            match Num.sub stop start with
            | None -> Error Non_finite_metric
            | Some value ->
                Ok (Metric.derived Metric.Management_lifecycle ~value ~observed_at:stop ~window:{ Metric.start; end_ = stop })))
  | _ -> Ok unknown

let project_row row now (resources : resources) =
  match duration row now with
  | Error e -> Error e
  | Ok duration ->
      let base = match row with `Assoc l -> l | _ -> [] in
      let metrics =
        `Assoc
          [
            ("observed_duration_seconds", Metric.to_json duration);
            ("cpu_percent", Metric.to_json resources.cpu);
            ("rss_bytes", Metric.to_json resources.rss);
            ( "tokens",
              Metric.to_json (Metric.unavailable Metric.No_approved_adapter Metric.Not_collected) );
          ]
      in
      Ok (`Assoc (set_key base "metrics" metrics))

let enrich t ?now ?monotonic ~raw ~management ~listed () =
  let (module E : EFFECTS) = t.effects in
  let now = Num.of_float (match now with Some n -> n | None -> E.wall_clock ()) in
  let monotonic = finite_opt (match monotonic with Some m -> m | None -> E.monotonic ()) in
  let source = match management with `Assoc l -> l | _ -> [] in
  let rows = match List.assoc_opt "sessions" source with Some (`List l) -> l | _ -> [] in
  let projected =
    Mutex.protect t.lock (fun () ->
        let tracked = tracked_identities rows raw listed in
        if listed then prune t tracked;
        let resources = resources_for_rows t.effects t rows ~raw ~listed ~now ~monotonic ~tracked in
        let rec go i acc = function
          | [] -> Ok (List.rev acc)
          | row :: rest -> (
              match project_row row now resources.(i) with Ok r -> go (i + 1) (r :: acc) rest | Error e -> Error e)
        in
        go 0 [] rows)
  in
  match projected with
  | Error e -> Error e
  | Ok sessions ->
      let window =
        match now with
        | Some n -> `Assoc [ ("kind", `String "current-snapshot"); ("start", Num.to_json n); ("end", Num.to_json n) ]
        | None -> `Null
      in
      let observability =
        `Assoc
          [
            ("state", `String (if listed then "observed" else "unavailable"));
            ( "sampling",
              `Assoc
                [
                  ("cadence_seconds", `Int sample_every_seconds);
                  ("max_tracked_identities", `Int max_tracked_identities);
                  ("retention", `Assoc [ ("mode", `String "none"); ("persistent", `Bool false) ]);
                ] );
            ("window", window);
          ]
      in
      Ok (`Assoc (set_key (set_key source "sessions" (`List sessions)) "observability" observability))
