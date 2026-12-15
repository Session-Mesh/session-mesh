(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Process_table = Mesh_discover.Process_table

let sample_every_seconds = 10
let max_tracked_identities = 200
let recognized_agents = Client_registry.declarations Mesh_clients.registry
  |> List.filter_map (fun (module C : Client_intf.CLIENT) ->
      if C.Activity.resource_observable then Some C.name else None)
let is_recognized a = List.mem a recognized_agents

(* The closed metric shape *)

type observed_state = Reported | Derived
type absent_state = Unavailable | Unknown

type source =
  | Management_lifecycle
  | Procfs_stat
  | Procfs_statm
  | No_approved_adapter
  | Not_current_mesh_agent
  | Not_recognized_agent

type reason =
  | First_sample
  | Not_live
  | Not_collected
  | Procfs_unavailable
  | Association_changed
  | Sampling_capacity
  | No_lifecycle_window

type num = Int of int | Float of float
type window = { start : num; end_ : num }

type metric =
  | Observed of {
      state : observed_state;
      source : source;
      value : num;
      observed_at : num;
      window : window;
    }
  | Absent of {
      state : absent_state;
      source : source;
      observed_at : num option;
      reason : reason;
    }

let num_finite = function Int _ -> true | Float f -> Float.is_finite f

(* _metric for "reported" and "derived": every number finite, else Python's
   ValueError *)
let observed state source value observed_at window =
  if
    num_finite value && num_finite observed_at && num_finite window.start
    && num_finite window.end_
  then Observed { state; source; value; observed_at; window }
  else invalid_arg "observability: invalid observed metric"

(* _unknown, _unavailable: an observation time only when finite *)
let absent state source ?observed_at reason =
  let observed_at =
    match observed_at with
    | Some n when num_finite n -> Some n
    | Some _ | None -> None
  in
  Absent { state; source; observed_at; reason }

let unknown source ?observed_at reason =
  absent Unknown source ?observed_at reason

let unavailable source ?observed_at reason =
  absent Unavailable source ?observed_at reason

let string_of_observed_state = function
  | Reported -> "reported"
  | Derived -> "derived"

let string_of_absent_state = function
  | Unavailable -> "unavailable"
  | Unknown -> "unknown"

let string_of_source = function
  | Management_lifecycle -> "management-lifecycle"
  | Procfs_stat -> "procfs-stat"
  | Procfs_statm -> "procfs-statm"
  | No_approved_adapter -> "no-approved-adapter"
  | Not_current_mesh_agent -> "not-current-mesh-agent"
  | Not_recognized_agent -> "not-recognized-agent"

let string_of_reason = function
  | First_sample -> "first-sample"
  | Not_live -> "not-live"
  | Not_collected -> "not-collected"
  | Procfs_unavailable -> "procfs-unavailable"
  | Association_changed -> "association-changed"
  | Sampling_capacity -> "sampling-capacity"
  | No_lifecycle_window -> "no-lifecycle-window"

let num_json : num -> Yojson.Safe.t = function
  | Int i -> `Int i
  | Float f -> `Float f

let metric_to_json : metric -> Yojson.Safe.t = function
  | Observed { state; source; value; observed_at; window } ->
      `Assoc
        [
          ("state", `String (string_of_observed_state state));
          ("source", `String (string_of_source source));
          ("value", num_json value);
          ("observed_at", num_json observed_at);
          ( "window",
            `Assoc
              [
                ("start", num_json window.start); ("end", num_json window.end_);
              ] );
          ("reason", `Null);
        ]
  | Absent { state; source; observed_at; reason } ->
      `Assoc
        [
          ("state", `String (string_of_absent_state state));
          ("source", `String (string_of_source source));
          ("value", `Null);
          ( "observed_at",
            match observed_at with Some n -> num_json n | None -> `Null );
          ("window", `Null);
          ("reason", `String (string_of_reason reason));
        ]

(* Python numbers: int and float compare and subtract exactly as Python does *)

let two_62 = 4611686018427387904.

(* int against float, exactly: rounding the int is monotonic, so only an
   equal rounding needs the exact comparison *)
let compare_int_float a b =
  let c = Float.compare (Float.of_int a) b in
  if c <> 0 then c
  else if b >= two_62 then -1
  else if b < -.two_62 then 1
  else Int.compare a (Float.to_int b)

let compare_num x y =
  match (x, y) with
  | Int a, Int b -> Int.compare a b
  | Float a, Float b -> Float.compare a b
  | Int a, Float b -> compare_int_float a b
  | Float a, Int b -> -compare_int_float b a

let to_float = function Int i -> Float.of_int i | Float f -> f

let sub_num x y =
  match (x, y) with
  | Int a, Int b -> Int (a - b)
  | (Int _ | Float _), (Int _ | Float _) -> Float (to_float x -. to_float y)

(* JSON objects as Python dicts: a duplicated key keeps the place of its first
   occurrence and the value of its last *)

let get key fields =
  List.fold_left
    (fun found (k, v) -> if String.equal k key then Some v else found)
    None fields

let dict_of fields =
  List.fold_left
    (fun acc (k, _) ->
      if List.mem_assoc k acc then acc
      else match get k fields with Some v -> (k, v) :: acc | None -> acc)
    [] fields
  |> List.rev

let set key value fields =
  if List.mem_assoc key fields then
    List.map
      (fun (k, v) -> if String.equal k key then (k, value) else (k, v))
      fields
  else fields @ [ (key, value) ]

let finite_number : Yojson.Safe.t -> num option = function
  | `Int i -> Some (Int i)
  | `Float f when Float.is_finite f -> Some (Float f)
  | #Yojson.Safe.t -> None

let is_string key value fields =
  match get key fields with
  | Some (`String s) -> String.equal s value
  | Some #Yojson.Safe.t | None -> false

let agent_type_of fields =
  match get "agent_type" fields with
  | Some (`String a) when is_recognized a -> Some a
  | Some #Yojson.Safe.t | None -> None

let current_mesh fields =
  is_string "source" "mesh" fields && is_string "lifecycle" "active" fields

(* Identities: (name, created), equal as Python tuples are *)

type identity = { name : string; created : num }

module Identity = struct
  type t = identity

  let compare a b =
    let c = String.compare a.name b.name in
    if c <> 0 then c else compare_num a.created b.created
end

module Id_map = Map.Make (Identity)
module Id_set = Set.Make (Identity)

let identity_of_fields fields =
  match (get "name" fields, get "created" fields) with
  | Some (`String name), Some created when name <> "" -> (
      match finite_number created with
      | Some created -> Some { name; created }
      | None -> None)
  | (Some #Yojson.Safe.t | None), (Some #Yojson.Safe.t | None) -> None

(* _raw_entry: the pid of the first raw entry of this identity whose pid is
   a positive int *)
let raw_pid raw identity =
  List.find_map
    (fun (item : Yojson.Safe.t) ->
      match item with
      | `Assoc fields -> (
          match identity_of_fields fields with
          | Some id when Identity.compare id identity = 0 -> (
              match get "pid" fields with
              | Some (`Int pid) when pid > 0 -> Some pid
              | Some #Yojson.Safe.t | None -> None)
          | Some _ | None -> None)
      | #Yojson.Safe.t -> None)
    raw

(* Effects *)

type reading = {
  sid : int;
  start_ticks : int;
  cpu_ticks : int;
  rss_bytes : int;
}

(* _comm_only_session_agent *)

let valid_state table pid =
  if pid <= 0 then None else Process_table.find table pid

let session_members table =
  let index = Hashtbl.create 64 in
  List.iter
    (fun pid ->
      match valid_state table pid with
      | Some (st : Process_table.stat) ->
          let prior =
            Option.value (Hashtbl.find_opt index st.sid) ~default:[]
          in
          Hashtbl.replace index st.sid ((pid, st) :: prior)
      | None -> ())
    (Process_table.pids table);
  index

let session_agent_with ~members table sid =
  if sid <= 0 then None
  else
    match valid_state table sid with
    | Some (leader : Process_table.stat) when leader.sid = sid -> (
        let candidates =
          Option.value (Hashtbl.find_opt (members table) sid) ~default:[]
        in
        let found =
          List.filter
            (fun (_pid, (st : Process_table.stat)) ->
              is_recognized st.comm
              &&
              match valid_state table st.ppid with
              | Some parent ->
                  not (parent.sid = sid && is_recognized parent.comm)
              | None -> true)
            candidates
        in
        let key (pid, (st : Process_table.stat)) =
          (st.pgrp <> leader.tpgid, pid)
        in
        match List.sort (fun a b -> compare (key a) (key b)) found with
        | (pid, st) :: _ -> Some (pid, st.comm)
        | [] -> None)
    | Some _ | None -> None

let comm_only_session_agent table sid =
  session_agent_with ~members:session_members table sid

let memoized_session_agent () =
  let memo = ref None in
  let members table =
    match !memo with
    | Some (seen, index) when seen == table -> index
    | Some _ | None ->
        let index = session_members table in
        memo := Some (table, index);
        index
  in
  fun table sid -> session_agent_with ~members table sid

module Proc = struct
  let read_file path =
    match open_in_bin path with
    | exception Sys_error _ -> None
    | ic ->
        Fun.protect
          ~finally:(fun () -> close_in_noerr ic)
          (fun () ->
            let buf = Buffer.create 512 in
            let chunk = Bytes.create 4096 in
            let rec loop () =
              match input ic chunk 0 (Bytes.length chunk) with
              | 0 -> ()
              | n ->
                  Buffer.add_subbytes buf chunk 0 n;
                  loop ()
            in
            match loop () with
            | () -> Some (Buffer.contents buf)
            | exception Sys_error _ -> None)

  (* open(..., encoding="utf-8"): an undecodable file is a ValueError *)
  let read_text path =
    match read_file path with
    | Some text when String.is_valid_utf_8 text -> Some text
    | Some _ | None -> None

  (* str.split(): runs of ASCII whitespace (the kernel writes nothing else) *)
  let split text =
    let is_space = function
      | ' ' | '\t' | '\n' | '\011' | '\012' | '\r' | '\028' .. '\031' -> true
      | _ -> false
    in
    let words = ref [] and start = ref (-1) in
    String.iteri
      (fun i c ->
        if is_space c then (
          if !start >= 0 then
            words := String.sub text !start (i - !start) :: !words;
          start := -1)
        else if !start < 0 then start := i)
      text;
    if !start >= 0 then
      words := String.sub text !start (String.length text - !start) :: !words;
    Array.of_list (List.rev !words)

  (* int(): an optional sign, then decimal digits, underscores only between
     them *)
  let py_int word =
    let n = String.length word in
    let negative, first =
      if n > 0 && (word.[0] = '-' || word.[0] = '+') then (word.[0] = '-', 1)
      else (false, 0)
    in
    let digits = Buffer.create n in
    let ok = ref (first < n) in
    for i = first to n - 1 do
      match word.[i] with
      | '0' .. '9' as c -> Buffer.add_char digits c
      | '_'
        when i > first
             && i < n - 1
             && word.[i - 1] <> '_'
             && word.[i + 1] >= '0'
             && word.[i + 1] <= '9' ->
          ()
      | _ -> ok := false
    done;
    if not !ok then None
    else
      match int_of_string_opt (Buffer.contents digits) with
      | Some v -> Some (if negative then -v else v)
      | None -> None

  type stat = { sid : int; cpu_ticks : int; start_ticks : int }

  (* _parse_stat *)
  let parse_stat text =
    match String.rindex_opt text ')' with
    | None -> None
    | Some i -> (
        let from = i + 2 in
        let rest =
          if from >= String.length text then ""
          else String.sub text from (String.length text - from)
        in
        let fields = split rest in
        let field k =
          if k < Array.length fields then py_int fields.(k) else None
        in
        match (field 3, field 11, field 12, field 19) with
        | Some sid, Some utime, Some stime, Some start_ticks ->
            Some { sid; cpu_ticks = utime + stime; start_ticks }
        | (Some _ | None), (Some _ | None), (Some _ | None), (Some _ | None) ->
            None)

  let stat_of ~root pid =
    Option.bind (read_text (Printf.sprintf "%s/%d/stat" root pid)) parse_stat

  (* the auxiliary vector of this process: (type, value) native words *)
  let auxv_value wanted =
    match read_file "/proc/self/auxv" with
    | None -> None
    | Some data ->
        let word = Sys.word_size / 8 in
        let read off =
          if word = 8 then
            Int64.to_int
              (if Sys.big_endian then String.get_int64_be data off
               else String.get_int64_le data off)
          else
            Int32.to_int
              (if Sys.big_endian then String.get_int32_be data off
               else String.get_int32_le data off)
        in
        let rec find off =
          if off + (2 * word) > String.length data then None
          else
            let kind = read off in
            if kind = 0 then None
            else if kind = wanted then Some (read (off + word))
            else find (off + (2 * word))
        in
        find 0

  let page_size_cache = lazy (auxv_value 6 (* AT_PAGESZ *))
  let clock_ticks_cache = lazy (auxv_value 17 (* AT_CLKTCK *))
  let page_size () = Lazy.force page_size_cache

  let clock_ticks () =
    match Lazy.force clock_ticks_cache with
    | Some v when v > 0 -> Some v
    | Some _ | None -> None

  let read_process_at ~root ~page_size pid =
    let before = read_text (Printf.sprintf "%s/%d/stat" root pid) in
    let statm = read_text (Printf.sprintf "%s/%d/statm" root pid) in
    let after = read_text (Printf.sprintf "%s/%d/stat" root pid) in
    match (before, statm, after) with
    | Some before, Some statm, Some after -> (
        let parts = split statm in
        let resident =
          if Array.length parts < 2 then None
          else
            match (py_int parts.(1), page_size ()) with
            | Some pages, Some size -> Some (pages * size)
            | (Some _ | None), (Some _ | None) -> None
        in
        match (resident, parse_stat before, parse_stat after) with
        | Some resident, Some (b : stat), Some (a : stat)
          when resident >= 0 && b.sid = a.sid && b.start_ticks = a.start_ticks
          ->
            Some
              {
                sid = a.sid;
                start_ticks = a.start_ticks;
                cpu_ticks = a.cpu_ticks;
                rss_bytes = resident;
              }
        | (Some _ | None), (Some _ | None), (Some _ | None) -> None)
    | (Some _ | None), (Some _ | None), (Some _ | None) -> None

  let read_process pid = read_process_at ~root:"/proc" ~page_size pid

  let read_start_ticks_at ~root pid =
    match stat_of ~root pid with
    | Some st when st.start_ticks >= 0 -> Some st.start_ticks
    | Some _ | None -> None

  let read_start_ticks pid = read_start_ticks_at ~root:"/proc" pid

  (* discover.snapshot on Linux *)
  exception Malformed

  let snapshot () =
    match Sys.readdir "/proc" with
    | exception Sys_error _ -> None
    | entries -> (
        let is_pid d =
          d <> "" && String.for_all (fun c -> c >= '0' && c <= '9') d
        in
        match
          Array.to_list entries
          |> List.filter_map (fun d ->
              if not (is_pid d) then None
              else
                match int_of_string_opt d with
                | None -> None
                | Some pid -> (
                    match read_file (Printf.sprintf "/proc/%d/stat" pid) with
                    | None -> None
                    | Some text -> (
                        match
                          Process_table.Proc_stat.parse
                            (Process_table.Proc_stat.decode text)
                        with
                        | Ok st -> Some (pid, st)
                        | Error `Malformed -> raise Malformed)))
        with
        | rows -> Some (Process_table.of_list rows)
        | exception Malformed -> None)
end

(* The collector *)

type resources = { rss : metric; cpu : metric }

type witness = {
  shell_pid : int;
  shell_start_ticks : int;
  agent_pid : int;
  agent_type : string;
  agent_start_ticks : int;
}

type cached = { witness : witness; mono : float option; resources : resources }
type baseline = { incarnation : witness; ticks : int; at : float option }

type t = {
  process_snapshot : unit -> Process_table.t option;
  association : Process_table.t -> int -> (int * string) option;
  read_process : int -> reading option;
  read_start_ticks : int -> int option;
  clock_ticks : unit -> int option;
  wall : unit -> float;
  mono : unit -> float;
  lock : Mutex.t;
  mutable baselines : baseline Id_map.t;
  mutable latest : cached Id_map.t;
}

let create ~process_snapshot ~association ~read_process ~read_start_ticks
    ~clock_ticks ~wall ~mono =
  {
    process_snapshot;
    association;
    read_process;
    read_start_ticks;
    clock_ticks;
    wall;
    mono;
    lock = Mutex.create ();
    baselines = Id_map.empty;
    latest = Id_map.empty;
  }

let create_real ~mono =
  create ~process_snapshot:Proc.snapshot
    ~association:(memoized_session_agent ())
    ~read_process:Proc.read_process ~read_start_ticks:Proc.read_start_ticks
    ~clock_ticks:Proc.clock_ticks ~wall:Unix.gettimeofday ~mono

let reset_for_tests t =
  Mutex.protect t.lock (fun () ->
      t.baselines <- Id_map.empty;
      t.latest <- Id_map.empty)

let float_num = Option.map (fun f -> Float f)
let pair metric = { rss = metric; cpu = metric }
let not_live = pair (unknown Not_current_mesh_agent Not_live)

let not_recognized now =
  pair (unknown Not_recognized_agent ?observed_at:(float_num now) Not_collected)

let sampling_capacity now =
  pair
    (unknown Not_current_mesh_agent ?observed_at:(float_num now)
       Sampling_capacity)

let association_changed now =
  pair
    (unknown Not_recognized_agent ?observed_at:(float_num now)
       Association_changed)

let procfs_unavailable now =
  {
    rss =
      unavailable Procfs_statm ?observed_at:(float_num now) Procfs_unavailable;
    cpu =
      unavailable Procfs_stat ?observed_at:(float_num now) Procfs_unavailable;
  }

let discard t identity =
  t.latest <- Id_map.remove identity t.latest;
  t.baselines <- Id_map.remove identity t.baselines

let tracked_identities rows raw listed =
  if not listed then Id_set.empty
  else
    let candidates =
      List.fold_left
        (fun acc (row : Yojson.Safe.t) ->
          match row with
          | `Assoc fields -> (
              match identity_of_fields fields with
              | Some identity
                when current_mesh fields
                     && agent_type_of fields <> None
                     && raw_pid raw identity <> None ->
                  Id_set.add identity acc
              | Some _ | None -> acc)
          | #Yojson.Safe.t -> acc)
        Id_set.empty rows
    in
    Id_set.elements candidates
    |> List.filteri (fun i _ -> i < max_tracked_identities)
    |> Id_set.of_list

let prune t tracked =
  t.baselines <- Id_map.filter (fun id _ -> Id_set.mem id tracked) t.baselines;
  t.latest <- Id_map.filter (fun id _ -> Id_set.mem id tracked) t.latest

type precheck = Done of resources | Pending of identity * string * int

let prechecked ~raw ~listed ~now ~tracked (row : Yojson.Safe.t) =
  match row with
  | `Assoc fields when listed -> (
      match identity_of_fields fields with
      | Some identity when current_mesh fields -> (
          match agent_type_of fields with
          | None -> Done (not_recognized now)
          | Some agent_type -> (
              match raw_pid raw identity with
              | None -> Done (not_recognized now)
              | Some shell_pid ->
                  if not (Id_set.mem identity tracked) then
                    Done (sampling_capacity now)
                  else if now = None then Done (not_recognized now)
                  else Pending (identity, agent_type, shell_pid)))
      | Some _ | None -> Done not_live)
  | #Yojson.Safe.t -> Done not_live

(* _witness: the association proof, kept in memory only *)
let witness t table shell_pid expected =
  match t.association table shell_pid with
  | Some (agent_pid, agent_type)
    when agent_pid > 0 && String.equal agent_type expected -> (
      let shell_start = t.read_start_ticks shell_pid in
      let agent_start =
        if agent_pid = shell_pid then shell_start
        else t.read_start_ticks agent_pid
      in
      match (shell_start, agent_start) with
      | Some shell_start_ticks, Some agent_start_ticks
        when shell_start_ticks >= 0 && agent_start_ticks >= 0 ->
          Some
            {
              shell_pid;
              shell_start_ticks;
              agent_pid;
              agent_type;
              agent_start_ticks;
            }
      | (Some _ | None), (Some _ | None) -> None)
  | Some _ | None -> None

let cache_is_fresh (cached : cached) monotonic =
  match (monotonic, cached.mono) with
  | Some m, Some c -> m >= c && m -. c < Float.of_int sample_every_seconds
  | (Some _ | None), (Some _ | None) -> false

let cache_can_expire (cached : cached) monotonic =
  match (monotonic, cached.mono) with
  | Some m, Some c -> m >= c
  | (Some _ | None), (Some _ | None) -> false

let derive_resources t identity witness (reading : reading) now monotonic =
  if
    reading.sid <> witness.shell_pid
    || reading.cpu_ticks < 0
    || reading.start_ticks <> witness.agent_start_ticks
    || reading.rss_bytes < 0
  then procfs_unavailable (Some now)
  else
    let now_num = Float now in
    let rss =
      observed Reported Procfs_statm (Int reading.rss_bytes) now_num
        { start = now_num; end_ = now_num }
    in
    let ticks = reading.cpu_ticks in
    let prior = Id_map.find_opt identity t.baselines in
    t.baselines <-
      Id_map.add identity
        { incarnation = witness; ticks; at = monotonic }
        t.baselines;
    let first_sample = unknown Procfs_stat ~observed_at:now_num First_sample in
    let cpu =
      match (prior, monotonic) with
      | Some old, Some m -> (
          match old.at with
          | Some om
            when old.incarnation = witness && m > om && ticks >= old.ticks -> (
              match t.clock_ticks () with
              | None ->
                  unavailable Procfs_stat ~observed_at:now_num
                    Procfs_unavailable
              | Some clock ->
                  let percent =
                    Float.of_int (ticks - old.ticks)
                    /. Float.of_int clock /. (m -. om) *. 100.
                  in
                  if (not (Float.is_finite percent)) || percent < 0. then
                    first_sample
                  else
                    observed Derived Procfs_stat (Float percent) now_num
                      { start = Float om; end_ = Float m })
          | Some _ | None -> first_sample)
      | (Some _ | None), (Some _ | None) -> first_sample
    in
    let result = { rss; cpu } in
    t.latest <-
      Id_map.add identity
        { witness; mono = monotonic; resources = result }
        t.latest;
    result

let fresh_snapshot t = t.process_snapshot ()

let resources_for_rows t rows ~raw ~listed ~now ~monotonic ~tracked =
  let resources = Array.make (List.length rows) not_live in
  let pending =
    List.concat
      (List.mapi
         (fun index row ->
           match prechecked ~raw ~listed ~now ~tracked row with
           | Done value ->
               resources.(index) <- value;
               []
           | Pending (identity, agent_type, shell_pid) ->
               [ (index, identity, agent_type, shell_pid) ])
         rows)
  in
  (match (pending, now) with
  | [], _ | _, None -> ()
  | _ :: _, Some now -> (
      match fresh_snapshot t with
      | None ->
          List.iter
            (fun (index, _, _, _) ->
              resources.(index) <- not_recognized (Some now))
            pending
      | Some before -> (
          let observed =
            List.filter_map
              (fun (index, identity, agent_type, shell_pid) ->
                let w = witness t before shell_pid agent_type in
                let cached = Id_map.find_opt identity t.latest in
                match (cached, w) with
                | Some c, _ when Some c.witness <> w ->
                    discard t identity;
                    resources.(index) <- association_changed (Some now);
                    None
                | _, None ->
                    resources.(index) <- not_recognized (Some now);
                    None
                | Some c, Some _ when cache_is_fresh c monotonic ->
                    resources.(index) <- c.resources;
                    None
                | cached, Some w -> (
                    (match cached with
                    | Some c when not (cache_can_expire c monotonic) ->
                        discard t identity
                    | Some _ | None -> ());
                    match t.read_process w.agent_pid with
                    | None ->
                        resources.(index) <- procfs_unavailable (Some now);
                        None
                    | Some reading ->
                        if
                          reading.sid = w.shell_pid
                          && reading.start_ticks = w.agent_start_ticks
                        then Some (index, identity, agent_type, w, reading)
                        else (
                          discard t identity;
                          resources.(index) <- association_changed (Some now);
                          None)))
              pending
          in
          match observed with
          | [] -> ()
          | _ :: _ ->
              let after = fresh_snapshot t in
              List.iter
                (fun (index, identity, agent_type, w, reading) ->
                  let same =
                    match after with
                    | Some after ->
                        witness t after w.shell_pid agent_type = Some w
                    | None -> false
                  in
                  if same then
                    resources.(index) <-
                      derive_resources t identity w reading now monotonic
                  else (
                    discard t identity;
                    resources.(index) <- association_changed (Some now)))
                observed)));
  resources

(* _duration *)
let duration (row : Yojson.Safe.t) now =
  let no_window = unknown Management_lifecycle No_lifecycle_window in
  match row with
  | `Assoc fields -> (
      match
        ( identity_of_fields fields,
          Option.bind (get "created" fields) finite_number,
          Option.bind (get "time" fields) finite_number )
      with
      | Some _, Some start, Some time -> (
          let active = current_mesh fields in
          let end_ =
            if active then Option.map (fun n -> Float n) now else Some time
          in
          match end_ with
          | Some end_ when compare_num end_ start >= 0 ->
              let observed_at = if active then end_ else time in
              observed Derived Management_lifecycle (sub_num end_ start)
                observed_at { start; end_ }
          | Some _ | None -> no_window)
      | (Some _ | None), (Some _ | None), (Some _ | None) -> no_window)
  | #Yojson.Safe.t -> no_window

let tokens = unavailable No_approved_adapter Not_collected

let project_row (row : Yojson.Safe.t) now resources : Yojson.Safe.t =
  let fields =
    match row with `Assoc fields -> dict_of fields | #Yojson.Safe.t -> []
  in
  let metrics =
    `Assoc
      [
        ("observed_duration_seconds", metric_to_json (duration row now));
        ("cpu_percent", metric_to_json resources.cpu);
        ("rss_bytes", metric_to_json resources.rss);
        ("tokens", metric_to_json tokens);
      ]
  in
  `Assoc (set "metrics" metrics fields)

let finite_opt f = if Float.is_finite f then Some f else None

let enrich t ~raw ~management ~listed ~now ~monotonic =
  let now = finite_opt (match now with Some n -> n | None -> t.wall ()) in
  let monotonic =
    finite_opt (match monotonic with Some m -> m | None -> t.mono ())
  in
  let source =
    match management with
    | `Assoc fields -> dict_of fields
    | #Yojson.Safe.t -> []
  in
  let rows =
    match get "sessions" source with
    | Some (`List rows) -> rows
    | Some #Yojson.Safe.t | None -> []
  in
  let projected =
    Mutex.protect t.lock (fun () ->
        let tracked = tracked_identities rows raw listed in
        if listed then prune t tracked;
        let resources =
          resources_for_rows t rows ~raw ~listed ~now ~monotonic ~tracked
        in
        List.mapi (fun index row -> project_row row now resources.(index)) rows)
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
              ( "retention",
                `Assoc [ ("mode", `String "none"); ("persistent", `Bool false) ]
              );
            ] );
        ( "window",
          match now with
          | Some n ->
              `Assoc
                [
                  ("kind", `String "current-snapshot");
                  ("start", `Float n);
                  ("end", `Float n);
                ]
          | None -> `Null );
      ]
  in
  `Assoc
    (source
    |> set "sessions" (`List projected)
    |> set "observability" observability)
