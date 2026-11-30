(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The probe of the differential tests (tests/history-ocaml-differential.test.ts):
   it answers the same questions as the Python module, on the environment it
   is given, and prints one JSON value. *)

open Mesh_history_state
module I = Mesh_history_index

let read_stdin () = In_channel.input_all stdin
let json_in () = Yojson.Safe.from_string (read_stdin ())

let print j =
  print_string (Yojson.Safe.to_string j);
  print_newline ()

let strs l = `List (List.map (fun s -> `String s) l)

let agent_of s =
  match Agent.of_string s with Some a -> a | None -> failwith "agent"

let scan () =
  let idx = I.create (I.env_of_process ()) in
  ignore (I.refresh idx);
  idx

let items idx =
  let items, _, _ = I.listing idx ~since:None in
  items

let () =
  match Array.to_list Sys.argv |> List.tl with
  | [ "scan" ] ->
      let idx = scan () in
      let items = items idx in
      let details =
        List.filter_map
          (fun it ->
            match it with
            | `Assoc l -> (
                match (List.assoc "agent" l, List.assoc "id" l) with
                | `String a, `String i -> I.detail idx (agent_of a) i
                | _ -> None)
            | _ -> None)
          items
      in
      print (`Assoc [ ("items", `List items); ("details", `List details) ])
  | [ "ts" ] ->
      let l = match json_in () with `List l -> l | _ -> [] in
      print
        (`List
           (List.map
              (function
                | `String s -> (
                    match Mesh_history_py.fromisoformat_timestamp s with
                    | Some f -> `Float f
                    | None -> `Null)
                | _ -> `Null)
              l))
  | [ "clip" ] ->
      let l = match json_in () with `List l -> l | _ -> [] in
      print
        (`List
           (List.map
              (function
                | `List [ `String s; `Int n ] ->
                    `String (Mesh_history_py.clip s n)
                | _ -> `Null)
              l))
  | [ "pieces" ] ->
      let l = match json_in () with `List l -> l | _ -> [] in
      print
        (`List
           (List.map
              (function
                | `String s -> strs (Mesh_history_db_sync.pieces s) | _ -> `Null)
              l))
  | [ "searchable" ] ->
      let l = match json_in () with `List l -> l | _ -> [] in
      print
        (`List
           (List.map
              (function
                | `String s -> `Bool (Mesh_history_db_sync.searchable s)
                | _ -> `Null)
              l))
  | [ "splitlines" ] ->
      let l = match json_in () with `List l -> l | _ -> [] in
      print
        (`List
           (List.map
              (function
                | `String s -> strs (Mesh_history_py.splitlines s) | _ -> `Null)
              l))
  | [ "feed"; agent ] ->
      (* raw lines in, the final parse state out *)
      let agent = agent_of agent in
      let lines = match json_in () with `List l -> l | _ -> [] in
      let s = new_state agent in
      List.iter
        (function
          | `String raw -> (
              match
                Mesh_jsonl_value.decode Mesh_history_readers.line_limits raw
              with
              | Error _ -> ()
              | Ok d -> (
                  try Mesh_history_readers.feed_line agent s d
                  with Mesh_history_py.Bad_line -> ()))
          | _ -> ())
        lines;
      print (state_to_json s)
  | [ "chunks"; agent ] ->
      let agent = agent_of agent in
      let lines = match json_in () with `List l -> l | _ -> [] in
      print
        (`List
           (List.map
              (function
                | `String raw -> (
                    match
                      Mesh_jsonl_value.decode Mesh_history_readers.line_limits
                        raw
                    with
                    | Error _ -> `Null
                    | Ok d -> (
                        match Mesh_history_db_sync.chunks_of_line agent d with
                        | exception Mesh_history_py.Bad_line -> `Null
                        | l ->
                            `List
                              (List.map
                                 (fun (r, t) -> `List [ `String r; `String t ])
                                 l)))
                | _ -> `Null)
              lines))
  | [ "argv" ] ->
      let idx = scan () in
      let l = match json_in () with `List l -> l | _ -> [] in
      print
        (`List
           (List.map
              (function
                | `String q -> (
                    match I.search_argv idx q with
                    | Some a -> strs a
                    | None -> `Null)
                | _ -> `Null)
              l))
  | [ "search_ids" ] ->
      let idx = scan () in
      let l = match json_in () with `List l -> l | _ -> [] in
      print
        (strs
           (I.search_ids idx
              (List.filter_map (function `String s -> Some s | _ -> None) l)))
  | [ "newest"; agent; cwd; since ] ->
      let idx = scan () in
      print
        (match
           I.newest_for idx (agent_of agent) ~cwd ~since:(float_of_string since)
             ~exclude:[]
         with
        | Some i -> `String i
        | None -> `Null)
  | [ "delete"; agent; sid ] ->
      let idx = scan () in
      let r =
        match I.delete idx (agent_of agent) sid with
        | Ok () -> "ok"
        | Error I.Not_found -> "lookup"
        | Error I.Unsupported -> "unsupported"
        | Error I.Busy -> "busy"
        | Error (I.Io _) -> "io"
      in
      print (`Assoc [ ("result", `String r); ("items", `List (items idx)) ])
  | _ ->
      prerr_endline "unknown command";
      exit 2
