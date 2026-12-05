(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The vectors of vectors/observability.json, recorded from observability.py by
   tests/observability-vectors.test.ts (MESH_WRITE_VECTORS=1), replayed
   through Listing_observability without Python.

   An enrich vector is a request (a JSON text: NaN and Infinity included), the
   json.dumps of every enriched listing and the ordered calls the collector
   made to its effects. The effects are the doubles the recorder gave
   observability.py, scripted by the same data: a queue per key, consumed one
   entry per call, the last entry repeating. A value of a Python double that
   OCaml's types cannot hold is given as the typed value Python's own checks
   treat identically: [None] for an association or a start tick that is not a
   positive integer pair or an integer, -1 (never a pid, a start tick or a
   valid count) for a field of a reading that is not an integer.

   A procfs vector is a /proc/<pid> layout (file contents in hex), laid out in
   a temporary directory and read with Proc.read_process_at and
   Proc.read_start_ticks_at, the page size given as at the recording. *)

module O = Listing_observability
module P = Mesh_discover.Process_table

let vectors =
  Yojson.Safe.from_string
    (In_channel.with_open_bin "vectors/observability.json" In_channel.input_all)

let member k = function
  | `Assoc l -> ( try List.assoc k l with Not_found -> `Null)
  | _ -> `Null

let list = function `List l -> l | _ -> []
let str = function `String s -> s | _ -> failwith "string expected"

(* a queue consumed per call, the last entry repeating *)
let next queues key =
  match Hashtbl.find_opt queues key with
  | Some (x :: (_ :: _ as rest)) ->
      Hashtbl.replace queues key rest;
      Some x
  | Some [ x ] -> Some x
  | Some [] | None -> None

let queues_of json =
  let tbl = Hashtbl.create 8 in
  (match json with
  | `Assoc l -> List.iter (fun (k, v) -> Hashtbl.replace tbl k (list v)) l
  | _ -> ());
  tbl

(* a row Python's _process_state rejects is left out: find answers None *)
let table_of json =
  P.of_list
    (List.filter_map
       (fun (pid, row) ->
         match (int_of_string_opt pid, row) with
         | ( Some pid,
             `List
               [
                 `String comm;
                 state;
                 `Int ppid;
                 `Int pgrp;
                 `Int sid;
                 _;
                 `Int tpgid;
               ] ) ->
             let state = match state with `String s -> s | _ -> "?" in
             Some (pid, { P.comm; state; ppid; pgrp; sid; tty_nr = 0; tpgid })
         | _ -> None)
       (match json with `Assoc l -> l | _ -> []))

let int_or_never = function `Int i -> i | _ -> -1

let replay_enrich request =
  let log = ref [] in
  let note entry = log := `List entry :: !log in
  let tables = ref (list (member "tables" request)) in
  let assoc_spec = member "assoc" request in
  let assoc_map = queues_of (member "map" assoc_spec) in
  let assoc_queue = ref (list (member "queue" assoc_spec)) in
  let reads = queues_of (member "read_process" request) in
  let starts = queues_of (member "start_ticks" request) in
  let start_default = member "start_default" request in
  let clock = member "clock" request in
  let default_association = O.memoized_session_agent () in
  let process_snapshot () =
    note [ `String "snapshot" ];
    let t =
      match !tables with
      | t :: (_ :: _ as rest) ->
          tables := rest;
          t
      | [ t ] -> t
      | [] -> `Null
    in
    match t with `Null | `String _ -> None | json -> Some (table_of json)
  in
  let association table shell =
    note [ `String "assoc"; `Int shell ];
    match assoc_spec with
    | `String "default" -> default_association table shell
    | _ -> (
        let answer =
          match member "map" assoc_spec with
          | `Assoc _ -> next assoc_map (string_of_int shell)
          | _ -> (
              match !assoc_queue with
              | x :: (_ :: _ as rest) ->
                  assoc_queue := rest;
                  Some x
              | [ x ] -> Some x
              | [] -> None)
        in
        match answer with
        | Some (`List [ `Int pid; `String agent ]) -> Some (pid, agent)
        | _ -> None)
  in
  let read_process pid =
    note [ `String "read_process"; `Int pid ];
    match next reads (string_of_int pid) with
    | Some (`Assoc _ as r) ->
        Some
          {
            O.sid = int_or_never (member "sid" r);
            start_ticks = int_or_never (member "start_ticks" r);
            cpu_ticks = int_or_never (member "cpu_ticks" r);
            rss_bytes = int_or_never (member "rss_bytes" r);
          }
    | Some `Null | Some (`String _) | None -> None
    | Some _ ->
        Some { O.sid = -1; start_ticks = -1; cpu_ticks = -1; rss_bytes = -1 }
  in
  let read_start_ticks pid =
    note [ `String "start_ticks"; `Int pid ];
    let v =
      match next starts (string_of_int pid) with
      | Some v -> v
      | None -> start_default
    in
    match v with `Int i -> Some i | `String "pid" -> Some pid | _ -> None
  in
  let clock_ticks () = match clock with `Int i -> Some i | _ -> None in
  let collector =
    O.create ~process_snapshot ~association ~read_process ~read_start_ticks
      ~clock_ticks
      ~wall:(fun () -> failwith "no wall clock in the vectors")
      ~mono:(fun () -> failwith "no monotonic clock in the vectors")
  in
  let outs =
    List.map
      (fun call ->
        let number k =
          match member k call with
          | `Int i -> Some (float_of_int i)
          | `Float f -> Some f
          | _ -> None
        in
        let raw = list (member "raw" call) in
        match
          O.enrich collector ~raw ~management:(member "management" call)
            ~listed:(member "listed" call = `Bool true)
            ~now:(number "now") ~monotonic:(number "monotonic")
        with
        | result -> Py_json.dumps result
        | exception Invalid_argument _ -> "ValueError")
      (list (member "calls" request))
  in
  (outs, List.rev !log)

let enrich_vectors = list (member "enrich" vectors)
let procfs_vectors = list (member "procfs" vectors)

let test_enrich () =
  List.iter
    (fun v ->
      let label = str (member "label" v) in
      let request = Yojson.Safe.from_string (str (member "request" v)) in
      let outs, log = replay_enrich request in
      Alcotest.(check (list string))
        (label ^ ": the calls to the effects")
        (List.map Yojson.Safe.to_string (list (member "log" v)))
        (List.map Yojson.Safe.to_string log);
      Alcotest.(check (list string))
        (label ^ ": the enriched listings")
        (List.map str (list (member "out" v)))
        outs)
    enrich_vectors

let rec remove_tree path =
  if Sys.is_directory path then (
    Array.iter
      (fun e -> remove_tree (Filename.concat path e))
      (Sys.readdir path);
    Sys.rmdir path)
  else Sys.remove path

let rec mkdir_p dir =
  if not (Sys.file_exists dir) then (
    mkdir_p (Filename.dirname dir);
    Sys.mkdir dir 0o700)

let of_hex h =
  String.init
    (String.length h / 2)
    (fun i -> Char.chr (int_of_string ("0x" ^ String.sub h (2 * i) 2)))

(* The layouts where the port answers otherwise, on text the kernel never
   writes: Proc reads /proc as ASCII. Python's str.split and int accept any
   Unicode white space and decimal digit, and int refuses more than 4300 digits
   (CPython's int_max_str_digits); Proc splits on ASCII white space, accepts
   ASCII digits only and has no digit limit (int_of_string still refuses a value
   that does not fit). [_read_process; _read_start_ticks] of the port. *)
let deviations =
  [
    ("non-ASCII digits", {|[null,null]|});
    ("no-break space and other white space between fields", {|[null,null]|});
    ( "more than 4300 digits",
      {|[{"sid":101,"cpu_ticks":6,"start_ticks":5,"rss_bytes":8192},5]|} );
  ]

let test_procfs () =
  let page_size =
    match member "page_size" vectors with
    | `Int n -> n
    | _ -> failwith "page_size"
  in
  let root = Filename.temp_dir "observability-vectors-" "" in
  Fun.protect
    ~finally:(fun () -> remove_tree root)
    (fun () ->
      List.iteri
        (fun index v ->
          let pid = 1000 + index in
          List.iter
            (fun (name, content) ->
              let file =
                Filename.concat (Filename.concat root (string_of_int pid)) name
              in
              mkdir_p (Filename.dirname file);
              Out_channel.with_open_bin file (fun oc ->
                  output_string oc (of_hex (str content))))
            (match member "files" v with `Assoc l -> l | _ -> []))
        procfs_vectors;
      let answer index v =
        let pid = 1000 + index in
        let label = str (member "label" v) in
        let reading =
          match
            O.Proc.read_process_at ~root
              ~page_size:(fun () -> Some page_size)
              pid
          with
          | None -> `Null
          | Some (r : O.reading) ->
              `Assoc
                [
                  ("sid", `Int r.sid);
                  ("cpu_ticks", `Int r.cpu_ticks);
                  ("start_ticks", `Int r.start_ticks);
                  ("rss_bytes", `Int r.rss_bytes);
                ]
        in
        let start =
          match O.Proc.read_start_ticks_at ~root pid with
          | Some s -> `Int s
          | None -> `Null
        in
        let python =
          Yojson.Safe.to_string
            (`List [ member "process" v; member "start_ticks" v ])
        in
        let ocaml = Yojson.Safe.to_string (`List [ reading; start ]) in
        (label, python, ocaml)
      in
      List.iter
        (fun (label, python, ocaml) ->
          match List.assoc_opt label deviations with
          | None -> Alcotest.(check string) label python ocaml
          | Some expected ->
              Alcotest.(check bool)
                (label ^ ": still a deviation")
                true (python <> ocaml);
              Alcotest.(check string)
                (label ^ ": the port's answer")
                expected ocaml)
        (List.mapi answer procfs_vectors);
      List.iter
        (fun (label, _) ->
          Alcotest.(check bool)
            (label ^ ": a recorded layout")
            true
            (List.exists
               (fun v -> str (member "label" v) = label)
               procfs_vectors))
        deviations)

(* the recorded set is the one of the differential it replaces *)
let test_counts () =
  Alcotest.(check int) "enrich scenarios" 163 (List.length enrich_vectors);
  Alcotest.(check int)
    "/proc layouts (and a missing process)" 39
    (List.length procfs_vectors)

let () =
  Alcotest.run "observability vectors"
    [
      ( "observability.py",
        [
          Alcotest.test_case "counts" `Quick test_counts;
          Alcotest.test_case "Collector.enrich" `Quick test_enrich;
          Alcotest.test_case "_read_process and _read_start_ticks" `Quick
            test_procfs;
        ] );
    ]
