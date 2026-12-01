(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The probe of tests/observability-differential.test.ts: it reads one JSON request on its standard
   input and writes one JSON answer. The same request goes to observability.py through a Python
   script of the test; both answers must be equal. Fakes for the four effects are described by data
   (queues consumed one per call, the last entry repeating), and every call of an effect is logged.

   A value a Python fake can return and OCaml's types cannot hold (a boolean pid, a string sid) is
   given the typed value that Python's own checks treat identically: [None] or an integer that is
   never equal to a pid or a start time. *)

module Y = Yojson.Safe
module P = Mesh_discover.Process_table
open Mesh_observability

let member k = function `Assoc l -> ( try List.assoc k l with Not_found -> `Null) | _ -> `Null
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
  (match json with `Assoc l -> List.iter (fun (k, v) -> Hashtbl.replace tbl k (list v)) l | _ -> ());
  tbl

(* what Python's validation turns every non-integer into: a number no pid or tick count equals *)
let int_or_never = function `Int i -> i | _ -> -1

let table_of json =
  match json with
  | `Assoc l ->
      P.of_list
        (List.filter_map
           (fun (pid, row) ->
             match (int_of_string_opt pid, row) with
             | Some pid, `List [ `String comm; state; `Int ppid; `Int pgrp; `Int sid; _; `Int tpgid ] ->
                 let state = match state with `String s -> s | _ -> "?" in
                 Some (pid, { P.comm; state; ppid; pgrp; sid; tty_nr = 0; tpgid })
             | _ -> None)
           l)
  | _ -> P.of_list []

let enrich_request request =
  let log = ref [] in
  let note entry = log := entry :: !log in
  let tables = ref (list (member "tables" request)) in
  let assoc_spec = member "assoc" request in
  let assoc_map = queues_of (member "map" assoc_spec) in
  let assoc_queue = ref (list (member "queue" assoc_spec)) in
  let reads = queues_of (member "read_process" request) in
  let starts = queues_of (member "start_ticks" request) in
  let start_default = member "start_default" request in
  let clock = member "clock" request in
  let default_association = Session_agent.make () in
  let module E = struct
    let wall_clock () = 0.
    let monotonic () = 0.

    let snapshot () =
      note (`List [ `String "snapshot" ]);
      let t = match !tables with t :: (_ :: _ as rest) -> tables := rest; t | [ t ] -> t | [] -> `Null in
      match t with `Null | `String _ -> None | json -> Some (table_of json)

    let association table ~shell =
      note (`List [ `String "assoc"; `Int (Pid.to_int shell) ]);
      match assoc_spec with
      | `String "default" -> default_association table ~shell
      | _ -> (
          let answer =
            match member "map" assoc_spec with
            | `Assoc _ -> next assoc_map (string_of_int (Pid.to_int shell))
            | _ -> (
                match !assoc_queue with
                | x :: (_ :: _ as rest) -> assoc_queue := rest; Some x
                | [ x ] -> Some x
                | [] -> None)
          in
          match answer with
          | Some (`List [ `Int pid; `String agent ]) -> (
              match (Pid.of_int pid, Agent.of_string agent) with Some p, Some a -> Some (p, a) | _ -> None)
          | _ -> None)

    let read_process pid =
      note (`List [ `String "read_process"; `Int (Pid.to_int pid) ]);
      match next reads (string_of_int (Pid.to_int pid)) with
      | Some (`Assoc _ as r) ->
          Some
            {
              Procfs.Reading.sid = int_or_never (member "sid" r);
              start_ticks = int_or_never (member "start_ticks" r);
              cpu_ticks = int_or_never (member "cpu_ticks" r);
              rss_bytes = int_or_never (member "rss_bytes" r);
            }
      | Some `Null | Some (`String _) | None -> None (* None, or a fake that raises OSError *)
      | Some _ -> Some { Procfs.Reading.sid = -1; start_ticks = -1; cpu_ticks = -1; rss_bytes = -1 }

    let read_start_ticks pid =
      note (`List [ `String "start_ticks"; `Int (Pid.to_int pid) ]);
      let v = match next starts (string_of_int (Pid.to_int pid)) with Some v -> v | None -> start_default in
      match v with `Int i -> Some i | `String "pid" -> Some (Pid.to_int pid) | _ -> None

    let clock_ticks () = match clock with `Int i -> Some i | _ -> None
  end in
  let collector = Collector.create (module E) in
  let outs =
    List.map
      (fun call ->
        let number k = match member k call with `Int i -> float_of_int i | `Float f -> f | _ -> nan in
        match
          Collector.enrich collector ~now:(number "now") ~monotonic:(number "monotonic") ~raw:(member "raw" call)
            ~management:(member "management" call)
            ~listed:(member "listed" call = `Bool true)
            ()
        with
        | Ok result -> `String (Wire.dumps result)
        | Error Collector.Non_finite_metric -> `String "ValueError")
      (list (member "calls" request))
  in
  `Assoc [ ("out", `List outs); ("log", `List (List.rev !log)) ]

(* the procfs reads over a layout of a temporary directory: /proc/<pid>/<file> is <root>/<pid>/<file> *)
let procfs_request request =
  let root = str (member "root" request) in
  let linux = member "linux" request <> `Bool false in
  let module R = Procfs.Make (struct
    let linux = linux
    let page_size = Real.page_size

    let read_file path =
      let prefix = "/proc/" in
      let relative = String.sub path (String.length prefix) (String.length path - String.length prefix) in
      match open_in_bin (Filename.concat root relative) with
      | exception Sys_error _ -> None
      | ic ->
          Fun.protect
            ~finally:(fun () -> close_in_noerr ic)
            (fun () ->
              let b = Buffer.create 256 in
              try
                (try
                   while true do
                     Buffer.add_channel b ic 1
                   done
                 with End_of_file -> ());
                Some (Buffer.contents b)
              with Sys_error _ -> None)
  end) in
  let real = member "real" request = `Bool true in
  let reading_json (r : Procfs.Reading.t) =
    `Assoc [ ("sid", `Int r.sid); ("start_ticks", `Int r.start_ticks); ("cpu_ticks", `Int r.cpu_ticks); ("rss_bytes", `Int r.rss_bytes) ]
  in
  let pids = List.filter_map (function `Int i -> Pid.of_int i | _ -> None) (list (member "pids" request)) in
  `List
    (List.map
       (fun pid ->
         let reading = if real then Real.read_process pid else R.read_process pid in
         let start = if real then Real.read_start_ticks pid else R.read_start_ticks pid in
         `Assoc
           [
             ("process", match reading with Some r -> reading_json r | None -> `Null);
             ("start_ticks", match start with Some s -> `Int (Procfs.Start_ticks.to_int s) | None -> `Null);
           ])
       pids)

let () =
  let input = In_channel.input_all stdin in
  match Wire.decode input with
  | Error e ->
      prerr_endline (Mesh_jsonl_value.error_message e);
      exit 2
  | Ok request ->
      let answer =
        match str (member "op" request) with
        | "enrich" -> enrich_request request
        | "procfs" -> procfs_request request
        | op -> failwith ("unknown op " ^ op)
      in
      print_endline (Y.to_string answer)
